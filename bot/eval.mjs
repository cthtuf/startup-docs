// Review eval: run the code reviewer on real PRs (with known defects, or known clean) and score its verdicts —
// WITHOUT writing anything to the forge. Measures a change to the reviewer before it ships: run the same cases
// with and without the change (`--set` flips config keys) and compare.
//
//   GH_TOKEN=… LLM_BASE_URL=… LLM_API_KEY=… [REVIEW_LLM_MODEL=… REVIEW_VERIFY_MODEL=…] \
//     node bot/eval.mjs --cases <cases.json> [--set review.tools.enabled=false]… [--only <id>] [--out results.json]
//
// cases.json — [{ "id", "repo": "<name in cfg.org>", "pr": <n>, "expect": "request_changes" | "approve",
//                 "mention": ["REQ-39", "0.45"], "forbid": ["…"], "note": "what the defect is" }]
// `mention`: every string must occur in what the bot would post (summary + inline comments), case-insensitive;
// `forbid`: none may. Cases are product data — they live next to the product's docs, not here.
//
// Isolation: the PR is reviewed as if open and never reviewed before — the forge's earlier reviews and comments are
// hidden (they would leak the verdict), and every call that is not on the READ list is recorded, not made.
import { readFileSync, writeFileSync } from 'node:fs';
import { CONFIG } from './config.mjs';
import { createForge } from './forge/index.mjs';
import { makeLlm } from './core.mjs';
import { reviewOnePull, resolveReviewCfg } from './review.mjs';

const READS = new Set([
  'defaultBranch', 'latestSha', 'compare', 'repoSizeKB', 'getContents', 'fileContent', 'readme', 'treePaths',
  'listPullFiles', 'getPull', 'getCommit', 'openPullsForSha', 'listOpenPulls', 'loadRepoMeta', 'listOrgRepos',
  'listMergedPulls', 'listVars', 'tokenFor', 'cloneAuth', 'cloneUrl', 'webUrl', 'inScope', 'normalizeEvent',
]);
const BLIND = new Set(['listReviews', 'listIssueComments', 'listReviewComments']);

// The forge, read-only and blind to earlier reviews. Writes land in `writes` ({method, args}). Pure wrapper.
export function readOnlyForge(forge, writes = []) {
  return new Proxy(forge, {
    get(target, prop) {
      const v = target[prop];
      if (typeof v !== 'function') return v;
      if (BLIND.has(prop)) return async () => [];
      if (prop === 'getPull') return async (...a) => { const pr = await v.apply(target, a); return pr && { ...pr, state: 'open', draft: false }; };
      if (READS.has(prop)) return v.bind(target);
      return async (...args) => { writes.push({ method: String(prop), args }); return prop === 'claimReview' ? true : null; };
    },
  });
}

// What the bot would have posted: review bodies, their inline comments, issue comments. Pure.
export function postedText(writes) {
  const parts = [];
  for (const w of writes) {
    if (w.method === 'createReview') {
      const r = w.args[3] || {};
      parts.push(r.body || '', ...(r.comments || []).map((c) => `${c.path}:${c.line ?? ''} ${c.body || ''}`));
    } else if (w.method === 'createIssueComment') parts.push(String(w.args[3] || ''));
  }
  return parts.join('\n');
}

// The posted review event (APPROVE / REQUEST_CHANGES / COMMENT) → the verdict, or the result's own. Pure.
export function postedVerdict(writes, result) {
  const ev = [...writes].reverse().find((w) => w.method === 'createReview')?.args[3]?.event;
  return ev ? ev.toLowerCase() : (result?.verdict || result?.skipped || result?.outcome || 'none');
}

// One case → {pass, reasons}. Pure.
export function scoreCase(c, { verdict, text }) {
  const reasons = [];
  if (c.expect && verdict !== c.expect) reasons.push(`verdict ${verdict}, expected ${c.expect}`);
  const low = String(text || '').toLowerCase();
  for (const m of c.mention || []) if (!low.includes(String(m).toLowerCase())) reasons.push(`does not mention ${m}`);
  for (const f of c.forbid || []) if (low.includes(String(f).toLowerCase())) reasons.push(`mentions ${f}`);
  return { pass: !reasons.length, reasons };
}

