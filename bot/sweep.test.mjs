// Offline tests of sweep.mjs — walking open PRs without a bot review on head (the forge provider is stubbed).
//
//   node bot/sweep.test.mjs

import './test-env.mjs'; // template defaults, not the fork's config.local.json
import { sweepTargets, sweepJob, runSweep } from './sweep.mjs';
import { reviewGateDecision } from './review.mjs';

let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? '✓' : '✗'} ${msg}`); if (!cond) failures++; };

const BOT = 'review-bot';
const pr = (number, o = {}) => ({
  number, state: o.state ?? 'open', draft: !!o.draft, user: o.user ?? { login: 'dev' },
  head: { sha: o.sha ?? `h${number}`, ref: o.ref ?? `feat/${number}` }, base: { ref: 'main' },
});
const botReview = (sha) => ({ commit_id: sha, state: 'COMMENTED', user: { login: BOT } });

// --- sweepTargets: which PRs to queue ---
{
  const pulls = [
    pr(1), // no review — queued
    pr(2), // bot review on an old head — queued
    pr(3), // bot review on the current head — not queued
    pr(4, { draft: true }),
    pr(5, { user: { login: BOT } }),
    pr(6, { state: 'closed' }),
    pr(7, { sha: '' }),
    pr(8), // a human review on head does not count — queued
  ];
  const reviews = { 1: [], 2: [botReview('old')], 3: [botReview('h3')], 8: [{ commit_id: 'h8', user: { login: 'alice' } }] };
  const asked = [];
  const got = await sweepTargets(pulls, async (n) => { asked.push(n); return reviews[n] || []; }, BOT);
  ok(got.map((p) => p.number).join() === '1,2,8', 'sweepTargets: no bot review on the current head — only open, non-draft, not from the bot');
  ok(asked.join() === '1,2,3,8', 'sweepTargets: reviews are read only for candidates');
  const gh = await sweepTargets([pr(9, { user: { type: 'Bot', login: 'app[bot]' } }), pr(10)], async () => [{ commit_id: 'h10', user: { type: 'Bot', login: 'app[bot]' } }], null);
  ok(gh.length === 0, 'sweepTargets: GitHub — the bot by type=Bot / [bot] without BOT_LOGIN');
}

// --- sweepJob: the synthetic event passes the same gate ---
{
  const repo = { name: 'web', full_name: 'acme/web', owner: { login: 'acme' } };
  const job = sweepJob(repo, pr(1, { sha: 'abcdef0123456789' }));
  ok(job.event === 'pull_request' && job.delivery === 'sweep:acme/web#1@abcdef0123456789' && !job.body, 'sweepJob: the delivery key includes the full head SHA');
  const g = reviewGateDecision({ event: job.event, payload: job.payload, cfg: { org: 'acme', review: { enabled: true, botLogin: BOT }, repos: {} } });
  ok(g.ok && g.n.headSha === 'abcdef0123456789' && g.n.prRefs[0].number === 1, 'sweepJob: the review gate accepts the event (synchronize, head SHA, PR number)');
  const sync = sweepJob(repo, pr(2, { ref: 'sync/upstream-2026-12-01' }));
  ok(reviewGateDecision({ event: 'pull_request', payload: sync.payload, cfg: { org: 'acme', review: { enabled: true }, repos: {} } }).syncApprove, 'sweepJob: a fork sync takes the sync-approve path');
}

// --- runSweep: walking the org with repo settings, a full queue ---
{
  const cfg = { org: 'acme', stateRepo: 'acme/docs', review: { enabled: true, botLogin: BOT } };
  const calls = [];
  const forge = {
    tokenFor: async (repo) => { calls.push(`token ${repo}`); return 't'; },
    listOrgRepos: async () => ['web', 'docs', 'off'],
    loadRepoMeta: async (_t, _c, name) => ({ meta: name === 'off' ? { review: { enabled: false } } : {} }),
    listOpenPulls: async (_t, full) => { calls.push(`pulls ${full}`); return full === 'acme/web' ? [pr(1), pr(2), pr(3)] : [pr(4)]; },
    listReviews: async (_t, _f, n) => (n === 2 ? [botReview('h2')] : []),
  };
  const queued = [];
  let room = 2;
  const res = await runSweep({ forge, cfg, enqueue: (job) => { if (!room) return false; room--; queued.push(job); return true; } });
  ok(res.repos === 3 && res.queued === 2 && res.dropped === 1, `runSweep: 3 repos, 2 queued, 1 did not fit (queue full) — ${JSON.stringify(res)}`);
  ok(!calls.includes('pulls acme/off'), 'runSweep: a repo with review off is not walked');
  ok(queued.map((j) => j.delivery.split('@')[0]).join() === 'sweep:acme/web#1,sweep:acme/web#3', 'runSweep: queued — PRs without a bot review on head');
  ok(calls[0] === 'token acme/docs' && queued[0].payload.repository.owner.login === 'acme', 'runSweep: one token per pass; the event carries the organization repo');
  // ac: docs-bot-latest-head#AC-10
  const seen = await runSweep({ forge, cfg, knownHead: ({ prNumber }) => prNumber === 1,
    enqueue: (job) => job.payload.pull_request.number === 3 ? 'duplicate' : 'accepted' });
  ok(seen.queued === 1 && seen.dropped === 0, 'runSweep: known and concurrently admitted heads do not inflate queue counts');
}

console.log(`\n${failures ? `FAIL (${failures} failed)` : 'PASS — sweep'}`);
process.exit(failures ? 1 : 0);
