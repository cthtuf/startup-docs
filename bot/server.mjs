// docs-bot — event-driven serverless entrypoint.
// GitHub App webhook (push to any org repo's working branch) -> diff before..after ->
// LLM regenerates the card -> upsert the card block (cardMarkers, e.g. docs-bot:card) in README (CLAUDE.md gets a static pointer
// seeded once) -> open/refresh a doc-bot/card PR IN THAT repo, with the merger as reviewer.
// Loop-guard: ignore pushes authored by a bot (the bot's own commits, incl. its merges of card PRs; on Forgejo the
// bot is known by BOT_LOGIN) + the doc-bot/card branch is not the default branch, so its commits are ignored anyway.
// The forge (GitHub App or Forgejo bot user) is chosen by FORGE (forge/index.mjs); everything below is forge-neutral.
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
import { CONFIG, brand } from './config.mjs';
import { createForge } from './forge/index.mjs';
import { isBotUser } from './forge/common.mjs';
import { makeLlm, syncRepoRange, LlmError } from './core.mjs';
import { DEFAULT_COMMAND, handleReviewGate, handleReviewCommand, resolveReviewJobs, runQueuedReview } from './review.mjs';
import { withLlmBalanceRetry } from './review-balance.mjs';
import { openReviewQueue, reviewDelivery } from './review-queue.mjs';
import { withReviewSignal } from './review-execution.mjs';
import { createSharedReviewState } from './review-shared-state.mjs';
import { configureGitHubRateGate, GitHubApiError } from './forge/github-rate.mjs';
import { cardEnabled, sameOrg } from './repo-settings.mjs';
import { runSweep } from './sweep.mjs';
import {
  createInbox, createRequestHandler, lastYmqAttempt, lastInboxAttempt, DEFAULT_RETRY_DELAYS_MS, DEFAULT_MAX_RECEIVE_COUNT,
} from './ingest.mjs';
import { initTelemetry, installConsoleBridge, installFetchTracing, span, flush } from './telemetry.mjs';
import { t } from './i18n.mjs';

// OTLP → Grafana Cloud (Tempo + Loki) when OTEL_EXPORTER_OTLP_ENDPOINT is set; otherwise a no-op.
// Bridges first, so every existing console line and every GitHub/LiteLLM call inside a trace is captured.
installConsoleBridge();
installFetchTracing();


const cfg = CONFIG; // config.json + config.local.json (config.mjs)
// Without an org nothing is in scope (every event would be «outside org») — fail at start, not silently.
if (!cfg.org) throw new Error('config: org is not set — put it into bot/config.local.json (or env BOT_ORG)');
if (!cfg.stateRepo) throw new Error('config: stateRepo is not set — put it into bot/config.local.json (or env BOT_STATE_REPO)');
const PORT = process.env.PORT || 8080;

// GitHub (App) or Forgejo (the bot user's token) — by FORGE; past this point the core does not tell them apart.
const forge = createForge();
const hook = forge.webhook;
const queuePath = process.env[cfg.ingest.reviewQueuePathEnv];
const reviewQueue = queuePath && await openReviewQueue(queuePath, { maxQueued: cfg.ingest?.maxQueued });
const sharedRepo = process.env.BOT_REVIEW_STATE_REPO;
const sharedReview = sharedRepo && createSharedReviewState({
  forge, repo: sharedRepo, branch: process.env.BOT_REVIEW_STATE_BRANCH || cfg.stateBranch,
});
if (reviewQueue && forge.kind === 'github') configureGitHubRateGate(reviewQueue);
initTelemetry({
  reviewMetrics: reviewQueue ? () => reviewQueue.metrics() : null,
  reviewMetricsPrefix: cfg.ingest.reviewMetricsPrefix,
});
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

// A single wrapper per model owns the recovery probe for durable reviews.
const durableReviewLlm = reviewQueue
  ? withLlmBalanceRetry(reviewLlm, reviewQueue, process.env.REVIEW_LLM_MODEL || process.env.LLM_MODEL)
  : reviewLlm;

