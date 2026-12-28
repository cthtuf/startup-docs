import './test-env.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { LlmError } from './core.mjs';
import { withLlmBalanceRetry } from './review-balance.mjs';
import { createInbox } from './ingest.mjs';
import { configureGitHubRateGate, githubRequest } from './forge/github-rate.mjs';
import { openReviewQueue, reviewDelivery, reviewDelay } from './review-queue.mjs';
import { createReviewPublication, ReviewDeferred } from './review-publication.mjs';
import { createSharedReviewState } from './review-shared-state.mjs';
import { reviewSignal } from './review-execution.mjs';

const full = 'acme/repo';
const sha = 'a'.repeat(40);
const repo = { owner: { login: 'acme' }, name: 'repo' };
const delivery = (number, id = String(number), head = sha) => reviewDelivery('pull_request', {
  repository: repo, action: 'opened', pull_request: { number, head: { sha: head } },
}, id);
const canonical = (number, commentId, headSha = sha) => ({
  full, repo: full, prs: [number], prNumber: number, headSha, commentId,
});

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'watcher-queue-'));
  const path = join(dir, 'review.sqlite3');
  let now = Date.now();
  let queue;
  async function reopen() {
    queue?.close();
    queue = await openReviewQueue(path, { now: () => now, jitter: () => 0 });
    return queue;
  }
  t.after(async () => {
    queue?.close();
    await rm(dir, { recursive: true, force: true });
  });
  await reopen();
  return { get queue() { return queue; }, reopen, time: () => now, advance: (ms) => { now += ms; }, path };
}

test('deferred work releases the worker, persists its schedule and resumes without a second delivery', async (t) => {
  const db = await fixture(t);
  const first = delivery(25);
  const second = delivery(26);
  const until = db.time() + 120_000;
  const finished = [];
  const inbox = createInbox({
    reviewQueue: db.queue, persistReview: (job) => job, concurrency: 1,
    run: async (job) => {
      if (job.id === first.id) return { deferred: { until, rateLimited: true, preserveAttempt: true } };
      finished.push(job.id);
      return false;
    },
  });
  assert(inbox.push(first));
  assert(inbox.push(second));
  await setImmediate();
  assert.deepEqual(finished, [second.id]);
  assert.equal(inbox.running, 0);
  await inbox.drain();
  await db.reopen();
  assert(db.queue.accept(first));
  assert.equal(db.queue.metrics().rate_limited, 1);
  assert.equal(db.queue.claim(), undefined);
  db.advance(120_000);
  const resumed = db.queue.claim();
  assert.equal(resumed.job.id, first.id);
  assert.equal(resumed.attempt, 1);
  db.queue.finish(first.id);
  assert.equal(db.queue.metrics().total, 0);
  assert.equal(reviewDelay(0, 0, 0, () => 0), 60_000);
  assert.equal(reviewDelay(3, 0, 0, () => 0), 480_000);
});

test('SQLite lock prevents a second process from recovering the active queue, and interrupted jobs resume', async (t) => {
  const db = await fixture(t);
  db.queue.accept(delivery(1));
  const id = db.queue.claim().job.id;
  await assert.rejects(openReviewQueue(db.path), /locked/);
  await db.reopen();
  assert.equal(db.queue.claim().job.id, id);
});

// ac: docs-bot-latest-head#AC-1, docs-bot-latest-head#AC-2, docs-bot-latest-head#AC-7
test('one active intent per head, preserving the retry schedule across repeated events and a restart', async (t) => {
  const db = await fixture(t);
  const job = canonical(25, null);
  assert.deepEqual(db.queue.replace(null, [job]), ['accepted']);
  const running = db.queue.claim();
  assert.deepEqual(db.queue.replace(null, [job, canonical(25, 19)]), ['duplicate', 'duplicate']);
  db.queue.retry(running.job.id, { until: db.time() + 60_000 });
  await db.reopen();
  assert.deepEqual(db.queue.replace(null, [job]), ['duplicate']);
  assert.equal(db.queue.claim(), undefined);
  db.advance(60_000);
  const resumed = db.queue.claim();
  assert.equal(resumed.job.id, running.job.id);
  assert.equal(resumed.attempt, 2);
  db.queue.finish(resumed.job.id);
  assert.deepEqual(db.queue.replace(null, [job, canonical(25, 20), canonical(25, 20)]), ['duplicate', 'accepted', 'duplicate']);
  const manual = db.queue.claim();
  assert.equal(manual.job.commentId, 20);
  db.queue.finish(manual.job.id);
  assert.deepEqual(db.queue.replace(null, [canonical(25, 20)]), ['duplicate']);
});

