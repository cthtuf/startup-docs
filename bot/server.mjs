// docs-bot — event-driven serverless entrypoint.
// GitHub App webhook (push to any org repo's working branch) -> diff before..after ->
// LLM regenerates the card -> upsert the card block (cardMarkers, e.g. docs-bot:card) in README (CLAUDE.md gets a static pointer
// seeded once) -> open/refresh a doc-bot/card PR IN THAT repo, with the merger as reviewer.
// Loop-guard: ignore pushes authored by a bot (the bot's own commits) + the doc-bot/card branch is
// not the default branch, so its commits are ignored anyway.
//
// Two ingest paths, one per runtime (infra docs_bot.runtime; routing lives in ingest.mjs):
//   serverless — API Gateway (cloud_ymq, payload_format_type=request) puts the webhook into a Message Queue
//     and acks GitHub 2xx instantly; a queue trigger delivers a batch HERE, each message.body is the
//     gateway's request-JSON ({ httpMethod, headers, body, isBase64Encoded }). 2xx => the trigger deletes the
//     messages; non-2xx => redelivery (visibility timeout) and, after maxReceiveCount, the DLQ.
//   kubernetes — GitHub posts straight to the pod via Ingress; we verify the signature, ack 202 and run the
//     same request-JSON through an in-process queue (createInbox) with its own retries.
// Either way handleMessage verifies the HMAC over the EXACT body bytes, then dispatches by event.

import http from 'node:http';
import crypto from 'node:crypto';
import { CONFIG, brand } from './config.mjs';
import { installationToken } from './github-app.mjs';
import { makeLlm, syncRepoRange, ensurePR, mergeCardPR, requestReviewer, commitComment, LlmError } from './core.mjs';
import { handleReviewGate, handleReviewCommand } from './review.mjs';
import { loadRepoMeta, cardEnabled, sameOrg } from './repo-settings.mjs';
import {
  createInbox, createRequestHandler, lastYmqAttempt, lastInboxAttempt, DEFAULT_RETRY_DELAYS_MS, DEFAULT_MAX_RECEIVE_COUNT,
} from './ingest.mjs';
import { initTelemetry, installConsoleBridge, installFetchTracing, span, flush } from './telemetry.mjs';
import { t } from './i18n.mjs';

// OTLP → Grafana Cloud (Tempo + Loki) when OTEL_EXPORTER_OTLP_ENDPOINT is set; otherwise a no-op.
// Bridges first, so every existing console line and every GitHub/LiteLLM call inside a trace is captured.
installConsoleBridge();
installFetchTracing();
initTelemetry();

const cfg = CONFIG; // config.json + config.local.json (config.mjs)
// Without an org nothing is in scope (every event would be «outside org») — fail at start, not silently.
if (!cfg.org) throw new Error('config: org is not set — put it into bot/config.local.json (or env BOT_ORG)');
if (!cfg.stateRepo) throw new Error('config: stateRepo is not set — put it into bot/config.local.json (or env BOT_STATE_REPO)');
const PORT = process.env.PORT || 8080;

