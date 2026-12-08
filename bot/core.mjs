// Shared doc-bot logic. New model: the per-repo CARD lives in the code repo itself — a delimited
// block in its README (full card) + a compact block in its CLAUDE.md (auto-loaded context). The bot
// regenerates both from code and opens a doc-bot/card PR IN THAT repo. ecosystem/v* is human-owned:
// the bot only FLAGS it. Zero deps (node:fs for prompt/template, global fetch/Buffer).

import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { withRepoClone } from './clone.mjs';
import { span } from './telemetry.mjs';
import { t, fillPrompt, outputLanguageName, cardTemplateFile } from './i18n.mjs';
import { brand } from './config.mjs';

const USER_AGENT = brand().userAgent;

const API = 'https://api.github.com';
const ZERO_SHA = '0000000000000000000000000000000000000000';

export async function gh(token, path, init = {}) {
  const r = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': USER_AGENT,
      ...(init.headers || {}),
    },
  });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`GH ${path} -> ${r.status} ${await r.text()}`);
  if (r.status === 204) return {};
  return r.json();
}

export async function defaultBranch(token, full) {
  const meta = await gh(token, `/repos/${full}`);
  return meta.default_branch;
}

export async function latestSha(token, full, branch) {
  const c = await gh(token, `/repos/${full}/commits/${encodeURIComponent(branch)}`);
  return c.sha;
}
export async function compare(token, full, base, head) {
  return gh(token, `/repos/${full}/compare/${base}...${head}`);
}
// Git size of the repo in KB (history-inclusive — a conservative over-estimate of the depth-1 footprint).
// Used as a pre-flight guard so a pathologically large repo is never cloned into the tiny container.
export async function repoSizeKB(token, full) {
  const m = await gh(token, `/repos/${full}`);
  return m?.size ?? 0;
}

function truncate(s, n) {
  return s.length > n ? s.slice(0, n) + `\n...[truncated at ${n} chars]...` : s;
}
export function buildDiffText(files, maxChars) {
  const text = (files || [])
    .map((f) => `### ${f.filename} (${f.status}, +${f.additions}/-${f.deletions})\n${f.patch || '(no textual patch)'}`)
    .join('\n\n');
  return truncate(text, maxChars);
}

// --- initial-pass material (README + tree + signal files) ---
const SIGNAL_FILES = [
  'package.json', 'pyproject.toml', 'requirements.txt', 'go.mod',
  'Dockerfile', 'docker-compose.yml', 'Makefile',
  'openapi.yaml', 'openapi.json', 'prisma/schema.prisma',
  '.env.example', 'chart/values.yaml',
];
export async function fileContent(token, full, path, ref) {
  const r = await gh(token, `/repos/${full}/contents/${encodeURI(path)}?ref=${encodeURIComponent(ref)}`);
  return r && r.content ? Buffer.from(r.content, 'base64').toString('utf8') : null;
}
export async function gatherBaseline(token, full, branch, maxChars) {
  const rd = await gh(token, `/repos/${full}/readme?ref=${encodeURIComponent(branch)}`);
  const readme = rd && rd.content ? Buffer.from(rd.content, 'base64').toString('utf8') : '';
  const br = await gh(token, `/repos/${full}/branches/${encodeURIComponent(branch)}`);
  const treeSha = br?.commit?.commit?.tree?.sha;
  const tr = treeSha ? await gh(token, `/repos/${full}/git/trees/${treeSha}?recursive=1`) : null;
  const paths = (tr?.tree || []).filter((t) => t.type === 'blob').map((t) => t.path);
  const present = new Set(paths);
  const files = [];
  for (const p of SIGNAL_FILES) {
    if (!present.has(p)) continue;
    const c = await fileContent(token, full, p, branch);
    if (c) files.push(`### ${p}\n${c.slice(0, 8000)}`);
  }
  const material =
    `## README\n${readme || '(none)'}\n\n` +
    `## FILE TREE (${paths.length} files, first 400)\n${paths.slice(0, 400).join('\n')}\n\n` +
    `## KEY FILES\n${files.join('\n\n') || '(none)'}`;
  return material.length > maxChars ? material.slice(0, maxChars) + '\n...[truncated]...' : material;
}

// --- checkout-backed material (a local clone of the repo at the exact head SHA, from clone.mjs) ---
// With a working copy the bot reads WHOLE files from disk (not just truncated patches / API blobs),
// deterministically and without extra API round-trips. These mirror the API gatherers above but source
// from the clone; the API versions stay as the fallback when cloning is disabled.

// Tracked-ish file list from the checkout (recursive, .git and node_modules excluded), POSIX paths.
export function listCheckoutFiles(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => relative(dir, join(d.parentPath || d.path, d.name)).split(sep).join('/'))
    .filter((p) => !p.startsWith('.git/') && !p.includes('node_modules/'));
}