// ac: docs-bot-latest-head#AC-3, docs-bot-latest-head#AC-4
test('the newest observed head invalidates waiting and running work and fences stale admissions', async (t) => {
  const db = await fixture(t);
  const initial = canonical(25, null);
  const second = canonical(25, null, 'b'.repeat(40));
  const latest = canonical(25, null, 'c'.repeat(40));
  assert.deepEqual(db.queue.replace(null, [initial]), ['accepted']);
  db.queue.replace(null, [{ ...second, expectedTask: db.queue.current(initial) }]);
  const running = db.queue.claim();
  assert.equal(running.job.headSha, second.headSha);
  assert.deepEqual(db.queue.replace(null, [{ ...latest, expectedTask: running.job.id }]), ['accepted']);
  assert.equal(running.job.signal.aborted, true);
  assert.equal(db.queue.claim(), undefined);
  assert.deepEqual(db.queue.replace(null, [{ ...second, expectedTask: running.job.id }]), ['changed']);
  db.queue.retry(running.job.id, { until: db.time() + 60_000 });
  const current = db.queue.claim();
  assert.equal(current.job.headSha, latest.headSha);
  await db.reopen();
  assert.equal(db.queue.claim().job.id, current.job.id);
  assert.equal(db.queue.claim(), undefined);
});

test('a transport delivery can supersede a running review when all model workers are busy', async (t) => {
  const db = await fixture(t);
  const first = canonical(25, null);
  const next = canonical(25, null, 'b'.repeat(40));
  db.queue.replace(null, [first]);
  const starts = [];
  const inbox = createInbox({
    reviewQueue: db.queue, persistReview: (event) => event, concurrency: 1,
    run: async (job) => {
      if (job.payload) {
        db.queue.replace(job.id, [next]);
        return false;
      }
      starts.push(job.headSha);
      if (job.headSha === first.headSha) {
        await new Promise((resolve) => job.signal.addEventListener('abort', resolve, { once: true }));
      }
      return false;
    },
  });
  inbox.push(delivery(26));
  await setImmediate();
  await inbox.drain();
  assert.deepEqual(starts, [first.headSha, next.headSha]);
});

// ac: docs-bot-latest-head#AC-5
test('balance deferral survives repeated sweep delivery without adding work', async (t) => {
  const db = await fixture(t);
  db.queue.replace(null, [canonical(25, null)]);
  const original = db.queue.claim();
  const until = db.time() + 300_000;
  db.queue.retry(original.job.id, { until, reason: 'llm_balance', preserveAttempt: true });
  for (let i = 0; i < 20; i++) {
    assert.equal(db.queue.acceptEvent(delivery(25, 'sweep-' + i)), 'duplicate');
  }
  assert.equal(db.queue.metrics().total, 1);
  assert.equal(db.queue.metrics().llm_balance, 1);
  assert.equal(db.queue.claim(), undefined);
  db.advance(300_000);
  const resumed = db.queue.claim();
  assert.equal(resumed.job.id, original.job.id);
  assert.equal(resumed.attempt, 1);
});

test('an incomplete head retains completed parts through restart for a deliberate retry', async (t) => {
  const db = await fixture(t);
  const job = canonical(25, null);
  db.queue.replace(null, [job]);
  const first = db.queue.claim().job;
  db.queue.savePart(first, 'part-1', { verified: { verdict: 'approve' } });
  db.queue.markIncomplete(first, true);
  db.queue.finish(first.id);
  await db.reopen();
  assert.deepEqual(db.queue.replace(null, [job]), ['duplicate']);
  db.queue.replace(null, [canonical(25, 42)]);
  const resumed = db.queue.claim().job;
  assert.notEqual(resumed.id, first.id);
  assert.deepEqual(db.queue.part(resumed, 'part-1'), { verified: { verdict: 'approve' } });
  assert.equal(db.queue.part(resumed, 'part-2'), undefined);
});