const APP_ID = process.env.GITHUB_APP_ID;
const APP_KEY = (process.env.GITHUB_APP_PRIVATE_KEY || '').replace(/\\n/g, '\n');
const WEBHOOK_SECRET = process.env.GITHUB_WEBHOOK_SECRET;
const llm = makeLlm({
  base: process.env.LLM_BASE_URL,
  key: process.env.LLM_API_KEY,
  model: process.env.LLM_MODEL,
});
// Review runs on a reasoning model (default DeepSeek-v4-pro) — REVIEW_LLM_MODEL overrides, else LLM_MODEL.
// temperature is OMITTED (cfg default null): DeepSeek ignores it in thinking mode, Qwen degrades at ~0.
// reasoningParams passes the provider knob through (DeepSeek: {reasoning_effort:"high"}; Qwen self-host:
// {chat_template_kwargs:{enable_thinking:true}} — needs LiteLLM allowed_openai_params). LiteLLM should
// run with drop_params=true so an unsupported field is stripped rather than 400ing.
// stream:true — LiteLLM sends the headers right away, so the default undici headersTimeout (300 s) does not cut
// a long reasoning review (otherwise UND_ERR_HEADERS_TIMEOUT at ~309 s). requestTimeoutMs is a hard limit below
// the container's execution_timeout (600 s).
const reviewLlm = makeLlm({
  base: process.env.LLM_BASE_URL,
  key: process.env.LLM_API_KEY,
  model: process.env.REVIEW_LLM_MODEL || process.env.LLM_MODEL,
  temperature: cfg.review?.temperature ?? null,
  extraBody: cfg.review?.reasoningParams,
  stream: true,
  timeoutMs: cfg.review?.requestTimeoutMs ?? 570000,
});
// The adversarial verify pass (a skeptic that weeds out weak findings) runs on a CHEAP model —
// REVIEW_VERIFY_MODEL, else the card LLM_MODEL (e.g. a "flash" tier). The skeptic gets THE SAME full
// material the reviewer saw (verify-prompt.md expects that and by default drops everything it cannot
// confirm) — we cut not the context but the price of the +1 call, moving it from pro to flash. No reasoningParams
// (flash is not a reasoning model) and no stream: the verify answer is short JSON.
const verifyLlm = makeLlm({
  base: process.env.LLM_BASE_URL,
  key: process.env.LLM_API_KEY,
  model: process.env.REVIEW_VERIFY_MODEL || process.env.LLM_MODEL,
  timeoutMs: cfg.review?.requestTimeoutMs ?? 570000,
});

function verifySignature(sig, rawBody) {
  if (!sig || !WEBHOOK_SECRET) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', WEBHOOK_SECRET).update(rawBody).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  } catch {
    return false;
  }
}

// cfg — a copy of the config for this message (with its repo settings), not the module one: jobs run in parallel.
async function handlePush(payload, cfg) {
  if (payload.sender?.type === 'Bot') return { ignored: 'bot push (loop-guard)' };
  const repoName = payload.repository?.name;
  const branch = (payload.ref || '').replace('refs/heads/', '');
  if (!repoName) return { ignored: 'no repository' };
  const meta = cfg.repos?.[repoName] || {};
  // Card sync is on for every org repo; <prefix>CARD=false (repo or org variable, vars.prefix) opts one out —
  // e.g. the docs repo, reviewed for plans but not a component with a card. Review is decided separately.
  if (!cardEnabled(cfg, meta)) return { ignored: `card sync disabled for ${repoName}` };
  // Track the working branch from <prefix>BRANCH (e.g. "dev") if set, else the repo's default (main/master).
  const wantBranch = meta.branch || payload.repository?.default_branch;
  if (branch !== wantBranch) return { ignored: `not the tracked branch (${branch} != ${wantBranch})` };

  const merger = payload.sender?.login;
  const full = `${cfg.org}/${repoName}`;
  const token = await installationToken(APP_ID, APP_KEY, full);
  const res = await syncRepoRange({ token, llm, cfg, repoName, base: payload.before, head: payload.after });

  if (res.tooLarge) {
    const note = t('card.tooLarge', { files: res.changedFiles, lines: res.diffLines, maxFiles: res.maxFiles, maxLines: res.maxLines });
    await commitComment(token, full, payload.after, note);
    return { skipped: 'too_large', repo: full };
  }
  if (!res.wrote) return { repo: full, unchanged: true, flags: res.flags };

  const flags = res.flags || [];
  const body = t('card.prBody', { full, merger: merger || 'unknown', flags: flags.map((f) => `- ${f}`).join('\n') });
  const pr = await ensurePR(token, full, cfg.prBranch, res.branch, `docs: sync ${brand().tag} card (README)`, body);
  if (cfg.card?.autoMerge && (await mergeCardPR(token, full, pr.number, cfg.prBranch, cfg.card.mergeMethod))) {
    return { synced: full, pr: pr.url, merged: true, flags };
  }
  const reviewer = (await requestReviewer(token, full, pr.number, merger)) ? merger : null;
  return { synced: full, pr: pr.url, reviewer, flags };
}

// Case-insensitive header lookup in the gateway's request-JSON (headers / multiValueHeaders).
function pickHeader(req, name) {
  const want = name.toLowerCase();
  const h = req.headers || {};
  for (const k of Object.keys(h)) if (k.toLowerCase() === want) return h[k];
  const mv = req.multiValueHeaders || {};
  for (const k of Object.keys(mv)) if (k.toLowerCase() === want) return Array.isArray(mv[k]) ? mv[k][0] : mv[k];
  return undefined;
}