function readFileSafe(dir, path, maxBytes) {
  try {
    const buf = readFileSync(join(dir, path));
    if (buf.includes(0)) return null; // binary — skip
    return buf.toString('utf8').slice(0, maxBytes);
  } catch {
    return null; // missing / unreadable (e.g. a deleted path)
  }
}

// Baseline material from the checkout: README + file tree (from disk) + key signal files (full-ish).
export function gatherBaselineFromCheckout(dir, maxChars) {
  const paths = listCheckoutFiles(dir);
  const present = new Set(paths);
  const readme =
    ['README.md', 'readme.md', 'README'].map((p) => readFileSafe(dir, p, 20000)).find(Boolean) || '';
  const files = [];
  for (const p of SIGNAL_FILES) {
    if (!present.has(p)) continue;
    const c = readFileSafe(dir, p, 8000);
    if (c) files.push(`### ${p}\n${c}`);
  }
  const material =
    `## README\n${readme || '(none)'}\n\n` +
    `## FILE TREE (${paths.length} files, first 400)\n${paths.slice(0, 400).join('\n')}\n\n` +
    `## KEY FILES\n${files.join('\n\n') || '(none)'}`;
  return material.length > maxChars ? material.slice(0, maxChars) + '\n...[truncated]...' : material;
}

// Full bodies of the changed files, read from the checkout — the grounding the diff alone can't give
// (a truncated patch shows only touched lines; the card often needs the whole file). Bounded by a
// per-file and a total byte budget so a big PR can't blow the LLM context.
export function readChangedFiles(dir, files, { maxFileBytes, maxTotalBytes }) {
  let total = 0;
  const out = [];
  for (const f of files || []) {
    if (f.status === 'removed') continue;
    if (total >= maxTotalBytes) {
      out.push(`### ...[${(files.length) - out.length} more changed files omitted: total byte budget reached]...`);
      break;
    }
    const body = readFileSafe(dir, f.filename, Math.min(maxFileBytes, maxTotalBytes - total));
    if (body == null) continue; // deleted / binary / unreadable
    total += body.length;
    out.push(`### ${f.filename}\n${body}`);
  }
  return out.join('\n\n');
}

// Read a specific list of files (by path) from the checkout — for the plan-review path, which grounds on
// named docs (the plan file + the ecosystem/* it must conform to), not on the PR's changed files. Same
// per-file/total byte budget; missing paths are skipped silently (a plan may cite a doc that moved).
export function readNamedFiles(dir, paths, { maxFileBytes, maxTotalBytes }) {
  let total = 0;
  const out = [];
  for (const p of paths || []) {
    if (total >= maxTotalBytes) {
      out.push(`### ...[more files omitted: total byte budget reached]...`);
      break;
    }
    const body = readFileSafe(dir, p, Math.min(maxFileBytes, maxTotalBytes - total));
    if (body == null) continue; // missing / binary / unreadable
    total += body.length;
    out.push(`### ${p}\n${body}`);
  }
  return out.join('\n\n');
}

// --- Reuse index (reuse-over-reinvent lens) ---
// The reviewer only knows "what already exists" from the context it's given, and the diff shows only the
// CHANGED files — so a duplicated helper/status/endpoint living in an UNCHANGED file is invisible. This
// closes that gap deterministically: pull the identifiers the PR INTRODUCES (declared on added lines),
// grep them across the WHOLE repo excluding the changed files, and hand the model "X — already present at
// file:line" hints. Cheap, language-light, no index/agent needed.

const STOP_IDENTS = new Set([
  'const', 'let', 'var', 'function', 'class', 'type', 'value', 'result', 'data', 'error', 'index', 'item',
  'name', 'id', 'key', 'props', 'state', 'true', 'false', 'null', 'undefined', 'return', 'async', 'await',
  'export', 'default', 'import', 'from', 'this', 'self', 'None', 'True', 'False', 'string', 'number', 'boolean',
]);