test('GitHub permission errors are distinct from limits, and concurrent workers share one recovery probe', async (t) => {
  const db = await fixture(t);
  configureGitHubRateGate(db.queue);
  const fetch = globalThis.fetch;
  t.after(() => { configureGitHubRateGate(null); globalThis.fetch = fetch; });
  let requests = 0;
  let answer = () => new Response('secret permission response', { status: 403 });
  globalThis.fetch = async () => { requests++; return answer(); };
  await assert.rejects(githubRequest('https://api.github.example/test'), (e) => e.status === 403 && !e.rateLimited && !e.message.includes('secret'));
  answer = () => new Response('secondary rate limit', { status: 403, headers: { 'retry-after': '120', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.ceil((Date.now() + 180_000) / 1000)) } });
  let pause;
  await assert.rejects(githubRequest('https://api.github.example/test'), (e) => {
    pause = e.until;
    return e.rateLimited && e.until >= Date.now() + 179_000;
  });
  await db.reopen();
  configureGitHubRateGate(db.queue);
  await assert.rejects(githubRequest('https://api.github.example/test'), (e) => e.until === pause);
  // Move the persisted clock deadline to the past without sleeping for the rate-limit window.
  const time = Date.now;
  Date.now = () => pause + 1000;
  t.after(() => { Date.now = time; });
  answer = async () => { await setTimeout(5); return new Response(null, { status: 200 }); };
  const probe = githubRequest('https://api.github.example/test');
  await assert.rejects(githubRequest('https://api.github.example/test'), (e) => e.rateLimited);
  await probe;
  assert.equal(requests, 3);
  assert.deepEqual(db.queue.metrics().counters, { other: 1, rate_limit: 1 });
});

for (const kind of ['github', 'forgejo']) test(kind + ' reconciles a verdict written before the worker crashed', async (t) => {
  const db = await fixture(t);
  const id = 'example-operation';
  const reviews = [];
  let posts = 0;
  let checks = 0;
  const forge = {
    kind,
    getPull: async () => ({ state: 'open', head: { sha }, user: { login: 'PR-Author' } }),
    listReviews: async () => reviews,
    createReview: async (_token, _full, _number, request) => {
      posts++;
      reviews.push({ id: 75, state: 'APPROVED', commit_id: sha, user: { login: 'review-bot' }, body: request.body });
      throw new Error('Connection reset after server accepted the review');
    },
    createCheckRun: async () => { checks++; },
  };
  const publication = () => createReviewPublication({
    id, queue: db.queue, forge, full, prNumber: 1, headSha: sha, rc: { botLogin: 'review-bot' },
  });
  const request = { event: 'APPROVE', body: 'Review text', commitId: sha };
  await assert.rejects(publication().publish({ request, check: { name: 'review', conclusion: 'success', title: 'OK' } }));
  assert.equal(db.queue.metrics().counters.APPROVED, undefined);
  await db.reopen();
  assert.equal(await publication().recover(), true);
  assert.equal(db.queue.metrics().counters.APPROVED, 1);
  assert.equal(posts, 1);
  assert.equal(checks, 1);
  assert.equal(await publication().recover(), true);
  assert.equal(db.queue.metrics().counters.APPROVED, 1);
  assert.equal(posts, 1);
  assert.deepEqual(db.queue.metrics().authors.map(({ author, approved, changes_requested }) => ({ author, approved, changes_requested })),
    kind === 'github' ? [{ author: 'pr-author', approved: 1, changes_requested: 0 }] : []);
});

test('closed PR and changed heads cannot be published after a retry', async (t) => {
  const db = await fixture(t);
  for (const pr of [{ state: 'closed', head: { sha } }, { state: 'open', head: { sha: 'new' } }]) {
    const forge = { getPull: async () => pr, createReview: () => assert.fail('review must not be sent') };
    const publication = createReviewPublication({ id: 'skipped', queue: db.queue, forge, full, prNumber: 1, headSha: sha });
    assert.equal(await publication.publish({ request: { event: 'APPROVE' } }), false);
  }
});

test('a new file accepts review commands without persisting body, signature or token', async (t) => {
  const db = await fixture(t);
  const secret = 'do-not-save-this-secret';
  const command = reviewDelivery('issue_comment', {
    repository: repo, action: 'created', issue: { number: 1, pull_request: {} },
    comment: { id: 5, body: '/docs-review ' + secret, token: secret }, signature: secret,
  }, 'delivery');
  assert(db.queue.accept(command));
  assert(db.queue.accept({ ...command, id: command.id }));
  assert.equal(db.queue.metrics().total, 1);
  assert(!((await readFile(db.path + '-wal')).includes(secret)));
});

test('opens a v1 queue with prior counters and pending work, including after the new table is created', async (t) => {
  const db = await fixture(t);
  const { DatabaseSync } = await import('node:sqlite');
  const legacy = new DatabaseSync(db.path);
  legacy.exec("DROP TABLE author_verdicts; INSERT INTO counters VALUES ('APPROVED', 7)");
  legacy.close();
  const work = delivery(46);
  db.queue.accept(work);
  await db.reopen();
  assert.equal(db.queue.claim().job.id, work.id);
  assert.equal(db.queue.metrics().counters.APPROVED, 7);
  assert.deepEqual(db.queue.metrics().authors, []);
  db.queue.beginPublication('new-op', { author: 'new-author' });
  db.queue.published('new-op', 'new-review', 'APPROVED');
  const oldReader = new DatabaseSync(db.path);
  try {
    assert.equal(oldReader.prepare('PRAGMA user_version').get().user_version, 1);
    assert.equal(oldReader.prepare("SELECT value FROM counters WHERE name = 'APPROVED'").get().value, 8);
  } finally {
    oldReader.close();
  }
  assert.equal(db.queue.metrics().authors[0].approved, 1);
  db.advance(31 * 86_400_000);
  db.queue.prune();
  assert.deepEqual(db.queue.metrics().authors, []);
  assert.equal(db.queue.metrics().counters.APPROVED, 8);
});

