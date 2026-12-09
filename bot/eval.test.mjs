// Review eval harness (eval.mjs): read-only forge, scoring, overrides.
//
//   node bot/eval.test.mjs
import './test-env.mjs';
import { readOnlyForge, postedText, postedVerdict, scoreCase, applyOverrides, summarize } from './eval.mjs';

let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? '✓' : '✗'} ${msg}`); if (!cond) failures++; };

const real = [];
const base = {
  kind: 'github',
  getPull: async () => ({ number: 1, state: 'closed', merged: true, draft: true, head: { sha: 'h' } }),
  fileContent: async () => 'text',
  listReviews: async () => [{ body: 'old verdict' }],
  listIssueComments: async () => [{ body: 'old' }],
  createReview: async () => { real.push('createReview'); },
  createIssueComment: async () => { real.push('createIssueComment'); },
  putFile: async () => { real.push('putFile'); },
  claimReview: async () => { real.push('claim'); return false; },
  someNewWriter: async () => { real.push('someNewWriter'); },
};
const writes = [];
const f = readOnlyForge(base, writes);
const pr = await f.getPull('t', 'o/r', 1);
ok(pr.state === 'open' && pr.draft === false && pr.head.sha === 'h', 'getPull: a merged PR is seen as open, not draft');
ok(await f.fileContent() === 'text', 'reads pass through');
ok((await f.listReviews()).length === 0 && (await f.listIssueComments()).length === 0, 'earlier reviews and comments are hidden');
await f.createReview('t', 'o/r', 1, { event: 'REQUEST_CHANGES', body: 'Bug in REQ-39', comments: [{ path: 'a.yaml', line: 40, body: 'CO2 0.35 vs 0.45' }] });
await f.createIssueComment('t', 'o/r', 1, 'note');
await f.putFile();
ok(await f.claimReview() === true, 'claimReview: granted, not made');
await f.someNewWriter();
ok(real.length === 0 && writes.map((w) => w.method).join(',') === 'createReview,createIssueComment,putFile,claimReview,someNewWriter',
  'nothing off the READ list reaches the forge — an unknown method too');
ok(f.kind === 'github', 'non-function props pass through');

const text = postedText(writes);
ok(text.includes('Bug in REQ-39') && text.includes('a.yaml:40 CO2 0.35 vs 0.45') && text.includes('note'), 'postedText: body, inline comments, issue comments');
ok(postedVerdict(writes, {}) === 'request_changes', 'postedVerdict: from the posted review');
ok(postedVerdict([], { skipped: 'draft PR' }) === 'draft PR', 'postedVerdict: no review → why');

ok(scoreCase({ expect: 'request_changes', mention: ['req-39', '0.45'] }, { verdict: 'request_changes', text }).pass, 'scoreCase: verdict + mentions (case-insensitive)');
const miss = scoreCase({ expect: 'request_changes', mention: ['REQ-12'], forbid: ['0.35'] }, { verdict: 'approve', text });
ok(!miss.pass && miss.reasons.length === 3, 'scoreCase: wrong verdict, missing mention, forbidden text');

const cfg = { review: { tools: { enabled: true } } };
const o = applyOverrides(cfg, ['review.tools.enabled=false', 'review.parts.max=1', 'review.model=x']);
ok(o.review.tools.enabled === false && o.review.parts.max === 1 && o.review.model === 'x' && cfg.review.tools.enabled === true, 'applyOverrides: JSON values, new paths, input untouched');
let threw = false;
try { applyOverrides(cfg, ['nokey']); } catch { threw = true; }
ok(threw, 'applyOverrides: malformed --set throws');

const s = summarize([
  { expect: 'request_changes', verdict: 'request_changes', pass: true, ms: 1000 },
  { expect: 'request_changes', verdict: 'approve', pass: false, ms: 1000 },
  { expect: 'approve', verdict: 'request_changes', pass: false, ms: 500 },
  { expect: 'approve', verdict: 'error', pass: false, error: true },
]);
ok(s.caught === 1 && s.defects === 2 && s.falseBlocks === 1 && s.clean === 2 && s.errors === 1 && s.passed === 1 && s.seconds === 3, 'summarize');

console.log(`\n${failures ? `FAIL (${failures} failed)` : 'PASS — review eval'}`);
process.exit(failures ? 1 : 0);