// Identifiers a PR DECLARES on added diff lines (functions/classes/consts/types/enums + kebab/snake string
// literals like new routes/statuses/flags). Pure — operates on the files' `.patch`. Returns unique names.
export function extractIntroducedIdentifiers(files) {
  const names = new Set();
  const decl = /(?:function|class|const|let|var|enum|interface|type)\s+([A-Za-z_$][\w$]{3,})/g;
  const py = /(?:def|class)\s+([A-Za-z_]\w{3,})/g;
  const strid = /['"`]([a-z][a-z0-9]*(?:[_-][a-z0-9]+){1,})['"`]/g; // 'rag-search', 'payment_failed', route names…
  for (const f of files || []) {
    if (f.status === 'removed') continue;
    const added = String(f.patch || '')
      .split('\n')
      .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
      .map((l) => l.slice(1))
      .join('\n');
    let m;
    for (const re of [decl, py]) { re.lastIndex = 0; while ((m = re.exec(added))) names.add(m[1]); }
    strid.lastIndex = 0; let c = 0;
    while ((m = strid.exec(added)) && c < 25) { names.add(m[1]); c++; }
  }
  return [...names].filter((n) => n.length >= 4 && !STOP_IDENTS.has(n) && !STOP_IDENTS.has(n.toLowerCase()));
}

// git grep each name across the clone's tracked files, EXCLUDING the changed files — a hit means the thing
// likely already exists elsewhere. Bounded by name count / hits-per-name / total bytes. Pure-ish (spawns git).
export function grepRepo(dir, names, { changedPaths = [], maxNames = 40, maxHitsPer = 5, maxTotalBytes = 40000 } = {}) {
  const changed = new Set(changedPaths);
  const out = [];
  let total = 0;
  for (const name of (names || []).slice(0, maxNames)) {
    if (total >= maxTotalBytes) break;
    const r = spawnSync('git', ['-C', dir, 'grep', '-nFw', '--', name], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    if (r.status !== 0 || !r.stdout) continue; // git grep exit 1 = no match (not an error)
    const hits = r.stdout.split('\n').filter(Boolean)
      .filter((line) => { const p = line.split(':', 1)[0]; return p && !changed.has(p); })
      .slice(0, maxHitsPer);
    if (!hits.length) continue;
    const block = `• "${name}" — already present elsewhere:\n${hits.map((h) => `    ${h}`).join('\n')}`;
    total += block.length;
    out.push(block);
  }
  return out.join('\n\n');
}

// Combined: names the PR introduces that ALSO appear elsewhere in the repo (reuse-before-reinvent signal).
export function gatherReuseIndex(dir, files, opts = {}) {
  const names = extractIntroducedIdentifiers(files);
  if (!names.length) return '';
  return grepRepo(dir, names, { changedPaths: (files || []).map((f) => f.filename), ...opts });
}

// --- LLM ---
// The card is written in the bot language (PLATFORM_LOCALE): the prompt with the language filled in and the template with headings in it.
const SYSTEM = fillPrompt(readFileSync(new URL('./prompt.md', import.meta.url), 'utf8').trim());
const TEMPLATE = readFileSync(new URL(cardTemplateFile(), import.meta.url), 'utf8').trim();

// Static, generic CLAUDE.md pointer. The bot SEEDS it once (if the context block, claudeMarkers, is absent) and
// then never rewrites it — CLAUDE.md is auto-loaded every session, so it must stay a cheap pointer,
// not a copy of the README. Depth is read on demand from README.md (the card block is bot-fresh).
export const CLAUDE_POINTER = t('card.claudePointer');

// Guard note placed just below the card block on a FRESH README, so humans keep the section unique.
export const CARD_GUARD_NOTE = t('card.guardNote');

// `temperature` (default 0.1 for card-gen) is OMITTED when null — reasoning models ignore it
// (DeepSeek in thinking mode) or degrade at ~0 (Qwen), so the review path passes null. `extraBody`
// merges provider knobs (e.g. `reasoning_effort` for a reasoning model) at the top level, spread
// FIRST so it can never clobber model/response_format/messages.
// SSE assembly of a streaming chat-completions answer. LiteLLM sends the headers RIGHT AWAY (200 OK), then streams
// `data: {json}\n\n` frames — so the default undici headersTimeout (300 s) physically cannot fire, and a slow
// reasoning model no longer looks like "no headers for 5 minutes". We take only delta.content
// (delta.reasoning_content, e.g. from DeepSeek, is ignored — the reasoning must not end up in the JSON answer).
async function readSseContent(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let content = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1); // a frame split between reads stays in buf until '\n' arrives
      if (!line.startsWith('data:')) continue; // empty separators / SSE comments
      const data = line.slice(5).trim();
      if (data === '[DONE]') continue;
      try {
        const delta = JSON.parse(data).choices?.[0]?.delta;
        if (delta?.content) content += delta.content;
      } catch {
        /* keepalive / non-JSON line — ignored */
      }
    }
  }
  return content || '{}';
}

// An LLM failure with a class: terminal — a retry will not help (401/402/403: key, balance, model access), otherwise
// transient (429, 5xx, timeout, network) — the queue retries. The message still starts with `LLM -> <code>`:
// the DocsBotLlmErrors alert watches for that line in the logs (README → "Telemetry"). `reason` is a short reason
// for the PR comment, without the whole response body.
export class LlmError extends Error {
  constructor(message, { status = null, terminal = false, reason = '' } = {}) {
    super(message);
    this.name = 'LlmError';
    this.status = status;
    this.terminal = terminal;
    this.reason = reason;
  }
}

const TERMINAL_LLM_STATUS = new Set([401, 402, 403]);
export const isTerminalLlmStatus = (status) => TERMINAL_LLM_STATUS.has(status);