// Process a trigger batch. Returns true if ANY message must be REDELIVERED (a transient failure) —
// then the whole invocation answers non-2xx. A bad signature / non-push event is NOT a processing
// error: we drop it (no retry) so junk never churns its way to the DLQ.
async function handleQueueEvent(event) {
  let retry = false;
  for (const m of event.messages || []) {
    const body = m?.details?.message?.body;
    if (!body) { console.log(JSON.stringify({ at: 'msg', skip: 'no body' })); continue; }
    // One trace per queue message. ymq.receive_count > 1 = a redelivery after a failed attempt.
    const ymq = m?.details?.message || {};
    const receiveCount = Number(ymq.attributes?.ApproximateReceiveCount) || undefined;
    const lastAttempt = lastYmqAttempt(receiveCount, cfg.ingest?.maxReceiveCount ?? DEFAULT_MAX_RECEIVE_COUNT);
    const failed = await span('queue.message', {
      ingest: 'ymq',
      'ymq.message_id': ymq.message_id,
      'ymq.receive_count': receiveCount,
      'queue.last_attempt': lastAttempt,
    }, (s) => handleMessage(body, s, { lastAttempt }));
    if (failed) retry = true;
  }
  return retry;
}

// Returns true when the message must be redelivered (transient failure). lastAttempt — the queue gives up
// after this one (review.mjs then tells the PR the LLM is unavailable instead of a silent DLQ).
async function handleMessage(body, s, { lastAttempt = false } = {}) {
  try {
    const req = JSON.parse(body); // request-JSON from cloud_ymq (payload_format_type: request)
    const raw = req.isBase64Encoded
      ? Buffer.from(req.body || '', 'base64')
      : Buffer.from(req.body || '', 'utf8');
    if (!verifySignature(pickHeader(req, 'x-hub-signature-256'), raw)) {
      console.warn('docs-bot: bad signature — dropping message');
      s.setAttributes({ 'bot.outcome': 'bad signature' });
      return false; // drop, no retry
    }
    const ghEvent = pickHeader(req, 'x-github-event');
    const payload = JSON.parse(raw.toString('utf8'));
    // Identify the webhook BEFORE any work (loadRepoMeta can throw) — shows what each billed invocation carried:
    // event type + repo + action (e.g. workflow_run/requested from a nightly cron = an ignored-but-billed call).
    console.log(JSON.stringify({ at: 'msg', ghEvent, repo: payload.repository?.full_name, action: payload.action, sender: payload.sender?.login, delivery: pickHeader(req, 'x-github-delivery') }));
    s.setAttributes({
      'github.event': ghEvent,
      'github.repo': payload.repository?.full_name,
      'github.action': payload.action,
      'github.sender': payload.sender?.login,
      'github.delivery': pickHeader(req, 'x-github-delivery'),
      'github.pr': payload.pull_request?.number ?? payload.issue?.number,
    });
    // Every repo of cfg.org is in scope — there is no repo list. Per-repo overrides come fresh from the
    // repo's bot variables (vars.prefix, e.g. DOCS_BOT_*) (repo → org → config.json defaults), so a new repo works with zero setup
    // and an override needs no commit or redeploy. A transient fetch failure THROWS to the per-message catch
    // → retry; a missing "Variables: Read" permission degrades to the defaults (logged as warnings).
    // Repo settings go into a copy of the config, not into the shared cfg: in the kubernetes runtime messages are
    // processed in parallel (ingest.concurrency), and a shared cfg.repos would hand repo A's settings to repo B's review.
    let mcfg = cfg;
    if (['push', 'workflow_run', 'pull_request', 'issue_comment'].includes(ghEvent)) {
      const repo = payload.repository;
      if (!repo?.name || !sameOrg(repo.owner?.login, cfg.org)) {
        console.log(JSON.stringify({ ignored: `repo ${repo?.full_name} outside org ${cfg.org}` }));
        s.setAttributes({ 'bot.outcome': 'ignored: outside org' });
        return false;
      }
      const st = await span('settings.load', async () => loadRepoMeta(await installationToken(APP_ID, APP_KEY, `${cfg.org}/${repo.name}`), cfg, repo.name));
      mcfg = { ...cfg, repos: { [repo.name]: st.meta } };
      // Which layer decided each override — answers "why did the bot stay silent here" from the logs alone.
      console.log(JSON.stringify({ at: 'settings', repo: repo.name, meta: st.meta, sources: st.sources, warnings: st.warnings }));
    }
    let out;
    if (ghEvent === 'push') out = await handlePush(payload, mcfg);
    else if (ghEvent === 'workflow_run' || ghEvent === 'pull_request') {
      out = await handleReviewGate({ event: ghEvent, payload, llm: reviewLlm, verifyLlm, cfg: mcfg, appId: APP_ID, appKey: APP_KEY, lastAttempt });
    } else if (ghEvent === 'issue_comment') {
      // A review command (review.command) comment on a PR → forced re-review with the human's extra context.
      out = await handleReviewCommand({ payload, llm: reviewLlm, verifyLlm, cfg: mcfg, appId: APP_ID, appKey: APP_KEY, lastAttempt });
    } else out = { ignored: `event ${ghEvent}` };
    console.log(JSON.stringify(out));
    s.setAttributes({ 'bot.outcome': outcomeOf(out) });
    return false;
  } catch (e) {
    // A terminal LLM refusal outside the review path (card regeneration): a retry won't help (balance, key) —
    // acknowledge. The review path already turned it into a PR comment (review.mjs → llmUnavailable).
    if (e instanceof LlmError && e.terminal) {
      console.error('docs-bot: LLM unavailable — not retrying:', e.message);
      s.recordException(e).setAttributes({ 'bot.outcome': 'llm_unavailable' });
      return false;
    }
    console.error('docs-bot: message failed — will retry:', e);
    s.recordException(e).setAttributes({ 'bot.outcome': 'failed: will retry' });
    return true; // transient (LLM / GitHub / network) => NACK => redelivery => DLQ
  }
}

