// Webhook intake for both bot runtimes (infra docs_bot.runtime).
//
//   serverless — the Yandex API gateway puts the webhook into YMQ, a trigger brings the {messages:[…]} envelope here;
//                the queue, retries and DLQ live in YMQ, the container answers with a status for the outcome of the whole batch.
//   kubernetes — the forge calls directly (GitHub — through Ingress, Forgejo — from inside the cluster). The signature
//                is checked before the queue, we answer 202 at once (GitHub's delivery deadline is 10 s), the work runs
//                in the process queue (createInbox).
//
// Told apart by the request itself: a direct webhook carries the event header (X-GitHub-Event / X-Forgejo-Event —
// the forge provider names the headers), a trigger envelope does not. There is no env switch: in serverless the
// gateway routes nothing to the container, the direct entry just sits idle.
// The module has no side effects on import — server.mjs plugs in the real verify/handle/flush.

export const DEFAULT_RETRY_DELAYS_MS = [60000, 300000];
// redrive_policy.maxReceiveCount of the YMQ queue in the instance infra. The bot cannot see it,
// so the same number lives in config.json → ingest.maxReceiveCount; change both together.
export const DEFAULT_MAX_RECEIVE_COUNT = 5;

// Is this the last attempt — after it the message goes to the DLQ (serverless) or to {at:'dead'} (kubernetes).
// On the last attempt a transient LLM failure ends with a PR comment instead of silence (review.mjs).
// An unknown counter is not the last one: better stay silent than write to the PR on every attempt.
export function lastYmqAttempt(receiveCount, maxReceiveCount = DEFAULT_MAX_RECEIVE_COUNT) {
  const n = Number(receiveCount);
  return Number.isInteger(n) && n > 0 && n >= maxReceiveCount;
}
export function lastInboxAttempt(attempt, retryDelaysMs = DEFAULT_RETRY_DELAYS_MS) {
  return Number.isInteger(attempt) && attempt > retryDelaysMs.length;
}

const logJson = (o) => console.log(JSON.stringify(o));

// In-memory process queue: `concurrency` workers, at most `maxQueued` waiting jobs.
// run(job, attempt) → true if the job must be retried (transient failure); an exception counts the same.
// After retryDelaysMs.length retries the job is "dead" — a {at:'dead'} log line instead of a DLQ.
// drain(): new jobs are not accepted, waiting jobs and pending retries are logged as {at:'dropped'}
// (redeliver.mjs brings them back), started ones are finished.
export function createInbox({
  run,
  concurrency = 2,
  maxQueued = 200,
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  log = logJson,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  reviewQueue,
  persistReview,
  pollMs = 1000,
  onStorageFailure = () => {},
}) {
  const queue = [];
  const timers = new Map(); // retry timer → job
  let running = 0;
  let admitting = false;
  let draining = false;
  let storageFailed = false;
  let preferReview = true;
  let poll;
  let idle = null; // resolves the drain() promise when the last worker finishes

  const drop = (item, reason) => log({ at: 'dropped', delivery: item.job.delivery, attempt: item.attempt, reason });

  function storageFailure() {
    if (storageFailed) return;
    storageFailed = true;
    log({ at: 'review_queue_storage_error' });
    onStorageFailure();
  }

  function settle(item, retry) {
    if (item.job.durable) {
      if (item.job.signal?.aborted) return reviewQueue.finish(item.job.id);
      if (retry?.deferred) return reviewQueue.retry(item.job.id, retry.deferred);
      if (retry && item.attempt <= retryDelaysMs.length) {
        return reviewQueue.retry(item.job.id, { until: Date.now() + retryDelaysMs[item.attempt - 1] });
      }
      if (retry) log({ at: 'dead', delivery: item.job.id, attempts: item.attempt });
      return reviewQueue.finish(item.job.id);
    }
    if (!retry) return;
    if (item.attempt > retryDelaysMs.length) {
      log({ at: 'dead', delivery: item.job.delivery, attempts: item.attempt });
      return;
    }
    const next = { job: item.job, attempt: item.attempt + 1 };
    if (draining) return drop(next, 'shutdown');
    const t = setTimer(() => {
      timers.delete(t);
      enqueue(next);
    }, retryDelaysMs[item.attempt - 1]);
    timers.set(t, next);
  }

  function start(item, admission = false) {
    if (admission) admitting = true;
    else running++;
    Promise.resolve()
      .then(() => run(item.job, item.attempt))
      .catch((e) => {
        console.error('docs-bot: inbox job threw — will retry:', e);
        return true;
      })
      .then((retry) => settle(item, retry))
      .catch(() => {
        // A failed commit cannot acknowledge a durable job. Restart and reclaim it from disk.
        storageFailure();
      })
      .finally(() => {
        if (admission) admitting = false;
        else running--;
        pump();
      });
  }

  function pump() {
    while (!draining && !storageFailed && running < concurrency) {
      let item;
      try {
        item = preferReview ? reviewQueue?.claim() ?? queue.shift() : queue.shift() ?? reviewQueue?.claim();
      } catch {
        storageFailure();
      }
      if (!item) break;
      preferReview = !item.job.durable;
      start(item);
    }
    // Head changes must be admitted even while all review workers are busy.
    if (!draining && !storageFailed && !admitting && running >= concurrency && reviewQueue) {
      try {
        const item = reviewQueue.claim({ transportOnly: true });
        if (item) start(item, true);
      } catch {
        storageFailure();
      }
    }
    if (draining && running === 0 && !admitting && idle) idle();
  }

  function enqueue(item) {
    if (draining) return drop(item, 'shutdown');
    queue.push(item);
    pump();
  }

  function accept(job) {
    if (draining || storageFailed) return 'full';
    const durable = persistReview?.(job);
    if (durable) {
      try {
        const status = reviewQueue.acceptEvent(durable);
        if (status === 'accepted') pump();
        return status;
      } catch {
        log({ at: 'review_queue_storage_error' });
        return 'full';
      }
    }
    if (queue.length >= maxQueued) return 'full';
    enqueue({ job, attempt: 1 });
    return 'accepted';
  }

  if (reviewQueue) poll = setInterval(pump, pollMs).unref();
  return {
    push(job) { return accept(job) !== 'full'; },
    accept,
    drain() {
      draining = true;
      clearInterval(poll);
      for (const item of queue.splice(0)) drop(item, 'shutdown');
      for (const [t, item] of timers) {
        clearTimer(t);
        drop(item, 'shutdown');
      }
      timers.clear();
      return new Promise((resolve) => {
        idle = resolve;
        pump();
      });
    },
    get draining() { return draining || storageFailed; },
    get queued() { return queue.length; },
    get running() { return running; },
  };
}