// "402 Insufficient Balance" from a LiteLLM answer like
// {"error":{"message":"litellm.APIError: APIError: DeepseekException - Insufficient Balance. Received Model Group=…"}}.
// Exception class prefixes and the LiteLLM tail are cut off, keys like sk-… are masked. Pure.
export function llmErrorReason(status, text) {
  let msg = String(text || '');
  try {
    const j = JSON.parse(msg);
    msg = j?.error?.message ?? j?.message ?? j?.detail ?? msg;
  } catch { /* not JSON — take it as is */ }
  msg = String(msg).split('\n')[0];
  msg = msg.replace(/\.?\s*Received Model Group.*$/i, '');
  while (/^[\w.]*(Error|Exception)\s*[:-]\s*/.test(msg)) msg = msg.replace(/^[\w.]*(Error|Exception)\s*[:-]\s*/, '');
  msg = msg.replace(/sk-[A-Za-z0-9_-]{4,}/g, 'sk-***').replace(/\s+/g, ' ').trim().replace(/\.$/, '');
  if (msg.length > 100) msg = `${msg.slice(0, 100)}…`;
  return [status, msg].filter(Boolean).join(' ');
}

// A network-level or timeout failure is transient: the queue retries.
function transportError(e, timeoutMs) {
  if (e instanceof LlmError) return e;
  const timedOut = /exceeded \d+ms|abort/i.test(`${e?.name} ${e?.message}`);
  const reason = timedOut
    ? t('llm.timeout', { seconds: Math.round(timeoutMs / 1000) })
    : t('llm.network', { cause: e?.cause?.code || e?.message || t('llm.networkUnknown') });
  return new LlmError(`LLM -> ${timedOut ? 'timeout' : 'network'} ${e?.message || e}`, { reason });
}

async function httpError(r) {
  const text = await r.text().catch(() => '');
  return new LlmError(`LLM -> ${r.status} ${text}`, {
    status: r.status, terminal: isTerminalLlmStatus(r.status), reason: llmErrorReason(r.status, text),
  });
}