test('defers on the balance refusal, frees the slot and resumes one probe after a restart', async (t) => {
  const db = await fixture(t);
  const work = delivery(73);
  const refusal = new LlmError('LLM -> 402 Insufficient Balance', { status: 402, terminal: true, reason: '402 Insufficient Balance' });
  const call = withLlmBalanceRetry(async () => { throw refusal; }, db.queue, 'review', db.time);
  const inbox = createInbox({
    reviewQueue: db.queue, persistReview: (job) => job, concurrency: 1,
    run: async () => {
      try {
        await call();
      } catch (error) {
        assert.equal(error.deferReason, 'llm_balance');
        return { deferred: { until: error.until, reason: error.deferReason, preserveAttempt: true } };
      }
      return false;
    },
  });
  assert(inbox.push(work));
  await setImmediate();
  assert.equal(inbox.running, 0);
  assert.equal(db.queue.metrics().llm_balance, 1);
  await inbox.drain();
  await db.reopen();
  let probes = 0;
  let releaseProbe;
  const recovered = withLlmBalanceRetry(() => {
    probes++;
    return new Promise((resolve) => { releaseProbe = resolve; });
  }, db.queue, 'review', db.time);
  await assert.rejects(recovered(), (error) => error.deferReason === 'llm_balance');
  assert.equal(db.queue.claim(), undefined);
  db.advance(300_000);
  assert.equal(db.queue.claim().attempt, 1);
  const first = recovered();
  await assert.rejects(recovered(), (error) => error.deferReason === 'llm_balance');
  releaseProbe('verdict');
  assert.equal(await first, 'verdict');
  assert.equal(probes, 1);
  assert.equal(db.queue.pause('llm-balance:review'), undefined);
  db.queue.finish(work.id);
  assert.equal(db.queue.metrics().llm_balance, 0);
});

// ac: docs-bot-latest-head#AC-8, docs-bot-latest-head#AC-10
test('independent workers share the head lease and a redelivered old head cannot take it back', async (t) => {
  const stored = new Map();
  let currentSha = sha;
  let version = 0;
  const forge = {
    tokenFor: async () => 'test',
    isPrivateRepository: async () => true,
    getContents: async (_token, _repo, path) => stored.get(path),
    getPull: async () => ({ state: 'open', head: { sha: currentSha } }),
    compareAndSetFile: async (_token, _repo, _branch, path, expected, content) => {
      if ((stored.get(path)?.sha ?? null) !== expected) return false;
      stored.set(path, { sha: String(++version), content: Buffer.from(content).toString('base64') });
      return true;
    },
  };
  const options = { forge, repo: 'acme/state', branch: 'state', pollMs: 5 };
  const workerA = createSharedReviewState(options);
  const workerB = createSharedReviewState(options);
  const old = canonical(25, null);
  const newer = canonical(25, null, 'b'.repeat(40));
  const started = Promise.withResolvers();
  const held = workerA.run(old, { delivery: 'old' }, async () => {
    const cancelled = new Promise((resolve, reject) => {
      const signal = reviewSignal();
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      const timeout = globalThis.setTimeout(() => reject(new Error('expired test guard')), 500);
      t.after(() => clearTimeout(timeout));
    });
    started.resolve();
    return cancelled;
  });
  await started.promise;
  const unreachable = () => assert.fail('an obsolete or duplicate job must not execute');
  assert.equal((await workerB.run(old, { delivery: 'sweep' }, unreachable)).skipped, 'duplicate');
  currentSha = newer.headSha;
  await assert.rejects(workerB.run(newer, { delivery: 'fresh' }, unreachable), ReviewDeferred);
  assert.equal((await held).skipped, 'superseded');
  assert.equal((await workerA.run(old, { delivery: 'old' }, unreachable)).skipped, 'stale');
  assert.deepEqual(await workerB.run(newer, { delivery: 'fresh' }, async () => ({ verdict: 'approve' })), { verdict: 'approve' });
  assert.equal((await workerA.run(newer, { delivery: 'sweep' }, unreachable)).skipped, 'duplicate');
});