// Case-insensitive header: node:http gives lower-case keys, but webhookJob is also called with others.
function header(req, name) {
  const h = req.headers || {};
  const key = Object.keys(h).find((k) => k.toLowerCase() === name);
  const v = key === undefined ? undefined : h[key];
  return Array.isArray(v) ? v[0] : v;
}

// The GitHub (default) and Forgejo webhook headers that travel with the job; the rest are dropped.
export const GITHUB_HOOK = { eventHeader: 'x-github-event', deliveryHeader: 'x-github-delivery', signatureHeader: 'x-hub-signature-256' };
const HOOK_HEADERS = [...Object.values(GITHUB_HOOK), 'x-forgejo-event', 'x-forgejo-delivery', 'x-forgejo-signature'];

// Direct webhook → queue job. The job body is the same request JSON the gateway puts into YMQ
// (payload_format_type=request), so the same handleMessage parses it as a queue message.
export function webhookJob(headers, raw, hook = GITHUB_HOOK) {
  const h = Object.fromEntries(HOOK_HEADERS.map((k) => [k, header({ headers }, k)]).filter(([, v]) => v));
  return {
    delivery: h[hook.deliveryHeader],
    event: h[hook.eventHeader],
    body: JSON.stringify({ headers: h, body: raw.toString('base64'), isBase64Encoded: true }),
  };
}

function reply(res, status, text, type) {
  res.writeHead(status, type ? { 'Content-Type': type } : {});
  res.end(text);
}

// Direct webhook: signature → queue → 202. GitHub shows 401 and 503 as a failed delivery — it can be
// redelivered (redeliver.mjs --failed-since).
function acceptWebhook(req, res, raw, { inbox, verifySignature, log, hook }) {
  if (inbox.draining) return reply(res, 503, 'shutting down');
  if (!verifySignature(header(req, hook.signatureHeader), raw)) {
    log({ at: 'webhook', rejected: 'bad signature', delivery: header(req, hook.deliveryHeader) });
    return reply(res, 401, 'bad signature');
  }
  const job = webhookJob(req.headers, raw, hook);
  if (!inbox.push(job)) {
    log({ at: 'webhook', rejected: 'queue full', delivery: job.delivery, queued: inbox.queued });
    return reply(res, 503, 'queue full');
  }
  log({ at: 'webhook', accepted: job.event, delivery: job.delivery, queued: inbox.queued, running: inbox.running });
  return reply(res, 202, 'queued');
}

// YMQ trigger envelope (serverless). The response status is the fate of the whole batch: non-2xx → YMQ redelivers the messages.
// Spans and logs are sent BEFORE the answer: right after it the container is frozen.
async function acceptQueueEvent(res, event, { handleQueueEvent, flush }) {
  let status = 200;
  let text;
  try {
    const retry = await handleQueueEvent(event);
    status = retry ? 500 : 200;
    text = JSON.stringify({ ok: !retry, count: event.messages.length });
  } catch (e) {
    console.error(e);
    status = 500;
    text = String(e.message);
  }
  await flush().catch(() => {});
  return reply(res, status, text, status === 200 ? 'application/json' : undefined);
}

async function routePost(req, res, raw, deps) {
  if (header(req, deps.hook.eventHeader)) return acceptWebhook(req, res, raw, deps);
  let event;
  try {
    event = JSON.parse(raw.toString('utf8'));
  } catch {
    return reply(res, 400, 'bad json');
  }
  if (!Array.isArray(event.messages)) return reply(res, 400, 'expected a GitHub webhook or a message-queue trigger event');
  return acceptQueueEvent(res, event, deps);
}

// Handler for http.createServer. deps: { inbox, verifySignature, handleQueueEvent, flush, log?, eventHeader?,
// deliveryHeader?, signatureHeader? } — the webhook header names from the forge provider, GitHub by default.
export function createRequestHandler(deps) {
  const pick = (k) => deps[k] || GITHUB_HOOK[k];
  const hook = { eventHeader: pick('eventHeader'), deliveryHeader: pick('deliveryHeader'), signatureHeader: pick('signatureHeader') };
  const d = { log: logJson, ...deps, hook };
  return (req, res) => {
    // Every entry goes to the log: it shows who called us (health probe, webhook, queue trigger).
    d.log({ at: 'req', method: req.method, url: req.url });
    if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) {
      // On shutdown the pod leaves the Service: readiness sees 503 before drain finishes.
      return d.inbox.draining ? reply(res, 503, 'draining') : reply(res, 200, 'ok');
    }
    if (req.method !== 'POST') return reply(res, 405, '');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      routePost(req, res, Buffer.concat(chunks), d).catch((e) => {
        console.error('docs-bot: request failed:', e);
        if (!res.headersSent) reply(res, 500, 'internal error');
      });
    });
  };
}