// `stream:true` (the review path) bypasses undici's 300-second headersTimeout: the headers arrive at once and tokens
// flow, so a multi-minute reasoning review no longer fails with UND_ERR_HEADERS_TIMEOUT. `timeoutMs` is a hard
// limit on the whole request via AbortController, set BELOW the container's execution_timeout (600 s), so the chain
// stays ordered: litellm-timeout ≤ client-timeout ≤ execution_timeout ≤ queue-visibility.
// Any failure is an LlmError (see above): the caller decides whether to retry or to say in the PR that the LLM is unavailable.
export function makeLlm({ base, key, model, temperature = 0.1, extraBody, stream = false, timeoutMs = 570000 }) {
  return (system, userMsg) => span('llm.chat', { 'gen_ai.request.model': model, 'llm.stream': stream, 'llm.prompt_chars': system.length + userMsg.length }, async (s) => {
    const payload = {
      ...(extraBody || {}),
      model,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: userMsg },
      ],
    };
    if (temperature !== null && temperature !== undefined) payload.temperature = temperature;
    if (stream) payload.stream = true;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error(`LLM request exceeded ${timeoutMs}ms`)), timeoutMs);
    try {
      const r = await fetch(`${base.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: ac.signal,
      });
      if (!r.ok) throw await httpError(r);
      let content;
      if (stream) content = await readSseContent(r.body);
      else {
        const j = await r.json();
        content = j.choices?.[0]?.message?.content ?? '{}';
        s.setAttributes({ 'gen_ai.usage.input_tokens': j.usage?.prompt_tokens, 'gen_ai.usage.output_tokens': j.usage?.completion_tokens });
      }
      s.setAttributes({ 'llm.response_chars': String(content ?? '').length });
      return content;
    } catch (e) {
      const err = transportError(e, timeoutMs);
      s.setAttributes({ 'llm.error_status': err.status ?? undefined, 'llm.error_terminal': err.terminal });
      throw err;
    } finally {
      clearTimeout(timer);
    }
  });
}

// Returns { card, flags }.
export async function updateFacts(llm, { full, branch, commitLines, diffText, currentCard, narrative, baselineMaterial, checkoutFiles }) {
  const narrativeLine = narrative ? `Higher-level docs to FLAG if contradicted: ${narrative}\n\n` : '';
  // The checkout gives WHOLE changed files (the diff shows only touched lines) — ground the card on them.
  const fullFiles = checkoutFiles ? `\n\n--- FULL CHANGED FILES (from a checkout at head — use for context beyond the patch) ---\n${checkoutFiles}` : '';
  const body = baselineMaterial
    ? `INITIAL PASS — no diff. Build the card from the repo material below.\n\n--- REPO MATERIAL ---\n${baselineMaterial}`
    : `--- CODE DIFF ---\n${diffText}${fullFiles}`;
  const user = `Repository: ${full} (branch ${branch})\nCommits:\n${commitLines.join('\n')}\n\n${narrativeLine}--- REQUIRED CARD STRUCTURE (fill exactly, keep order, ${outputLanguageName()}) ---\n${TEMPLATE}\n\n--- CURRENT CARD ---\n${currentCard}\n\n${body}`;
  const content = await llm(SYSTEM, user);
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    parsed = { readme_card: currentCard, flags: ['LLM returned non-JSON; card unchanged'] };
  }
  return {
    card: (parsed.readme_card || currentCard).trim(),
    flags: parsed.flags || [],
  };
}

// --- delimited-block helpers (bot owns only the block; human text around it is untouched) ---
export function extractBlock(text, start, end) {
  if (!text) return '';
  const i = text.indexOf(start);
  const j = text.indexOf(end);
  if (i === -1 || j === -1 || j < i) return '';
  return text.slice(i + start.length, j).trim();
}
export function upsertBlock(text, start, end, block) {
  const wrapped = `${start}\n${block}\n${end}`;
  if (text && text.includes(start) && text.includes(end)) {
    const before = text.slice(0, text.indexOf(start));
    const after = text.slice(text.indexOf(end) + end.length);
    return `${before}${wrapped}${after}`;
  }
  if (!text || !text.trim()) return `${wrapped}\n`;
  const lines = text.split('\n');
  if (lines[0].startsWith('# ')) {
    const rest = lines.slice(1).join('\n').replace(/^\n+/, '');
    return `${lines[0]}\n\n${wrapped}\n\n${rest}`;
  }
  return `${wrapped}\n\n${text}`;
}

// --- Contents API + PR (target = the CODE repo) ---
export async function ensureBranch(token, repo, branch, baseBranch) {
  const ref = await gh(token, `/repos/${repo}/git/ref/heads/${encodeURIComponent(branch)}`);
  if (ref) return;
  const baseRef = await gh(token, `/repos/${repo}/git/ref/heads/${encodeURIComponent(baseBranch)}`);
  await gh(token, `/repos/${repo}/git/refs`, {
    method: 'POST',
    body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: baseRef.object.sha }),
  });
}
export async function putFile(token, repo, branch, path, contentStr, message) {
  const apiPath = `/repos/${repo}/contents/${encodeURI(path)}`;
  const refQuery = `?ref=${encodeURIComponent(branch)}`;
  const send = (sha) => {
    const body = { message, branch, content: Buffer.from(contentStr).toString('base64') };
    if (sha) body.sha = sha;
    return gh(token, apiPath, { method: 'PUT', body: JSON.stringify(body) });
  };
  const existing = await gh(token, `${apiPath}${refQuery}`);
  try {
    await send(existing && existing.sha);
  } catch (e) {
    // Read-after-create race: a freshly created branch isn't yet visible to the contents
    // read, so the GET above 404'd (→ null → no sha), but the file DOES exist on the branch
    // → GitHub answers the PUT with 422 "sha wasn't supplied". The write path is consistent,
    // so re-fetch the sha and retry once.
    if (!/->\s*422\b/.test(e.message) || !/sha/i.test(e.message)) throw e;
    const fresh = await gh(token, `${apiPath}${refQuery}`);
    if (!fresh || !fresh.sha) throw e;
    await send(fresh.sha);
  }
}

const REVIEW_CLAIM_DIR = 'bot/.review-claims';
const reviewClaimPath = (dedupKey) => `${REVIEW_CLAIM_DIR}/${dedupKey.replace(/[^A-Za-z0-9._-]/g, '_')}.json`;

// Atomic review-dedup claim on the state branch (git contents CAS). alreadyReviewed is a check-then-act read
// of GitHub's eventually-consistent review list ~100s BEFORE a review posts (the LLM call sits between), so
// two triggers for ONE head SHA (pull_request + workflow_run) each pass the read and BOTH post — the
// double-review bug. claimReview takes (repo,pr,sha) FIRST: a create-only contents PUT (no sha) answers 201
// for the single winner and 422 for any later contender. A crashed review leaves a stale claim; one older
// than staleMs is taken over (conditional PUT on its blob sha) so the SHA can still be reviewed. staleMs
// defaults above the container execution_timeout (600s) so an ACTIVE review is never stolen mid-flight.
// Returns true = proceed, false = another trigger owns this SHA (skip). nowMs is injectable for tests.
export async function claimReview(token, cfg, dedupKey, { staleMs = 900000, nowMs } = {}) {
  const apiPath = `/repos/${cfg.stateRepo}/contents/${encodeURI(reviewClaimPath(dedupKey))}`;
  const now = nowMs ?? Date.now();
  const body = (sha) => JSON.stringify({
    message: `chore(doc-bot): claim review ${dedupKey} [skip ci]`,
    branch: cfg.stateBranch,
    content: Buffer.from(JSON.stringify({ key: dedupKey, ts: now })).toString('base64'),
    ...(sha ? { sha } : {}),
  });
  const put = (payload) => fetch(`${API}${apiPath}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': USER_AGENT,
      'Content-Type': 'application/json',
    },
    body: payload,
  });
  const created = await put(body()); // create-only: no sha → 201 if the file is new, 422 if it already exists
  if (created.status === 201) return true;
  if (created.status !== 422) throw new Error(`claimReview ${dedupKey} -> ${created.status} ${await created.text()}`);
  // 422: a claim already exists. Take it over ONLY if stale (a prior run crashed after claiming, before posting).
  const existing = await gh(token, `${apiPath}?ref=${encodeURIComponent(cfg.stateBranch)}`);
  if (!existing?.sha) return false; // vanished between PUT and GET → treat as actively held (safe: skip)
  let ts = 0;
  try {
    ts = JSON.parse(Buffer.from(existing.content || '', 'base64').toString('utf8')).ts || 0;
  } catch {
    /* unreadable claim → ts=0 → treated as stale below */
  }
  if (now - ts < staleMs) return false; // fresh claim → another instance is actively reviewing this SHA
  const taken = await put(body(existing.sha)); // stale → overwrite (CAS on the current blob sha)
  if (taken.status === 200 || taken.status === 201) return true;
  if (taken.status === 409 || taken.status === 422) return false; // lost the takeover race to another instance
  throw new Error(`claimReview takeover ${dedupKey} -> ${taken.status} ${await taken.text()}`);
}