// `a.b.c=value` → cfg with that key set (value as JSON when it parses, else a string). Pure (deep copy).
export function applyOverrides(cfg, sets) {
  const out = structuredClone(cfg);
  for (const s of sets) {
    const eq = s.indexOf('=');
    if (eq < 1) throw new Error(`--set ${s}: expected key.path=value`);
    const path = s.slice(0, eq).split('.');
    let raw = s.slice(eq + 1);
    try { raw = JSON.parse(raw); } catch { /* a plain string */ }
    let o = out;
    for (const k of path.slice(0, -1)) o = (o[k] ??= {});
    o[path.at(-1)] = raw;
  }
  return out;
}

// The aggregate. Pure.
export function summarize(results) {
  const by = (pred) => results.filter(pred);
  const defects = by((r) => r.expect === 'request_changes');
  const clean = by((r) => r.expect === 'approve');
  return {
    cases: results.length,
    passed: by((r) => r.pass).length,
    caught: defects.filter((r) => r.verdict === 'request_changes').length,
    defects: defects.length,
    falseBlocks: clean.filter((r) => r.verdict === 'request_changes').length,
    clean: clean.length,
    errors: by((r) => r.error).length,
    seconds: Math.round(results.reduce((n, r) => n + (r.ms || 0), 0) / 1000),
  };
}

function parseArgs(argv) {
  const a = { sets: [], only: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--cases') a.cases = argv[++i];
    else if (k === '--set') a.sets.push(argv[++i]);
    else if (k === '--only') a.only.push(argv[++i]);
    else if (k === '--out') a.out = argv[++i];
    else throw new Error(`unknown argument ${k}`);
  }
  if (!a.cases) throw new Error('--cases <file> is required');
  return a;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = applyOverrides(CONFIG, args.sets);
  const cases = JSON.parse(readFileSync(args.cases, 'utf8')).filter((c) => !args.only.length || args.only.includes(c.id));
  for (const k of ['LLM_BASE_URL', 'LLM_API_KEY']) if (!process.env[k]) throw new Error(`set ${k}`);
  const llmEnv = { base: process.env.LLM_BASE_URL, key: process.env.LLM_API_KEY };
  const llm = makeLlm({ ...llmEnv, model: process.env.REVIEW_LLM_MODEL || process.env.LLM_MODEL, temperature: cfg.review?.temperature ?? null, extraBody: cfg.review?.reasoningParams, stream: true, timeoutMs: cfg.review?.requestTimeoutMs ?? 570000 });
  const verifyLlm = makeLlm({ ...llmEnv, model: process.env.REVIEW_VERIFY_MODEL || process.env.LLM_MODEL, timeoutMs: cfg.review?.requestTimeoutMs ?? 570000 });
  const base = createForge();
  const results = [];
  for (const c of cases) {
    const writes = [];
    const forge = readOnlyForge(base, writes);
    const t0 = Date.now();
    let row = { id: c.id, repo: c.repo, pr: c.pr, expect: c.expect };
    try {
      const full = `${cfg.org}/${c.repo}`;
      const token = await forge.tokenFor(full);
      const st = await forge.loadRepoMeta(token, cfg, c.repo);
      const mcfg = { ...cfg, repos: { [c.repo]: st.meta } };
      const rc = resolveReviewCfg(mcfg, c.repo);
      const pr = await forge.getPull(token, full, c.pr);
      const result = await reviewOnePull({ forge, token, llm, verifyLlm, cfg: mcfg, rc, full, prNumber: c.pr, headSha: pr.head?.sha, force: true });
      const verdict = postedVerdict(writes, result);
      const text = postedText(writes);
      row = { ...row, verdict, ...scoreCase(c, { verdict, text }), parts: result.parts, toolCalls: result.toolCalls, unseen: result.coverage?.unseen?.length, text };
    } catch (e) {
      row = { ...row, verdict: 'error', pass: false, reasons: [String(e?.message || e)], error: true };
    }
    row.ms = Date.now() - t0;
    results.push(row);
    console.error(`${row.pass ? '✓' : '✗'} ${c.id} ${c.repo}#${c.pr}: ${row.verdict}${row.reasons?.length ? ` — ${row.reasons.join('; ')}` : ''} (${Math.round(row.ms / 1000)} s${row.toolCalls ? `, ${row.toolCalls} tool calls` : ''}${row.parts > 1 ? `, ${row.parts} parts` : ''})`);
  }
  const sum = summarize(results);
  console.log(JSON.stringify({ sets: args.sets, ...sum }));
  if (args.out) writeFileSync(args.out, JSON.stringify({ sets: args.sets, summary: sum, results }, null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(e.message); process.exit(2); });