// cfg — a copy of the config for this message (with its repo settings), not the module one: jobs run in parallel.
async function handlePush(payload, cfg) {
  if (isBotUser(payload.sender?.type, payload.sender?.login, cfg.review?.botLogin)) return { ignored: 'bot push (loop-guard)' };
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
  const token = await forge.tokenFor(full);
  const res = await syncRepoRange({ forge, token, llm, cfg, repoName, base: payload.before, head: payload.after });

  if (res.tooLarge) {
    const note = t('card.tooLarge', { files: res.changedFiles, lines: res.diffLines, maxFiles: res.maxFiles, maxLines: res.maxLines });
    await forge.commitComment(token, full, payload.after, note);
    return { skipped: 'too_large', repo: full };
  }
  if (!res.wrote) return { repo: full, unchanged: true, flags: res.flags };

  const flags = res.flags || [];
  const body = t('card.prBody', { full, merger: merger || 'unknown', flags: flags.map((f) => `- ${f}`).join('\n') });
  const pr = await forge.ensurePR(token, full, cfg.prBranch, res.branch, `docs: sync ${brand().tag} card (README)`, body);
  if (cfg.card?.autoMerge && (await forge.mergeCardPR(token, full, pr.number, cfg.prBranch, cfg.card.mergeMethod))) {
    return { synced: full, pr: pr.url, merged: true, flags };
  }
  const reviewer = (await forge.requestReviewer(token, full, pr.number, merger)) ? merger : null;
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
  return guarded(s, async () => {
    const req = JSON.parse(body); // request-JSON from cloud_ymq (payload_format_type: request)
    const raw = req.isBase64Encoded
      ? Buffer.from(req.body || '', 'base64')
      : Buffer.from(req.body || '', 'utf8');
    if (!forge.verifySignature(pickHeader(req, hook.signatureHeader), raw)) {
      console.warn('docs-bot: bad signature — dropping message');
      s.setAttributes({ 'bot.outcome': 'bad signature' });
      return false; // drop, no retry
    }
    // A Forgejo webhook is normalised to GitHub's shape (synchronized → synchronize), then the path is one.
    const { event, payload } = forge.normalizeEvent(pickHeader(req, hook.eventHeader), JSON.parse(raw.toString('utf8')));
    return processEvent(event, payload, s, { lastAttempt, delivery: pickHeader(req, hook.deliveryHeader) });
  });
}

// A sweep job (sweep.mjs): a synthetic pull_request event the bot built from the API — no signature needed.
function handleSweepJob(job, s, { lastAttempt = false } = {}) {
  return guarded(s, () => processEvent(job.event, job.payload, s, { lastAttempt, delivery: job.delivery }));
}

// Settings of the event's repo into a COPY of the config, or the reason to ignore the event.
async function repoConfig(event, payload) {
  if (!['push', 'workflow_run', 'pull_request', 'issue_comment'].includes(event)) return { mcfg: cfg };
  const repo = payload.repository;
  if (!repo?.name || !sameOrg(repo.owner?.login, cfg.org)) return { ignored: `repo ${repo?.full_name} outside org ${cfg.org}`, outcome: 'ignored: outside org' };
  // Mirrors (Forgejo) are someone else's code, read-only: no cards, no reviews.
  if (!forge.inScope(repo)) return { ignored: `repo ${repo.full_name} is a mirror`, outcome: 'ignored: mirror' };
  const st = await span('settings.load', async () => forge.loadRepoMeta(await forge.tokenFor(`${cfg.org}/${repo.name}`), cfg, repo.name));
  // Which layer decided each override — answers "why did the bot stay silent here" from the logs alone.
  console.log(JSON.stringify({ at: 'settings', repo: repo.name, meta: st.meta, sources: st.sources, warnings: st.warnings }));
  return { mcfg: { ...cfg, repos: { [repo.name]: st.meta } } };
}