// Best-effort release of a review claim after the review posts, so the claims dir stays near-empty. A failed
// release is ignored — claimReview's stale-takeover backstops an orphaned claim.
export async function releaseReview(token, cfg, dedupKey) {
  const apiPath = `/repos/${cfg.stateRepo}/contents/${encodeURI(reviewClaimPath(dedupKey))}`;
  try {
    const existing = await gh(token, `${apiPath}?ref=${encodeURIComponent(cfg.stateBranch)}`);
    if (existing?.sha) {
      await gh(token, apiPath, {
        method: 'DELETE',
        body: JSON.stringify({ message: `chore(doc-bot): release review claim ${dedupKey} [skip ci]`, branch: cfg.stateBranch, sha: existing.sha }),
      });
    }
  } catch {
    /* best-effort: a stale claim is reclaimed by claimReview's staleMs takeover */
  }
}

export async function ensurePR(token, repo, head, base, title, body) {
  const owner = repo.split('/')[0];
  const open = await gh(token, `/repos/${repo}/pulls?head=${owner}:${encodeURIComponent(head)}&base=${base}&state=open`);
  if (open && open.length) {
    await gh(token, `/repos/${repo}/pulls/${open[0].number}`, { method: 'PATCH', body: JSON.stringify({ body }) });
    return { number: open[0].number, url: open[0].html_url };
  }
  const pr = await gh(token, `/repos/${repo}/pulls`, { method: 'POST', body: JSON.stringify({ title, head, base, body }) });
  return { number: pr.number, url: pr.html_url };
}
// Card PRs only touch the managed README/CLAUDE.md blocks and nobody reads them — merge right away.
// Needs the App in the bypass list of the org ruleset (required review); without it GitHub answers
// 405 and the PR simply stays open for a human, as before. The branch is deleted after the merge so
// the next sync starts from fresh base and never conflicts with a stale doc-bot/card.
export async function mergeCardPR(token, repo, prNumber, branch, method = 'merge') {
  try {
    await gh(token, `/repos/${repo}/pulls/${prNumber}/merge`, { method: 'PUT', body: JSON.stringify({ merge_method: method }) });
  } catch (e) {
    console.warn(`mergeCardPR(${repo}#${prNumber}) skipped: ${e.message}`);
    return false;
  }
  try {
    await gh(token, `/repos/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, { method: 'DELETE' });
  } catch (e) {
    console.warn(`mergeCardPR: branch ${branch} not deleted: ${e.message}`);
  }
  return true;
}
export async function requestReviewer(token, repo, prNumber, login) {
  if (!login || login.endsWith('[bot]')) return false;
  try {
    await gh(token, `/repos/${repo}/pulls/${prNumber}/requested_reviewers`, {
      method: 'POST',
      body: JSON.stringify({ reviewers: [login] }),
    });
    return true;
  } catch (e) {
    console.warn(`requestReviewer(${login}) skipped: ${e.message}`);
    return false;
  }
}
export async function commitComment(token, full, sha, body) {
  try {
    await gh(token, `/repos/${full}/commits/${sha}/comments`, { method: 'POST', body: JSON.stringify({ body }) });
    return true;
  } catch (e) {
    console.warn(`commitComment skipped: ${e.message}`);
    return false;
  }
}

// --- Pull-request review helpers (used by the review path — review.mjs) ---
// A PR's changed files (paginated; capped so a huge PR can't blow memory/time in the tiny container).
export async function listPullFiles(token, full, prNumber, maxPages = 10) {
  const files = [];
  for (let page = 1; page <= maxPages; page++) {
    const batch = await gh(token, `/repos/${full}/pulls/${prNumber}/files?per_page=100&page=${page}`);
    if (!batch || !batch.length) break;
    files.push(...batch);
    if (batch.length < 100) break;
  }
  return files;
}
export async function getPull(token, full, prNumber) {
  return gh(token, `/repos/${full}/pulls/${prNumber}`);
}
// The commit itself without the diff (git data API): only the parents are needed — for the "base merge only" check.
// GET /commits/{sha} would also pull the merge's files, and a merge of a fresh base can have hundreds of them.
export async function getCommit(token, full, sha) {
  return gh(token, `/repos/${full}/git/commits/${encodeURIComponent(sha)}`);
}
// A comment in the PR conversation (issue comment) — "review not done, LLM unavailable".
export async function createIssueComment(token, full, prNumber, body) {
  return gh(token, `/repos/${full}/issues/${prNumber}/comments`, { method: 'POST', body: JSON.stringify({ body }) });
}
// Open PRs whose head is `sha` — the fork fallback when a run payload's pull_requests[] comes back empty.
export async function openPullsForSha(token, full, sha) {
  const pulls = await gh(token, `/repos/${full}/commits/${encodeURIComponent(sha)}/pulls`);
  return (pulls || []).filter((p) => p.state === 'open');
}
export async function listReviews(token, full, prNumber) {
  return (await gh(token, `/repos/${full}/pulls/${prNumber}/reviews?per_page=100`)) || [];
}
// Top-level PR conversation comments (issue comments) — for the prior-review/thread grounding of every review.
export async function listIssueComments(token, full, prNumber) {
  return (await gh(token, `/repos/${full}/issues/${prNumber}/comments?per_page=100`)) || [];
}
// Inline review comments (the bot's findings + the humans' replies under them) — same thread grounding.
export async function listReviewComments(token, full, prNumber) {
  return (await gh(token, `/repos/${full}/pulls/${prNumber}/comments?per_page=100`)) || [];
}
// Submit a PR review in ONE call (event + summary + inline comments). If an inline anchor is rejected
// (a line not in the diff → 422), re-post the verdict + summary WITHOUT inline comments, so one bad
// anchor can't drop the whole review.
export async function createReview(token, full, prNumber, { event, body, comments, commitId }) {
  const payload = { event, body: body || '' };
  if (commitId) payload.commit_id = commitId;
  if (comments && comments.length) payload.comments = comments;
  try {
    return await gh(token, `/repos/${full}/pulls/${prNumber}/reviews`, { method: 'POST', body: JSON.stringify(payload) });
  } catch (e) {
    if (!payload.comments || !/->\s*422\b|line|position|diff/i.test(e.message)) throw e;
    delete payload.comments;
    return gh(token, `/repos/${full}/pulls/${prNumber}/reviews`, { method: 'POST', body: JSON.stringify(payload) });
  }
}
// Report the review verdict as a check-run (the Hybrid required-check, e.g. `docs-review`). Needs the
// App's Checks:write; NON-FATAL if it's missing (dark launch), so the review itself still posts.
export async function createCheckRun(token, full, { name, headSha, conclusion, title, summary }) {
  try {
    await gh(token, `/repos/${full}/check-runs`, {
      method: 'POST',
      body: JSON.stringify({ name, head_sha: headSha, status: 'completed', conclusion, output: { title, summary } }),
    });
    return true;
  } catch (e) {
    console.warn(`createCheckRun(${name}) skipped: ${e.message}`);
    return false;
  }
}
export async function requestReviewers(token, full, prNumber, logins) {
  const reviewers = (logins || []).filter((l) => l && !l.endsWith('[bot]'));
  if (!reviewers.length) return false;
  try {
    await gh(token, `/repos/${full}/pulls/${prNumber}/requested_reviewers`, { method: 'POST', body: JSON.stringify({ reviewers }) });
    return true;
  } catch (e) {
    console.warn(`requestReviewers skipped: ${e.message}`);
    return false;
  }
}

// --- One-repo sync: regenerate the README card block on doc-bot/card. CLAUDE.md gets a static
// pointer SEEDED once (never rewritten). Human text below the card is never touched. ---
export async function syncRepoRange({ token, llm, cfg, repoName, base, head }) {
  const meta = cfg.repos[repoName] || {};
  const full = `${cfg.org}/${repoName}`;
  // Working branch to document: per-repo `branch` override (e.g. "dev"), else the repo's real
  // default branch (auto-handles main vs master). The doc-bot/card PR is opened against it.
  const branch = meta.branch || (await defaultBranch(token, full));

  // Size-guard runs BEFORE any clone: an oversized PR is skipped without spending time/memory cloning.
  const isDiff = !!(base && head && base !== ZERO_SHA);
  let commitLines = [];
  let diffText = '';
  let changedFiles = null; // the compare()-file list, for reading whole bodies from the checkout
  if (isDiff) {
    const cmp = await compare(token, full, base, head);
    const nFiles = (cmp.files || []).length;
    const diffLines = (cmp.files || []).reduce((n, f) => n + (f.additions || 0) + (f.deletions || 0), 0);
    const maxFiles = cfg.skip?.maxChangedFiles ?? Infinity;
    const maxLines = cfg.skip?.maxDiffLines ?? Infinity;
    if (nFiles > maxFiles || diffLines > maxLines) {
      return { full, branch, head, tooLarge: true, changedFiles: nFiles, diffLines, maxFiles, maxLines };
    }
    commitLines = cmp.commits.map((c) => `- ${c.sha.slice(0, 7)} ${c.commit.message.split('\n')[0]}`);
    diffText = buildDiffText(cmp.files, cfg.maxDiffChars);
    changedFiles = cmp.files || [];
  } else {
    head = head || (await latestSha(token, full, branch));
    commitLines = [`(initial baseline at ${head.slice(0, 7)})`];
  }

  await ensureBranch(token, full, cfg.prBranch, branch);
  const readmePrev = (await fileContent(token, full, cfg.readmeFile, cfg.prBranch)) ?? '';
  const claudePrev = (await fileContent(token, full, cfg.claudeFile, cfg.prBranch)) ?? '';
  const currentCard =
    extractBlock(readmePrev, cfg.cardMarkers.start, cfg.cardMarkers.end) ||
    `# ${repoName}\n\n_(seed — maintained by doc-bot)_`;

  // Deterministically build the LLM material — from a checkout at the exact head SHA when cloning is
  // enabled (whole files, no API round-trips), else from the GitHub API (fallback). The clone is made
  // right here, BEFORE the LLM call, so the model is grounded on real files, not just the patch.
  const cloneEnabled = cfg.clone?.enabled !== false;
  const maxRepoKB = cfg.clone?.maxRepoKB ?? Infinity;
  const buildAndRun = async (repoDir) => {
    let baselineMaterial = null;
    let checkoutFiles = '';
    if (!isDiff) {
      baselineMaterial = repoDir
        ? gatherBaselineFromCheckout(repoDir, cfg.maxDiffChars)
        : await gatherBaseline(token, full, branch, cfg.maxDiffChars);
    } else if (repoDir) {
      checkoutFiles = readChangedFiles(repoDir, changedFiles, {
        maxFileBytes: cfg.clone?.maxFileBytes ?? 12000,
        maxTotalBytes: cfg.clone?.maxTotalBytes ?? 120000,
      });
    }
    return updateFacts(llm, {
      full, branch, commitLines, diffText, currentCard,
      narrative: meta.narrative, baselineMaterial, checkoutFiles,
    });
  };
  // Pre-flight size guard: never clone a pathologically large repo into the tiny (128 MB) container.
  // `--depth 1` skips history, but oversized blobs AT head would still be pulled — so gate on repo size
  // and fall back to the API gather (bounded signal files) when over the threshold.
  let willClone = cloneEnabled;
  let cloneSkipNote = null;
  if (willClone && Number.isFinite(maxRepoKB)) {
    const kb = await repoSizeKB(token, full);
    if (kb > maxRepoKB) {
      willClone = false;
      cloneSkipNote = t('card.cloneSkipped', { kb, maxKB: maxRepoKB });
    }
  }
  const { card, flags } = willClone
    ? await withRepoClone({ token, full, ref: head }, buildAndRun)
    : await buildAndRun(null);
  const outFlags = cloneSkipNote ? [cloneSkipNote, ...(flags || [])] : flags;

  // README: regenerate the card block. On a fresh README also drop the human guard-note below.
  let newReadme = upsertBlock(readmePrev, cfg.cardMarkers.start, cfg.cardMarkers.end, card);
  if (!readmePrev.trim()) newReadme = `${newReadme.trimEnd()}\n\n${CARD_GUARD_NOTE}\n`;

  let wrote = false;
  if (newReadme !== readmePrev) {
    await putFile(token, full, cfg.prBranch, cfg.readmeFile, newReadme, `docs: sync ${cfg.readmeFile} card [skip ci]`);
    wrote = true;
  }

  // CLAUDE.md: seed the static pointer ONCE if the context block is absent; never rewrite it after.
  if (!claudePrev.includes(cfg.claudeMarkers.start)) {
    const seeded = upsertBlock(claudePrev, cfg.claudeMarkers.start, cfg.claudeMarkers.end, CLAUDE_POINTER);
    await putFile(token, full, cfg.prBranch, cfg.claudeFile, seeded, `docs: seed ${cfg.claudeFile} pointer [skip ci]`);
    wrote = true;
  }

  return { full, branch, head, flags: outFlags, wrote };
}
