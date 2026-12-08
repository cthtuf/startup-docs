// Offline tests of the forge providers (forge/*.mjs) — no network: HTTP is stubbed, git talks to a local repo (file://).
//   1) the Forgejo provider on the fixtures in test-fixtures/forgejo/ (captured from a local Forgejo and anonymized):
//      a pull_request `synchronized` webhook with X-Forgejo-Signature, .diff split per file, a review with inline on
//      the right line, the thread via reviews/{id}/comments, contents create/update, merge, statuses, settings from a file;
//   2) the review core with BOTH providers: the same scenarios, the same outcome (what went to the forge and the LLM);
//   3) provider choice by env, instance values from env, a card through Forgejo (compare = git diff of two SHAs).
//
//   node bot/forge.test.mjs

import './test-env.mjs'; // template defaults, not the fork's config.local.json
import { readFileSync, mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import {
  createForgejoForge, parseUnifiedDiff, unquoteGitPath, normalizeForgejoEvent, toForgejoComment, createMemoryClaims,
} from './forge/forgejo.mjs';
import { createGithubForge } from './forge/github.mjs';
import { createForge, forgeKind } from './forge/index.mjs';
import { isBotUser } from './forge/common.mjs';
import { handleReviewGate, handleReviewCommand, reviewGateDecision, commandGateDecision, alreadyReviewed, LLM_UNAVAILABLE_MARKER } from './review.mjs';
import { resolveSettingsFile } from './repo-settings.mjs';
import { applyInstanceEnv } from './config.mjs';
import { createInbox, createRequestHandler } from './ingest.mjs';
import { syncRepoRange, LlmError } from './core.mjs';

let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? '✓' : '✗'} ${msg}`); if (!cond) failures++; };
const fixture = (name) => readFileSync(new URL(`./test-fixtures/forgejo/${name}`, import.meta.url), 'utf8');
const fixtureJson = (name) => JSON.parse(fixture(name));

const FJ = 'https://git.example.test';
const BOT_LOGIN = 'review-bot';
const reply = (status, body, text) => ({
  ok: status < 400, status, json: async () => body, text: async () => (text ?? JSON.stringify(body)),
});

// Forgejo with stubbed HTTP: routes — [method, path regexp, answer | (match, body, url) => answer]; everything is recorded in calls.
function fakeForgejo(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    const path = u.pathname.replace(/^\/api\/v1/, '') + u.search;
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body, auth: init.headers?.Authorization });
    for (const [m, re, res] of routes) {
      const match = m === method && re.exec(path);
      if (match) return typeof res === 'function' ? res(match, body, u) : res;
    }
    return reply(404, { message: `unexpected ${method} ${path}` });
  };
  const forge = createForgejoForge({ url: FJ, token: 'fj-token', webhookSecret: 'fixture-secret', botLogin: BOT_LOGIN, fetchImpl });
  return { forge, calls };
}

// --- 1. Forgejo webhook: signature, event, normalization ----------------------------------------------------
{
  const hook = fixtureJson('webhook-pull_request-synchronized.json');
  const { forge } = fakeForgejo([]);
  const raw = Buffer.from(hook.body);
  ok(forge.verifySignature(hook.headers['x-forgejo-signature'], raw), 'webhook: X-Forgejo-Signature (bare hex) passes');
  ok(!forge.verifySignature(hook.headers['x-hub-signature-256'], raw), 'webhook: the Forgejo provider rejects a signature with the sha256= prefix');
  ok(!forge.verifySignature(hook.headers['x-forgejo-signature'], Buffer.from(`${hook.body} `)), 'webhook: body changed by a byte → signature mismatch');
  ok(forge.webhook.eventHeader === 'x-forgejo-event' && hook.headers['x-forgejo-event'] === 'pull_request', 'webhook: the event comes from X-Forgejo-Event');
  const payload = JSON.parse(hook.body);
  ok(payload.action === 'synchronized', 'fixture: Forgejo sends action synchronized');
  const n = forge.normalizeEvent('pull_request', payload);
  ok(n.event === 'pull_request' && n.payload.action === 'synchronize' && payload.action === 'synchronized', 'normalizeEvent: synchronized → synchronize (the original payload is untouched)');
  ok(normalizeForgejoEvent('pull_request', { action: 'opened' }).payload.action === 'opened', 'normalizeEvent: other actions unchanged');

  const cfg = { org: 'acme', review: { enabled: true, botLogin: BOT_LOGIN }, repos: {} };
  const gate = reviewGateDecision({ event: 'pull_request', payload: n.payload, cfg });
  ok(gate.ok && gate.n.headSha === payload.pull_request.head.sha && gate.n.prRefs[0].number === 1, 'gate: a normalized synchronized triggers a review on the head SHA');
  ok(!reviewGateDecision({ event: 'pull_request', payload, cfg }).ok, 'gate: a raw synchronized without normalization is not accepted (normalization is required)');

  const botPush = JSON.parse(fixtureJson('webhook-push-bot-merge.json').body);
  ok(botPush.sender.login === BOT_LOGIN && !botPush.sender.type && isBotUser(botPush.sender.type, botPush.sender.login, BOT_LOGIN),
    'isBot: Forgejo has no type=Bot — the bot is recognised by BOT_LOGIN (a card merge by the bot does not wake the card again)');
  ok(!isBotUser(undefined, BOT_LOGIN, null), 'isBot: without BOT_LOGIN the Forgejo bot login cannot be recognised — hence BOT_LOGIN is required');
  const botSync = { ...n.payload, sender: { login: BOT_LOGIN } };
  ok(reviewGateDecision({ event: 'pull_request', payload: botSync, cfg }).reason === 'bot sender (loop-guard)', 'gate: an event from the bot (by BOT_LOGIN) — loop-guard');

  const cmt = JSON.parse(fixtureJson('webhook-issue_comment.json').body);
  const cmd = commandGateDecision({ payload: cmt, cfg: { ...cfg, review: { ...cfg.review, command: '/bot-review' } } });
  ok(cmd.ok && cmd.prNumber === 1 && cmd.extraContext === 'take another look', 'command: Forgejo issue_comment (no author_association) → re-review with context');
  ok(!commandGateDecision({ payload: { ...cmt, comment: { ...cmt.comment, user: { login: BOT_LOGIN } } }, cfg: { ...cfg, review: { ...cfg.review, command: '/bot-review' } } }).ok,
    'command: a comment by the bot (by BOT_LOGIN) is ignored');
}

// --- 1b. A direct Forgejo webhook through ingest (kubernetes runtime) --------------------------------------------
{
  const hook = fixtureJson('webhook-pull_request-synchronized.json');
  const { forge } = fakeForgejo([]);
  const jobs = [];
  const inbox = createInbox({ run: async (job) => { jobs.push(job); return false; } });
  const handler = createRequestHandler({ inbox, verifySignature: forge.verifySignature, handleQueueEvent: async () => false, flush: async () => {}, log: () => {}, ...forge.webhook });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const bad = await fetch(base, { method: 'POST', body: hook.body, headers: { ...hook.headers, 'x-forgejo-signature': '00' } });
    ok(bad.status === 401, 'ingest: a wrong X-Forgejo-Signature → 401');
    const good = await fetch(base, { method: 'POST', body: hook.body, headers: hook.headers });
    ok(good.status === 202, 'ingest: a valid signature → 202, the job is queued');
    await new Promise((r) => setTimeout(r, 20));
    const req = JSON.parse(jobs[0]?.body || '{}');
    ok(jobs[0]?.event === 'pull_request' && jobs[0]?.delivery === hook.headers['x-forgejo-delivery'], 'ingest: event and delivery come from the Forgejo headers');
    ok(req.headers['x-forgejo-signature'] === hook.headers['x-forgejo-signature'] && forge.verifySignature(req.headers['x-forgejo-signature'], Buffer.from(req.body, 'base64')),
      'ingest: the job carries X-Forgejo-Signature and the body byte for byte — handleMessage checks the same signature');
  } finally {
    server.close();
  }
}

// --- 2. Splitting .diff per file -------------------------------------------------------------------------------
{
  const files = parseUnifiedDiff(fixture('pull.diff'));
  const by = Object.fromEntries(files.map((f) => [f.filename, f]));
  ok(files.map((f) => f.filename).join(',') === 'README2.md,docs/b.md,logo.png,src/a.js,src/c.js', 'diff: all files in diff order');
  ok(by['README2.md'].status === 'renamed' && by['README2.md'].previous_filename === 'README.md' && !by['README2.md'].patch, 'diff: a pure rename — renamed, no patch');
  ok(by['docs/b.md'].status === 'removed' && by['docs/b.md'].deletions === 1 && by['docs/b.md'].patch === '@@ -1 +0,0 @@\n-readme', 'diff: a deletion — removed (as on GitHub), patch from @@');
  ok(by['logo.png'].status === 'added' && !by['logo.png'].patch, 'diff: a binary file — no patch');
  ok(by['src/a.js'].status === 'modified' && by['src/a.js'].additions === 2 && by['src/a.js'].deletions === 1 && by['src/a.js'].patch.startsWith('@@ -1,4 +1,5 @@'),
    'diff: a change — modified, +2/-1, patch from the first @@');
  ok(by['src/c.js'].patch.endsWith('+export function fooHelper() {}'), 'diff: the trailing newline is not part of the patch');
  ok(unquoteGitPath('"a/\\320\\277\\320\\273\\320\\260\\320\\275.md"') === 'a/план.md' && unquoteGitPath('a/x.md') === 'a/x.md', 'diff: a quoted (non-ASCII) path is decoded');
  const ru = parseUnifiedDiff('diff --git "a/docs/\\320\\277.md" "b/docs/\\320\\277.md"\nindex 1..2 100644\n--- "a/docs/\\320\\277.md"\n+++ "b/docs/\\320\\277.md"\n@@ -1 +1 @@\n-x\n+y\n');
  ok(ru[0]?.filename === 'docs/п.md' && ru[0].additions === 1, 'diff: a non-ASCII path from +++');
  ok(parseUnifiedDiff('').length === 0, 'diff: an empty diff → []');
}

// --- 3. Review: inline on the right line, events, 422 → without inline --------------------------------------------
{
  const posted = [];
  let reject = true;
  const { forge } = fakeForgejo([
    ['POST', /^\/repos\/acme\/demo\/pulls\/1\/reviews$/, (_m, body) => {
      posted.push(body);
      if (body.comments && reject) return reply(422, { message: 'line not in diff' });
      return reply(200, { id: 7 });
    }],
  ]);
  const comments = [
    { path: 'src/a.js', line: 5, side: 'RIGHT', start_line: 3, start_side: 'RIGHT', body: 'range' },
    { path: 'src/a.js', line: 3, side: 'LEFT', body: 'removed line' },
  ];
  reject = false;
  await forge.createReview('t', 'acme/demo', 1, { event: 'REQUEST_CHANGES', body: 'B', comments, commitId: 'h' });
  const p = posted[0];
  ok(p.event === 'REQUEST_CHANGES' && p.commit_id === 'h' && p.body === 'B', 'review: event REQUEST_CHANGES + commit_id');
  ok(JSON.stringify(p.comments[0]) === JSON.stringify({ path: 'src/a.js', body: 'range', new_position: 5, old_position: 0 }), 'review: a range → its last line, new_position');
  ok(p.comments[1].old_position === 3 && p.comments[1].new_position === 0, 'review: LEFT → old_position');
  await forge.createReview('t', 'acme/demo', 1, { event: 'APPROVE', body: 'ok', commitId: 'h' });
  ok(posted[1].event === 'APPROVED' && !('comments' in posted[1]), 'review: APPROVE → APPROVED, without inline');
  reject = true;
  posted.length = 0;
  await forge.createReview('t', 'acme/demo', 1, { event: 'COMMENT', body: 'c', comments, commitId: 'h' });
  ok(posted.length === 2 && posted[1].event === 'COMMENT' && !posted[1].comments, 'review: 422 on the anchor → the same review without inline');
  ok(JSON.stringify(toForgejoComment({ path: 'x', line: 2 })) === JSON.stringify({ path: 'x', body: '', new_position: 2, old_position: 0 }), 'toForgejoComment: no side — the new side');
}

// --- 4. Reviews and the thread: reviews + reviews/{id}/comments ---------------------------------------------------------
{
  const reviews = fixtureJson('reviews.json');
  const rc = fixtureJson('review-comments.json');
  const { forge, calls } = fakeForgejo([
    ['GET', /^\/repos\/acme\/demo\/pulls\/1\/reviews\?limit=50&page=1$/, reply(200, reviews)],
    ['GET', /^\/repos\/acme\/demo\/pulls\/1\/reviews\/(\d+)\/comments$/, (m) => reply(200, m[1] === '1' ? rc : [])],
  ]);
  const list = await forge.listReviews('t', 'acme/demo', 1);
  ok(list.length === 3 && list.map((r) => r.state).join() === 'CHANGES_REQUESTED,APPROVED,COMMENTED', 'listReviews: the review request is dropped, states in GitHub form');
  ok(alreadyReviewed(list, reviews[0].commit_id, BOT_LOGIN), 'listReviews: dedup by commit_id finds the bot review by login');
  const inline = await forge.listReviewComments('t', 'acme/demo', 1);
  ok(calls.filter((c) => /reviews\/\d+\/comments/.test(c.path)).length === reviews.filter((r) => r.comments_count > 0).length, 'thread: comments are read only for reviews with comments_count > 0');
  ok(inline.length === 2 && inline[0].line === 3 && inline[0].side === 'LEFT' && inline[1].line === 5 && inline[1].side === 'RIGHT', 'thread: line = position (new) or original_position (old)');
  ok(calls.every((c) => c.auth === 'token fj-token'), 'auth: Authorization: token <FORGE_TOKEN>');
}

// --- 5. Writes: branch, file create/update, PR by branch, merge, statuses ----------------------------------------
{
  const { forge, calls } = fakeForgejo([
    ['GET', /^\/repos\/acme\/demo\/branches\/doc-bot%2Fcard$/, reply(404, {})],
    ['POST', /^\/repos\/acme\/demo\/branches$/, reply(201, {})],
    ['GET', /^\/repos\/acme\/demo\/contents\/README\.md\?ref=doc-bot%2Fcard$/, reply(200, { sha: 'blob1', content: '' })],
    ['GET', /^\/repos\/acme\/demo\/contents\/CLAUDE\.md\?ref=doc-bot%2Fcard$/, reply(404, {})],
    ['PUT', /^\/repos\/acme\/demo\/contents\/README\.md$/, reply(200, {})],
    ['POST', /^\/repos\/acme\/demo\/contents\/CLAUDE\.md$/, reply(201, {})],
    ['GET', /^\/repos\/acme\/demo\/pulls\/main\/doc-bot%2Fcard$/, reply(200, { number: 3, state: 'open', html_url: `${FJ}/acme/demo/pulls/3` })],
    ['PATCH', /^\/repos\/acme\/demo\/pulls\/3$/, reply(201, {})],
    ['POST', /^\/repos\/acme\/demo\/pulls\/3\/merge$/, reply(200, {})],
    ['DELETE', /^\/repos\/acme\/demo\/branches\/doc-bot%2Fcard$/, reply(204, {})],
    ['POST', /^\/repos\/acme\/demo\/statuses\/abc$/, reply(201, {})],
  ]);
  await forge.ensureBranch('t', 'acme/demo', 'doc-bot/card', 'main');
  ok(JSON.stringify(calls.at(-1).body) === JSON.stringify({ new_branch_name: 'doc-bot/card', old_ref_name: 'main' }), 'ensureBranch: no branch → POST /branches from the base');
  await forge.putFile('t', 'acme/demo', 'doc-bot/card', 'README.md', 'new', 'm [skip ci]');
  const put = calls.at(-1);
  ok(put.method === 'PUT' && put.body.sha === 'blob1' && Buffer.from(put.body.content, 'base64').toString() === 'new' && put.body.branch === 'doc-bot/card', 'putFile: file exists → PUT with its sha');
  await forge.putFile('t', 'acme/demo', 'doc-bot/card', 'CLAUDE.md', 'x', 'm');
  ok(calls.at(-1).method === 'POST' && !('sha' in calls.at(-1).body), 'putFile: no file → POST (create)');
  const pr = await forge.ensurePR('t', 'acme/demo', 'doc-bot/card', 'main', 'title', 'body');
  ok(pr.number === 3 && calls.at(-1).method === 'PATCH' && calls.at(-1).body.body === 'body', 'ensurePR: an open PR for the base/head pair → update the body');
  ok(await forge.mergeCardPR('t', 'acme/demo', 3, 'doc-bot/card'), 'mergeCardPR: merged');
  const merge = calls.find((c) => c.path.endsWith('/pulls/3/merge'));
  ok(merge.body.Do === 'merge' && calls.at(-1).method === 'DELETE', 'mergeCardPR: POST …/merge {Do:"merge"}, then the branch is deleted');
  await forge.createCheckRun('t', 'acme/demo', { name: 'docs-review', headSha: 'abc', conclusion: 'failure', title: 'review: request_changes' });
  ok(JSON.stringify(calls.at(-1).body) === JSON.stringify({ state: 'failure', context: 'docs-review', description: 'review: request_changes' }), 'check-run → commit status (context = checkName)');
  await forge.createCheckRun('t', 'acme/demo', { name: 'docs-review', headSha: 'abc', conclusion: 'neutral', title: 'comment' });
  ok(calls.at(-1).body.state === 'success', 'check-run neutral → success (on GitHub neutral does not block)');
  await forge.commitComment('t', 'acme/demo', 'abc', 'x'.repeat(400));
  ok(calls.at(-1).body.state === 'warning' && calls.at(-1).body.context === 'docs-bot/card' && calls.at(-1).body.description.length === 250, 'commitComment → a warning status (no commit comments), description truncated');

  const { forge: f2, calls: c2 } = fakeForgejo([
    ['GET', /^\/repos\/acme\/demo\/pulls\/main\/doc-bot%2Fcard$/, reply(200, { number: 2, state: 'closed' })],
    ['POST', /^\/repos\/acme\/demo\/pulls$/, reply(201, { number: 4, html_url: `${FJ}/acme/demo/pulls/4` })],
    ['POST', /^\/repos\/acme\/demo\/pulls\/4\/merge$/, reply(405, { message: 'not allowed' })],
  ]);
  ok((await f2.ensurePR('t', 'acme/demo', 'doc-bot/card', 'main', 'T', 'B')).number === 4 && c2.at(-1).body.head === 'doc-bot/card', 'ensurePR: the previous PR is closed → a new one is created');
  ok((await f2.mergeCardPR('t', 'acme/demo', 4, 'doc-bot/card')) === false && !c2.some((c) => c.method === 'DELETE'), 'mergeCardPR: merge forbidden → the PR stays, the branch is untouched');
}

// --- 6. Repo settings: bot/settings.json, org walk without mirrors, in-memory review lock --------------------------
{
  const cfg = { org: 'acme', stateRepo: 'acme/docs', vars: { prefix: 'BOT_' } };
  const file = JSON.stringify({ vars: { BOT_REVIEW: 'true', BOT_PRODUCT: 'alpha' }, repos: { web: { BOT_BRANCH: 'dev', BOT_REVIEW_MODE: 'plan' } } });
  const { forge, calls } = fakeForgejo([
    ['GET', /^\/repos\/acme\/docs\/contents\/bot\/settings\.json$/, reply(200, { content: Buffer.from(file).toString('base64') })],
    ['GET', /^\/orgs\/acme\/repos\?limit=50&page=1$/, reply(200, [
      { name: 'web' }, { name: 'mirror-x', mirror: true }, { name: 'old', archived: true }, { name: 'api' },
    ])],
  ]);
  const s = await forge.loadRepoMeta('t', cfg, 'web');
  ok(s.meta.branch === 'dev' && s.meta.review.mode === 'plan' && s.meta.review.enabled === true && s.meta.review.product === 'alpha', 'settings: repos.<repo> over the organization vars');
  ok(s.sources.branch === 'repo' && s.sources['review.enabled'] === 'org' && !calls[0].path.includes('ref='), 'settings: layer sources; the file is read from the state repo default branch');
  ok((await forge.listOrgRepos('t', cfg)).join() === 'api,web', 'listOrgRepos: no archived, no mirrors, alphabetical');
  ok(!forge.inScope({ mirror: true }) && forge.inScope({ mirror: false }), 'inScope: mirror events are ignored');
  ok(JSON.stringify(resolveSettingsFile(null, cfg, 'x').meta) === '{}', 'settings: no file → config defaults');
  const broken = resolveSettingsFile('{oops', cfg, 'x');
  ok(JSON.stringify(broken.meta) === '{}' && /not valid JSON/.test(broken.warnings[0]), 'settings: broken JSON → defaults + a warning');

  let now = 0;
  const claims = createMemoryClaims({ staleMs: 100, now: () => now });
  ok(claims.claim('k') && !claims.claim('k'), 'review lock: a second claimant for the same SHA is refused');
  claims.release('k');
  ok(claims.claim('k'), 'review lock: free again after release');
  now = 500;
  ok(claims.claim('k'), 'review lock: stuck longer than staleMs — taken over');
  ok(await forge.claimReview('t', cfg, 'acme/web#1@h') && !(await forge.claimReview('t', cfg, 'acme/web#1@h')), 'claimReview Forgejo: in memory, no state branch');
  await forge.releaseReview('t', cfg, 'acme/web#1@h');
  ok(calls.every((c) => !c.path.includes('.review-claims')), 'claimReview Forgejo: no API calls');
  ok(await forge.listMergedPulls().then(() => false, (e) => /not supported/.test(e.message)), 'listMergedPulls: the digest is not supported for Forgejo — a clear error');
}

// --- 7. The review core with both providers: same scenarios — same outcome ------------------------------------------
// The world of one PR; each forge's adapter turns it into its API's answers and records writes in a common format.
const DIFF = 'diff --git a/src/x.js b/src/x.js\nindex 1..2 100644\n--- a/src/x.js\n+++ b/src/x.js\n@@ -1,3 +1,4 @@\n ctx\n-old line\n+new line\n+second line\n ctx2\n';
const CONTRACT = Buffer.from('rules\n## Output\n{"verdict": "approve"}').toString('base64');

function world(kind, { reviews = [], comments = [], headRef = 'feat/x' } = {}) {
  const posted = [];
  const pr = { number: 5, state: 'open', draft: false, title: 't', body: '', user: { login: 'dev' }, head: { sha: 'h1', ref: headRef }, base: { ref: 'main' } };
  // Shared routes: path (without /api/v1 and the host) → answer. Paths are shared where both APIs agree.
  const common = (path, m, body) => {
    if (path.startsWith('/repos/acme/dev-kit/contents/')) return reply(200, { sha: 'c1', content: CONTRACT });
    if (path === '/repos/acme/dev-kit') return reply(200, { default_branch: 'main' });
    if (path.startsWith('/repos/acme/on-repo/issues/5/comments') && m === 'POST') { posted.push({ kind: 'comment', body: body.body }); return reply(201, { id: 10 }); }
    if (path.startsWith('/repos/acme/on-repo/issues/5/comments')) return reply(200, comments);
    if (path === '/repos/acme/on-repo/issues/comments/1/reactions') { posted.push({ kind: 'reaction', content: body.content }); return reply(201, {}); }
    if (path === '/repos/acme/on-repo/pulls/5') return reply(200, pr);
    if (path.startsWith('/repos/acme/on-repo/pulls/5/requested_reviewers')) return reply(201, {});
    return null;
  };
  const gh = (path, m, body) => {
    if (path.endsWith('/installation')) return reply(200, { id: 1 });
    if (path.includes('/access_tokens')) return reply(201, { token: 'tok' });
    if (path.startsWith('/repos/acme/docs/contents/') && m === 'PUT') return reply(201, {});
    if (path.startsWith('/repos/acme/on-repo/pulls/5/reviews') && m === 'POST') {
      posted.push({ kind: 'review', event: body.event, body: body.body, commit: body.commit_id, comments: (body.comments || []).map((c) => ({ path: c.path, line: c.line, side: c.side })) });
      return reply(200, { id: 9 });
    }
    if (path.startsWith('/repos/acme/on-repo/pulls/5/reviews')) return reply(200, reviews.map((r) => ({ ...r, user: { type: 'Bot', login: 'docs-bot[bot]' } })));
    if (path.startsWith('/repos/acme/on-repo/pulls/5/comments')) return reply(200, []);
    if (path.startsWith('/repos/acme/on-repo/pulls/5/files')) return reply(200, parseUnifiedDiff(DIFF));
    return null;
  };
  const fj = (path, m, body) => {
    if (path === '/repos/acme/on-repo/pulls/5.diff') return reply(200, null, DIFF);
    if (path.startsWith('/repos/acme/on-repo/pulls/5/reviews') && m === 'POST') {
      posted.push({ kind: 'review', event: { APPROVED: 'APPROVE' }[body.event] || body.event, body: body.body, commit: body.commit_id,
        comments: (body.comments || []).map((c) => ({ path: c.path, line: c.new_position || c.old_position, side: c.new_position ? 'RIGHT' : 'LEFT' })) });
      return reply(200, { id: 9 });
    }
    if (path.startsWith('/repos/acme/on-repo/pulls/5/reviews')) {
      return reply(200, reviews.map((r) => ({ ...r, state: { CHANGES_REQUESTED: 'REQUEST_CHANGES', COMMENTED: 'COMMENT' }[r.state] || r.state, user: { login: BOT_LOGIN } })));
    }
    return null;
  };
  const route = kind === 'github' ? gh : fj;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    const path = u.pathname.replace(/^\/api\/v1/, '');
    const m = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    return common(path, m, body) || route(path, m, body) || reply(404, { message: `unexpected ${m} ${path}` });
  };
  return { posted, fetchImpl };
}

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const appKey = privateKey.export({ type: 'pkcs1', format: 'pem' });
const baseCfg = (kind) => ({
  org: 'acme', stateRepo: 'acme/docs', stateBranch: 'doc-bot/state', maxDiffChars: 60000, clone: { enabled: false },
  review: {
    enabled: true, command: '/docs-review', minConfidence: 80, maxComments: 30, verify: false, ownersFile: '.github/CODEOWNERS', admins: [],
    botLogin: kind === 'forgejo' ? BOT_LOGIN : null, contractSource: { repo: 'acme/dev-kit', path: 'c.md', ref: null },
  },
  repos: { 'on-repo': { review: { enabled: true } } },
});

async function runBoth(scenario, opts = {}) {
  const out = {};
  for (const kind of ['github', 'forgejo']) {
    const w = world(kind, opts);
    const realFetch = globalThis.fetch;
    globalThis.fetch = w.fetchImpl;
    const forge = kind === 'github'
      ? createGithubForge({ appId: 1, appKey })
      : createForgejoForge({ url: FJ, token: 'fj', webhookSecret: 's', botLogin: BOT_LOGIN, fetchImpl: w.fetchImpl });
    const prompts = [];
    const llm = async (sys, user) => { prompts.push(user); if (opts.llm instanceof Error) throw opts.llm; return opts.llm ?? '{}'; };
    try {
      const res = await scenario({ forge, cfg: baseCfg(kind), llm });
      out[kind] = { res, posted: w.posted, prompts };
    } catch (e) {
      out[kind] = { threw: e, posted: w.posted, prompts };
    } finally {
      globalThis.fetch = realFetch;
    }
  }
  return out;
}
const same = (r, pick) => JSON.stringify(pick(r.github)) === JSON.stringify(pick(r.forgejo));
const prEvent = (o = {}) => ({
  action: 'synchronize', repository: { name: 'on-repo', owner: { login: 'acme' } }, sender: o.sender ?? { login: 'dev' },
  pull_request: { number: 5, head: { sha: 'h1', ref: o.headRef ?? 'feat/x' }, base: { ref: 'main' } },
});
const gate = (payload) => ({ forge, cfg, llm }) => handleReviewGate({ event: 'pull_request', payload, llm, verifyLlm: llm, cfg, forge });

{
  const RC = JSON.stringify({
    verdict: 'request_changes', summary: 'There is a hole.\n\nVerdict: changes required — see comments.',
    comments: [
      { path: 'src/x.js', line: 3, start_line: 2, side: 'RIGHT', severity: 'major', confidence: 90, body: 'new line' },
      { path: 'src/x.js', line: 2, side: 'LEFT', severity: 'major', confidence: 90, body: 'removed' },
    ],
  });
  const a = await runBoth(gate(prEvent()), { llm: RC });
  const rv = (k) => a[k].posted.find((p) => p.kind === 'review');
  ok(!a.github.threw && !a.forgejo.threw, `both: code review without exceptions${a.forgejo.threw ? ` (${a.forgejo.threw.message})` : ''}`);
  ok(same(a, (x) => x.prompts), 'both: the LLM got the same material byte for byte (diff, files, rules)');
  ok(same(a, (x) => x.posted), 'both: the same review went to the forge (event, body, inline)');
  ok(rv('forgejo')?.event === 'REQUEST_CHANGES' && rv('forgejo').commit === 'h1' && rv('forgejo').body.endsWith('Verdict: changes required — see comments.'), 'Forgejo: REQUEST_CHANGES on head, the verdict line byte for byte');
  ok(JSON.stringify(rv('forgejo').comments) === JSON.stringify([{ path: 'src/x.js', line: 3, side: 'RIGHT' }, { path: 'src/x.js', line: 2, side: 'LEFT' }]),
    'Forgejo: inline on the right line — range 2–3 → line 3 (new_position), removed → old_position 2');

  const b = await runBoth(gate(prEvent()), { llm: JSON.stringify({ verdict: 'approve', summary: 'OK.\n\nVerdict: no changes required.', comments: [] }) });
  ok(same(b, (x) => x.posted) && b.forgejo.posted[0]?.event === 'APPROVE' && b.forgejo.posted[0].body.endsWith('Verdict: no changes required.'), 'both: approve → APPROVED on Forgejo, the same review');

  const c = await runBoth(gate(prEvent()), { llm: '{}', reviews: [{ commit_id: 'h1', state: 'COMMENTED', body: 'x' }] });
  ok(same(c, (x) => x.res.results[0].skipped) && c.forgejo.res.results[0].skipped === 'already reviewed at head' && !c.forgejo.prompts.length, 'both: a bot review on head exists → skipped without the LLM (dedup by commit_id and bot login)');

  const d = await runBoth(gate(prEvent({ headRef: 'sync/upstream-2026-12-01' })), { headRef: 'sync/upstream-2026-12-01' });
  ok(same(d, (x) => x.posted) && d.forgejo.posted[0]?.event === 'APPROVE' && !d.forgejo.prompts.length && d.forgejo.res.results[0].mode === 'sync', 'both: a fork sync is approved without the LLM');

  const e = await runBoth(gate(prEvent()), { llm: new LlmError('LLM -> 402 x', { status: 402, terminal: true, reason: '402 Insufficient Balance' }) });
  const note = (k) => e[k].posted.find((p) => p.kind === 'comment');
  ok(same(e, (x) => x.posted) && note('forgejo')?.body.startsWith(LLM_UNAVAILABLE_MARKER) && e.forgejo.res.results[0].outcome === 'llm_unavailable', 'both: LLM unavailable → one comment with the llm-unavailable marker');

  const f = await runBoth(gate(prEvent({ sender: { login: BOT_LOGIN } })));
  ok(f.forgejo.res.ignored === 'bot sender (loop-guard)' && !f.forgejo.posted.length, 'Forgejo: an event from the bot by BOT_LOGIN → ignored');

  const cmd = { action: 'created', issue: { number: 5, pull_request: {} }, repository: { name: 'on-repo', owner: { login: 'acme' } }, comment: { id: 1, user: { login: 'dev' }, body: '/docs-review check again' } };
  const g = await runBoth(({ forge, cfg, llm }) => handleReviewCommand({ payload: cmd, llm, verifyLlm: llm, cfg, forge }), { llm: JSON.stringify({ verdict: 'comment', summary: 'A question.\n\nVerdict: human decision required.', comments: [] }), reviews: [{ commit_id: 'h1', state: 'COMMENTED', body: 'earlier' }] });
  ok(same(g, (x) => x.posted) && g.forgejo.posted[0]?.kind === 'reaction' && g.forgejo.posted.some((p) => p.kind === 'review'), 'both: review command → 👀 and a re-review bypassing the dedup');
  ok(same(g, (x) => x.prompts) && g.forgejo.prompts[0].includes('check again') && g.forgejo.prompts[0].includes('earlier'), 'both: the prior review thread and the command text are in the LLM material');
}

// --- 8. Provider choice and instance values from env ---------------------------------------------------------
{
  ok(forgeKind({}) === 'github' && createForge({}).kind === 'github', 'createForge: github by default');
  let err = null;
  try { createForge({ FORGE: 'forgejo', FORGE_URL: FJ, FORGE_TOKEN: 't', FORGE_WEBHOOK_SECRET: 's' }); } catch (x) { err = x; }
  ok(/BOT_LOGIN/.test(err?.message || ''), 'createForge: FORGE=forgejo without BOT_LOGIN — an error at startup');
  ok(createForge({ FORGE: 'Forgejo', FORGE_URL: `${FJ}/`, FORGE_TOKEN: 't', FORGE_WEBHOOK_SECRET: 's', BOT_LOGIN: BOT_LOGIN }).kind === 'forgejo', 'createForge: FORGE=forgejo with all variables');
  ok((await createForge({ GH_TOKEN: 'x' }).tokenFor('a/b')) === 'x', 'createForge: GH_TOKEN — a static GitHub token (Actions scripts)');
  ok((() => { try { forgeKind({ FORGE: 'gitlab' }); return false; } catch { return true; } })(), 'forgeKind: an unknown forge — an error');

  const f = createForgejoForge({ url: 'http://forgejo.ns.svc', token: 't', botLogin: BOT_LOGIN, publicUrl: FJ });
  ok(f.webUrl('pull', 'acme/web', 7) === `${FJ}/acme/web/pulls/7` && f.webUrl('blob', 'acme/docs', 'doc-bot/state', 'bot/a.md') === `${FJ}/acme/docs/src/branch/doc-bot/state/bot/a.md`, 'webUrl Forgejo: /pulls/N and /src/branch/… on the public address');
  const g = createGithubForge();
  ok(g.webUrl('pull', 'acme/web', 7) === 'https://github.com/acme/web/pull/7' && g.webUrl('blob', 'acme/docs', 'b', 'x.md') === 'https://github.com/acme/docs/blob/b/x.md', 'webUrl GitHub: the same links as before');
  ok(f.cloneUrl('acme/web') === 'http://forgejo.ns.svc/acme/web.git' && f.cloneAuth('t')[1] === `http.http://forgejo.ns.svc/.extraheader=AUTHORIZATION: basic ${Buffer.from(`${BOT_LOGIN}:t`).toString('base64')}`,
    'clone Forgejo: the internal URL and the bot user basic auth for that host only');

  const base = { org: 'gh-org', stateRepo: 'gh-org/docs', review: { botLogin: null, contractSource: { repo: 'gh-org/kit', path: 'c.md' } }, planReview: {} };
  const gh = applyInstanceEnv(base, { BOT_ORG: 'x', BOT_STATE_REPO: 'x/y' });
  ok(gh.org === 'gh-org' && gh.stateRepo === 'gh-org/docs' && gh.review.botLogin === null, 'instance env: on GitHub BOT_ORG/BOT_STATE_REPO do not override the config (as before)');
  const fj = applyInstanceEnv(base, { FORGE: 'forgejo', BOT_ORG: 'fj-org', BOT_STATE_REPO: 'fj-org/docs', BOT_LOGIN, BOT_CONTRACT_REPO: 'fj-org/dev', BOT_COMPONENTS_REPO: 'fj-org/dev', BOT_SWEEP: 'true' });
  ok(fj.org === 'fj-org' && fj.stateRepo === 'fj-org/docs' && fj.review.botLogin === BOT_LOGIN, 'instance env: on Forgejo org/stateRepo/botLogin come from the instance env');
  ok(fj.review.contractSource.repo === 'fj-org/dev' && fj.review.contractSource.path === 'c.md' && fj.planReview.componentsRepo === 'fj-org/dev', 'instance env: the contract repo is configurable (BOT_CONTRACT_REPO), the path comes from the config');
  ok(fj.sweep.enabled === true && applyInstanceEnv(base, {}).sweep === undefined, 'instance env: BOT_SWEEP enables the sweep, without it — as in the config');
}