// Short, low-cardinality summary of a handler result for the root span (the full JSON is in the log line).
function outcomeOf(out) {
  if (!out || typeof out !== 'object') return 'done';
  if (out.ignored) return `ignored: ${out.ignored}`;
  if (out.skipped) return `skipped: ${out.skipped}`;
  const rs = Array.isArray(out.results) ? out.results : [out.result].filter(Boolean);
  if (rs.length) return rs.map(resultOutcome).join('; ');
  return out.verdict ? `reviewed: ${out.verdict}` : 'done';
}
const resultOutcome = (r) => r.skipped ? `skipped: ${r.skipped}` : r.outcome || `reviewed: ${r.verdict}`;

// Process queue for direct webhooks (kubernetes runtime). One trace per job, as for a YMQ message.
const inbox = createInbox({
  concurrency: cfg.ingest?.concurrency ?? 2,
  maxQueued: cfg.ingest?.maxQueued ?? 200,
  retryDelaysMs: cfg.ingest?.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS,
  run: (job, attempt) => {
    const lastAttempt = lastInboxAttempt(attempt, cfg.ingest?.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS);
    return span('queue.message', {
      ingest: 'direct',
      'github.delivery': job.delivery,
      'ingest.attempt': attempt,
      'queue.last_attempt': lastAttempt,
    }, (s) => handleMessage(job.body, s, { lastAttempt }));
  },
});

const server = http.createServer(createRequestHandler({ inbox, verifySignature, handleQueueEvent, flush }));

// Kubernetes sends SIGTERM before stopping the pod: we stop taking webhooks (503, readiness fails), finish what
// was started, and log what was not as {at:'dropped'} — redeliver.mjs brings it back. The pod's
// terminationGracePeriodSeconds is longer than the longest job, otherwise SIGKILL cuts a review midway.
process.once('SIGTERM', async () => {
  console.log(JSON.stringify({ at: 'shutdown', queued: inbox.queued, running: inbox.running }));
  await inbox.drain();
  await flush().catch(() => {});
  // Do not wait for keep-alive connections: the queue is empty, there is nothing left to answer.
  server.close();
  process.exit(0);
});

server.listen(PORT, () => console.log(`${brand().userAgent} listening on :${PORT}`));
