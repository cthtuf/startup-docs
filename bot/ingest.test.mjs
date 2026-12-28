// Offline tests for ingest.mjs — in-process queue (createInbox) and the HTTP entry for both runtimes.
// Timers are faked; the HTTP part runs a real node:http server on an ephemeral port, no network beyond loopback.
//
//   node bot/ingest.test.mjs

import './test-env.mjs'; // template defaults, not the fork's config.local.json
import http from 'node:http';
import crypto from 'node:crypto';
import { createInbox, createRequestHandler, webhookJob, lastYmqAttempt, lastInboxAttempt } from './ingest.mjs';

let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? '✓' : '✗'} ${msg}`); if (!cond) failures++; };
const tick = () => new Promise((r) => setImmediate(r));
const settle = async (n = 5) => { for (let i = 0; i < n; i++) await tick(); };

function fakeTimers() {
  const pending = new Map();
  let seq = 0;
  return {
    pending,
    setTimer: (fn, ms) => { const t = ++seq; pending.set(t, { fn, ms }); return t; },
    clearTimer: (t) => pending.delete(t),
    fire() { const all = [...pending.values()]; pending.clear(); all.forEach((p) => p.fn()); },
  };
}

// Job whose run() is held open until the test releases it.
function gate() {
  const waiting = [];
  return {
    waiting,
    run: (job, attempt) => new Promise((resolve) => waiting.push({ job, attempt, resolve })),
    release: (i, retry = false) => waiting[i].resolve(retry),
  };
}

const job = (n) => ({ delivery: `g-${n}`, event: 'push', body: '{}' });

{
  let writable = false;
  const reviewQueue = {
    acceptEvent: () => { if (!writable) throw new Error('SQLite unavailable'); return 'accepted'; },
    claim: () => undefined,
  };
  const inbox = createInbox({ run: async () => false, reviewQueue, persistReview: (job) => job, log: () => {} });
  ok(!inbox.push(job(1)), 'SQLite unavailable: refuse admission before HTTP can acknowledge');
  writable = true;
  ok(inbox.push(job(1)), 'retry can be admitted once SQLite is writable');
  await inbox.drain();
}

{
  const ready = [];
  const reviewQueue = {
    acceptEvent: (work) => { ready.push({ job: { ...work, durable: true }, attempt: 1 }); return 'accepted'; },
    claim: ({ transportOnly = false } = {}) => transportOnly ? undefined : ready.shift(),
    finish() {},
  };
  const g = gate();
  const inbox = createInbox({
    reviewQueue, run: g.run, concurrency: 1,
    persistReview: (work) => work.event === 'pull_request' ? work : null,
  });
  inbox.push({ ...job(1), event: 'pull_request' });
  inbox.push({ ...job(2), event: 'pull_request' });
  inbox.push(job(3));
  await settle();
  g.release(0);
  await settle();
  ok(g.waiting[1].job.delivery === 'g-3', 'durable review backlog does not starve card events');
  g.release(1);
  await settle();
  ok(g.waiting[2].job.delivery === 'g-2', 'the next worker slot goes back to durable review');
  g.release(2);
  await inbox.drain();
}

// --- createInbox ---
{
  const g = gate();
  const logs = [];
  const box = createInbox({ run: g.run, concurrency: 2, maxQueued: 2, log: (o) => logs.push(o) });
  ok(box.push(job(1)) && box.push(job(2)) && box.push(job(3)), 'push: accepts while below maxQueued');
  await settle();
  ok(box.running === 2 && box.queued === 1, 'concurrency: 2 running, the 3rd waits');
  ok(box.push(job(4)) && !box.push(job(5)), 'maxQueued: 2 waiting is the cap, the next push is refused');
  g.release(0);
  await settle();
  ok(box.running === 2 && box.queued === 1 && g.waiting[2].job.delivery === 'g-3', 'a finished job frees a slot for the next in FIFO order');
  g.release(1); g.release(2);
  await settle();
  g.release(3);
  await settle();
  ok(box.running === 0 && box.queued === 0 && logs.length === 0, 'all done, nothing logged as dropped/dead');
}

{
  const t = fakeTimers();
  const logs = [];
  const attempts = [];
  const box = createInbox({
    run: async (j, attempt) => { attempts.push(attempt); return true; },
    retryDelaysMs: [60000, 300000],
    log: (o) => logs.push(o),
    setTimer: t.setTimer,
    clearTimer: t.clearTimer,
  });
  box.push(job(1));
  await settle();
  ok(attempts.join() === '1' && [...t.pending.values()][0]?.ms === 60000, 'retry: 1st failure waits 60 s');
  t.fire(); await settle();
  ok(attempts.join() === '1,2' && [...t.pending.values()][0]?.ms === 300000, 'retry: 2nd failure waits 300 s');
  t.fire(); await settle();
  ok(attempts.join() === '1,2,3' && t.pending.size === 0, 'retry: 3 attempts total, no 4th timer');
  ok(logs.length === 1 && logs[0].at === 'dead' && logs[0].delivery === 'g-1' && logs[0].attempts === 3, 'after the last attempt → {at:dead} with the delivery GUID');
}

{
  const t = fakeTimers();
  const attempts = [];
  const box = createInbox({
    run: async (j, attempt) => { attempts.push(attempt); if (attempt === 1) throw new Error('ECONNRESET'); return false; },
    log: () => {},
    setTimer: t.setTimer,
    clearTimer: t.clearTimer,
  });
  const origErr = console.error; console.error = () => {};
  box.push(job(1));
  await settle();
  console.error = origErr;
  ok(t.pending.size === 1, 'a throwing job counts as transient → retry scheduled');
  t.fire(); await settle();
  ok(attempts.join() === '1,2' && t.pending.size === 0, 'second attempt succeeds → no more retries');
}

{
  const t = fakeTimers();
  const g = gate();
  const logs = [];
  let n = 0;
  const box = createInbox({
    run: (j, a) => (j.delivery === 'g-retry' && n++ === 0 ? Promise.resolve(true) : g.run(j, a)),
    concurrency: 1,
    log: (o) => logs.push(o),
    setTimer: t.setTimer,
    clearTimer: t.clearTimer,
  });
  box.push({ ...job(0), delivery: 'g-retry' });
  await settle();
  box.push(job(1)); box.push(job(2));
  await settle();
  ok(t.pending.size === 1 && box.running === 1 && box.queued === 1, 'setup: one retry pending, one running, one waiting');
  let drained = false;
  const d = box.drain().then(() => { drained = true; });
  await settle();
  ok(!drained && box.running === 1, 'drain waits for the running job');
  ok(t.pending.size === 0, 'drain cancels pending retries');
  const dropped = logs.filter((l) => l.at === 'dropped').map((l) => l.delivery).sort();
  ok(dropped.join() === 'g-2,g-retry', 'drain logs every waiting job and pending retry as {at:dropped}');
  ok(!box.push(job(9)) && box.draining, 'no new jobs while draining');
  g.release(0, true); // the running job asks for a retry during shutdown
  await d;
  ok(drained && logs.some((l) => l.at === 'dropped' && l.delivery === 'g-1' && l.attempt === 2), 'a retry requested during drain is dropped, not scheduled');
}

{
  const box = createInbox({ run: async () => false, log: () => {} });
  let done = false;
  await box.drain().then(() => { done = true; });
  ok(done, 'drain on an idle inbox resolves at once');
}

// --- webhookJob ---
{
  const raw = Buffer.from('{"ref":"refs/heads/main","x":"é"}');
  const j = webhookJob({ 'X-GitHub-Event': 'push', 'x-github-delivery': 'abc', 'x-hub-signature-256': 'sha256=1', cookie: 'no' }, raw);
  const req = JSON.parse(j.body);
  ok(j.delivery === 'abc' && j.event === 'push', 'webhookJob: delivery GUID and event lifted for logs/spans');
  ok(req.isBase64Encoded && Buffer.from(req.body, 'base64').equals(raw), 'webhookJob: body kept byte-exact (base64), so the HMAC still matches');
  ok(req.headers['x-hub-signature-256'] === 'sha256=1' && req.headers['x-github-event'] === 'push' && !('cookie' in req.headers), 'webhookJob: only the GitHub headers travel with the job');
}

// --- HTTP entry ---
const SECRET = 's3cret';
const sign = (raw) => 'sha256=' + crypto.createHmac('sha256', SECRET).update(raw).digest('hex');
const verifySignature = (sig, raw) => sig === sign(raw);

async function withServer(deps, fn) {
  const server = http.createServer(createRequestHandler({ log: () => {}, ...deps }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
}

function stubInbox({ accept = true, draining = false } = {}) {
  const pushed = [];
  return { pushed, draining, queued: 0, running: 0, push: (j) => { if (accept) pushed.push(j); return accept; } };
}

{
  const inbox = stubInbox();
  const queueEvents = [];
  let flushed = 0;
  const handleQueueEvent = async (e) => { queueEvents.push(e); return e.messages[0]?.retry === true; };
  const flush = async () => { flushed++; };
  await withServer({ inbox, verifySignature, handleQueueEvent, flush }, async (base) => {
    let r = await fetch(`${base}/health`);
    ok(r.status === 200 && (await r.text()) === 'ok', 'GET /health → 200 ok');

    const raw = JSON.stringify({ zen: 'Keep it logically awesome.' });
    r = await fetch(base, { method: 'POST', body: raw, headers: { 'X-GitHub-Event': 'ping', 'X-GitHub-Delivery': 'd-1', 'X-Hub-Signature-256': 'sha256=bad' } });
    ok(r.status === 401 && inbox.pushed.length === 0, 'direct webhook, bad signature → 401, nothing queued');

    r = await fetch(base, { method: 'POST', body: raw, headers: { 'X-GitHub-Event': 'ping', 'X-GitHub-Delivery': 'd-2', 'X-Hub-Signature-256': sign(raw) } });
    ok(r.status === 202 && inbox.pushed.length === 1 && inbox.pushed[0].delivery === 'd-2', 'direct webhook, good signature → 202 and queued');
    const req = JSON.parse(inbox.pushed[0].body);
    ok(verifySignature(req.headers['x-hub-signature-256'], Buffer.from(req.body, 'base64')), 'the queued request-JSON passes the same HMAC check handleMessage does');
    ok(queueEvents.length === 0 && flushed === 0, 'direct webhook never touches the YMQ path');

    r = await fetch(base, { method: 'POST', body: JSON.stringify({ messages: [{ details: {} }] }) });
    ok(r.status === 200 && queueEvents.length === 1 && flushed === 1 && (await r.json()).count === 1, 'YMQ trigger envelope → handleQueueEvent, flushed, 200 json');

    r = await fetch(base, { method: 'POST', body: JSON.stringify({ messages: [{ retry: true }] }) });
    ok(r.status === 500, 'YMQ batch asking for a retry → 500 (YMQ redelivers)');

    r = await fetch(base, { method: 'POST', body: 'not json' });
    ok(r.status === 400, 'POST without X-GitHub-Event and not JSON → 400');
    r = await fetch(base, { method: 'POST', body: '{"hello":1}' });
    ok(r.status === 400, 'POST JSON without messages[] and without X-GitHub-Event → 400');
    r = await fetch(base, { method: 'PUT', body: '{}' });
    ok(r.status === 405, 'non-POST/GET → 405');
  });
}

{
  const inbox = stubInbox({ accept: false });
  await withServer({ inbox, verifySignature, handleQueueEvent: async () => false, flush: async () => {} }, async (base) => {
    const raw = '{}';
    const r = await fetch(base, { method: 'POST', body: raw, headers: { 'X-GitHub-Event': 'push', 'X-Hub-Signature-256': sign(raw) } });
    ok(r.status === 503, 'queue full → 503 (GitHub records a failed delivery, redeliverable)');
  });
}

{
  const inbox = stubInbox({ draining: true });
  await withServer({ inbox, verifySignature, handleQueueEvent: async () => false, flush: async () => {} }, async (base) => {
    let r = await fetch(`${base}/health`);
    ok(r.status === 503, 'draining → /health 503 (readiness drops the pod from the Service)');
    const raw = '{}';
    r = await fetch(base, { method: 'POST', body: raw, headers: { 'X-GitHub-Event': 'push', 'X-Hub-Signature-256': sign(raw) } });
    ok(r.status === 503 && inbox.pushed.length === 0, 'draining → direct webhook 503, not queued');
  });
}

// --- last attempt: after it the DLQ (serverless) or {at:'dead'} (kubernetes) ---
ok(!lastYmqAttempt(1) && !lastYmqAttempt(4) && lastYmqAttempt(5) && lastYmqAttempt(6), 'lastYmqAttempt: the 5th delivery at maxReceiveCount=5 is the last one');
ok(lastYmqAttempt(3, 3) && !lastYmqAttempt(2, 3), 'lastYmqAttempt: the threshold is configurable (config.json → ingest.maxReceiveCount)');
ok(!lastYmqAttempt(undefined) && !lastYmqAttempt('x'), 'lastYmqAttempt: an unknown counter is not the last one');
ok(!lastInboxAttempt(1) && !lastInboxAttempt(2) && lastInboxAttempt(3), 'lastInboxAttempt: with two delays the third attempt is the last one');
ok(lastInboxAttempt(1, []) && !lastInboxAttempt(1, [1000]), 'lastInboxAttempt: follows retryDelaysMs');

if (failures) {
  console.error(`\nFAIL — ${failures} ingest check(s)`);
  process.exit(1);
}
console.log('\nPASS — ingest');