async function processEvent(event, payload, s, { lastAttempt, delivery }) {
  // Identify the webhook BEFORE any work (loadRepoMeta can throw) — shows what each billed invocation carried:
  // event type + repo + action (e.g. workflow_run/requested from a nightly cron = an ignored-but-billed call).
  console.log(JSON.stringify({ at: 'msg', ghEvent: event, repo: payload.repository?.full_name, action: payload.action, sender: payload.sender?.login, delivery }));
  s.setAttributes({
    'github.event': event,
    'github.repo': payload.repository?.full_name,
    'github.action': payload.action,
    'github.sender': payload.sender?.login,
    'github.delivery': delivery,
    'github.pr': payload.pull_request?.number ?? payload.issue?.number,
    'forge.kind': forge.kind,
  });
  // Every repo of cfg.org is in scope — there is no repo list. Per-repo overrides come fresh from the
  // repo's bot settings (GitHub: variables vars.prefix, e.g. DOCS_BOT_*; Forgejo: bot/settings.json) (repo → org →
  // config.json defaults), so a new repo works with zero setup and an override needs no commit or redeploy. A
  // transient fetch failure THROWS to the per-message catch → retry; a missing "Variables: Read" permission
  // degrades to the defaults (logged as warnings).
  // Repo settings go into a copy of the config, not into the shared cfg: in the kubernetes runtime messages are
  // processed in parallel (ingest.concurrency), and a shared cfg.repos would hand repo A's settings to repo B's review.
  const { mcfg, ignored, outcome } = await repoConfig(event, payload);
  if (ignored) {
    console.log(JSON.stringify({ ignored }));
    s.setAttributes({ 'bot.outcome': outcome });
    return false;
  }
  const out = await dispatch(event, payload, mcfg, lastAttempt, delivery);
  console.log(JSON.stringify(out));
  s.setAttributes({ 'bot.outcome': outcomeOf(out) });
  return false;
}

async function dispatchShared({ event, payload, cfg, lastAttempt, delivery }) {
  const results = [];
  let stateError;
  for (const job of await resolveReviewJobs({ forge, cfg, event, payload })) {
    try {
      results.push(await sharedReview.run(job, { lastAttempt, delivery },
        () => runQueuedReview({ forge, cfg, job, llm: reviewLlm, verifyLlm, lastAttempt })));
    } catch (error) {
      stateError ??= error;
    }
  }
  if (stateError) throw stateError;
  return { results };
}

function dispatch(event, payload, mcfg, lastAttempt, delivery) {
  const common = { payload, llm: reviewLlm, verifyLlm, cfg: mcfg, forge, lastAttempt };
  if (event === 'push') return handlePush(payload, mcfg);
  if (sharedReview && ['workflow_run', 'pull_request', 'issue_comment'].includes(event)) {
    if (event === 'issue_comment' && !String(payload.comment?.body ?? '').trim().startsWith(mcfg.review?.command || DEFAULT_COMMAND)) {
      return { ignored: 'not a review command' };
    }
    return dispatchShared({ ...common, event, delivery });
  }
  if (event === 'workflow_run' || event === 'pull_request') return handleReviewGate({ event, ...common });
  // A review command (review.command) comment on a PR → forced re-review with the human's extra context.
  if (event === 'issue_comment') return handleReviewCommand(common);
  return { ignored: `event ${event}` };
}