// --- 9. A card through Forgejo: compare = API commits + git diff of two SHAs (local repo, file://) ------------
{
  const root = mkdtempSync(join(tmpdir(), 'fj-card-'));
  const repoDir = join(root, 'acme', 'web.git');
  mkdirSync(repoDir, { recursive: true });
  const git = (...a) => spawnSync('git', ['-C', repoDir, ...a], { encoding: 'utf8' }).stdout.trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.test');
  git('config', 'user.name', 't');
  git('config', 'uploadpack.allowAnySHA1InWant', 'true');
  writeFileSync(join(repoDir, 'app.js'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'one');
  const before = git('rev-parse', 'HEAD');
  writeFileSync(join(repoDir, 'app.js'), 'export const a = 2;\nexport function newThing() {}\n');
  git('add', '.');
  git('commit', '-qm', 'two');
  const after = git('rev-parse', 'HEAD');

  const writes = [];
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(String(url)).pathname.replace(/^.*\/api\/v1/, '');
    const m = init.method || 'GET';
    if (path === `/repos/acme/web/compare/${before}...${after}`) return reply(200, { total_commits: 1, commits: [{ sha: after, commit: { message: 'two\n' } }] });
    if (path === '/repos/acme/web') return reply(200, { default_branch: 'main', size: 1 });
    if (path === '/repos/acme/web/branches/doc-bot%2Fcard') return reply(200, { name: 'doc-bot/card' });
    if (path.startsWith('/repos/acme/web/contents/') && m === 'GET') return reply(404, {});
    if (path.startsWith('/repos/acme/web/contents/')) { writes.push({ m, path, body: JSON.parse(init.body) }); return reply(201, {}); }
    return reply(404, { message: `unexpected ${m} ${path}` });
  };
  const forge = createForgejoForge({ url: `file://${root}`, token: 't', botLogin: BOT_LOGIN, fetchImpl });
  let material = '';
  const llm = async (_s, user) => { material = user; return JSON.stringify({ readme_card: '# web\n\ncard', flags: [] }); };
  const cfg = {
    org: 'acme', repos: {}, maxDiffChars: 60000, prBranch: 'doc-bot/card', readmeFile: 'README.md', claudeFile: 'CLAUDE.md',
    cardMarkers: { start: '<!-- c:start -->', end: '<!-- c:end -->' }, claudeMarkers: { start: '<!-- x:start -->', end: '<!-- x:end -->' },
    clone: { enabled: false }, skip: { maxChangedFiles: 60, maxDiffLines: 3000 },
  };
  const res = await syncRepoRange({ forge, token: 't', llm, cfg, repoName: 'web', base: before, head: after });
  ok(res.wrote && writes.length === 2 && writes.every((w) => w.m === 'POST' && w.body.branch === 'doc-bot/card'), 'card Forgejo: README and CLAUDE.md created (POST) in doc-bot/card');
  ok(material.includes('### app.js (modified, +2/-1)') && material.includes('+export function newThing() {}') && material.includes(`- ${after.slice(0, 7)} two`),
    'card Forgejo: the push diff — git over two SHAs, commits — from the compare API');
}

console.log(`\n${failures ? `FAIL (${failures} failed)` : 'PASS — forge providers'}`);
process.exit(failures ? 1 : 0);