// Processing error → retry needed (true) or acknowledge the message (false).
async function guarded(s, fn) {
  try {
    return await fn();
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
    return true; // transient (LLM / forge / network) => NACK => redelivery => DLQ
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

// The direct webhook has already passed HMAC validation before createInbox invokes this callback.
function persistReview(job) {
  let original = job.payload;
  if (!original) {
    try {
      original = JSON.parse(Buffer.from(JSON.parse(job.body).body, 'base64').toString());
    } catch {
      return null;
    }
  }
  const { event, payload } = forge.normalizeEvent(job.event, original);
  if (!sameOrg(payload.repository?.owner?.login, cfg.org) || !forge.inScope(payload.repository)) return null;
  if (event === 'issue_comment' && !String(payload.comment?.body ?? '').trim().startsWith(cfg.review?.command || DEFAULT_COMMAND)) {
    return null;
  }
  return reviewDelivery(event, payload, job.delivery);
}

async function runDurable(job, lastAttempt) {
  try {
    const repo = job.payload?.repository ?? { name: job.full.split('/')[1], owner: { login: cfg.org } };
    const { mcfg } = await repoConfig(job.event ?? 'pull_request', { repository: repo });
    if (!mcfg) return false;
    if (job.payload) {
      const resolved = await resolveReviewJobs({ forge, cfg: mcfg, event: job.event, payload: job.payload });
      const current = [];
      for (const candidate of resolved) {
        const expectedTask = reviewQueue.current(candidate);
        const token = await forge.tokenFor(candidate.full);
        const pr = await forge.getPull(token, candidate.full, candidate.prNumber);
        if (pr?.state === 'open' && !pr.draft && pr.head?.sha === candidate.headSha) {
          current.push({ ...candidate, expectedTask });
        }
      }
      const admitted = reviewQueue.replace(job.id, current);
      if (admitted.includes('changed')) {
        return { deferred: { until: Date.now(), preserveAttempt: true } };
      }
      console.log(JSON.stringify({ at: 'review_admission', accepted: admitted.filter((state) => state === 'accepted').length,
        duplicate: admitted.filter((state) => state === 'duplicate').length, stale: resolved.length - current.length }));
    } else {
      const outcome = await withReviewSignal(job.signal, () => runQueuedReview({ forge, cfg: mcfg, job, queue: reviewQueue, llm: durableReviewLlm, verifyLlm, lastAttempt }));
      console.log(JSON.stringify({ at: 'review_result', job: job.id, repo: job.full, pr: job.prNumber, sha: job.headSha, ...outcome }));
    }
    return false;
  } catch (error) {
    if (job.signal?.aborted) return false;
    if (error.rateLimited || error.deferred) {
      return { deferred: { until: error.until, rateLimited: Boolean(error.rateLimited), reason: error.deferReason, preserveAttempt: true } };
    }
    const terminal = error instanceof GitHubApiError && error.status === 403;
    console.warn(JSON.stringify({ at: 'review_attempt_failed', status: error instanceof GitHubApiError ? error.status : undefined, terminal }));
    return !terminal;
  }
}

// Process queue for direct webhooks (kubernetes runtime). One trace per job, as for a YMQ message.
const inbox = createInbox({
  concurrency: cfg.ingest?.concurrency ?? 2,
  maxQueued: cfg.ingest?.maxQueued ?? 200,
  retryDelaysMs: cfg.ingest?.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS,
  reviewQueue,
  persistReview: reviewQueue ? persistReview : null,
  onStorageFailure() {
    process.exitCode = 1;
    process.emit('SIGTERM');
  },
  run: (job, attempt) => {
    const lastAttempt = lastInboxAttempt(attempt, cfg.ingest?.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS);
    return span('queue.message', {
      ingest: 'direct',
      'github.delivery': job.delivery,
      'ingest.attempt': attempt,
      'queue.last_attempt': lastAttempt,
    }, (s) => job.durable ? runDurable(job, lastAttempt)
      : job.payload ? handleSweepJob(job, s, { lastAttempt }) : handleMessage(job.body, s, { lastAttempt }));
  },
});

const server = http.createServer(createRequestHandler({
  inbox, verifySignature: forge.verifySignature, handleQueueEvent, flush,
  eventHeader: hook.eventHeader, signatureHeader: hook.signatureHeader, deliveryHeader: hook.deliveryHeader,
}));

// Sweep (sweep.mjs): every sweep.intervalMs it queues open PRs without a bot review on the current head — this
// brings back events lost on a pod restart, and on Forgejo, which has no redelivery, it is the only way.
// kubernetes runtime only: in serverless the container is frozen between calls.
if (reviewQueue) setInterval(() => {
  try { reviewQueue.prune(); } catch { console.warn('review queue cleanup failed'); }
}, 60 * 60_000).unref();

if (cfg.sweep?.enabled) {
  const tick = () => span('sweep', () => runSweep({ forge, cfg, enqueue: inbox.accept, knownHead: reviewQueue?.knownHead }))
    .then((r) => console.log(JSON.stringify({ at: 'sweep', ...r })))
    .catch((e) => { if (!e.rateLimited) console.error('docs-bot: sweep failed:', e); });
  setInterval(tick, cfg.sweep.intervalMs ?? 900000).unref();
}

// Kubernetes sends SIGTERM before stopping the pod: we stop taking webhooks (503, readiness fails), finish what
// was started, and log what was not as {at:'dropped'} — redeliver.mjs brings it back. The pod's
// terminationGracePeriodSeconds is longer than the longest job, otherwise SIGKILL cuts a review midway.
process.once('SIGTERM', async () => {
  console.log(JSON.stringify({ at: 'shutdown', queued: inbox.queued, running: inbox.running }));
  await inbox.drain();
  await flush().catch(() => {});
  if (reviewQueue) reviewQueue.close();
  // Do not wait for keep-alive connections: the queue is empty, there is nothing left to answer.
  server.close();
  process.exit(process.exitCode || 0);
});

server.listen(PORT, () => console.log(`${brand().userAgent} listening on :${PORT}`));
