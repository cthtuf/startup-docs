import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const DAY = 86_400_000;
const RETENTION = 30 * DAY;
const MAX_DELAY = 60 * 60_000;
const keyOf = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const asId = (value) => Number.isSafeInteger(value) && value > 0 ? value : undefined;
const asSha = (value) => /^[a-f0-9]{40,64}$/i.test(value ?? '') ? value : undefined;
export const reviewPrKey = ({ repo, prNumber }) => `${repo.toLowerCase()}#${prNumber}`;

export function reviewDelivery(event, payload, delivery) {
  const r = payload.repository;
  const owner = r?.owner?.login;
  const name = r?.name;
  if (!owner || !name) return null;
  const repo = { name, full_name: `${owner}/${name}`, owner: { login: owner }, mirror: r.mirror };
  const action = payload.action;
  const sender = { type: payload.sender?.type, login: payload.sender?.login };
  const eventPayload = { repository: repo, action, sender };
  let prs = [];
  if (event === 'pull_request') {
    if (!['opened', 'reopened', 'synchronize', 'ready_for_review'].includes(action)) return null;
    const pr = payload.pull_request;
    const sha = asSha(pr?.head?.sha);
    const number = asId(pr?.number);
    if (!sha || !number) return null;
    prs = [number];
    eventPayload.pull_request = { number, head: { sha, ref: pr.head.ref } };
  } else if (event === 'workflow_run') {
    const wr = payload.workflow_run;
    if (action !== 'completed' || wr?.conclusion !== 'success' || wr.event !== 'pull_request') return null;
    const sha = asSha(wr.head_sha);
    if (!sha) return null;
    const refs = (wr.pull_requests ?? []).filter((pr) => asId(pr.number));
    prs = refs.map((pr) => pr.number);
    eventPayload.workflow_run = {
      head_sha: sha, head_branch: wr.head_branch, name: wr.name, event: wr.event, conclusion: wr.conclusion,
      pull_requests: refs.map((pr) => ({ number: pr.number, base: { ref: pr.base?.ref } })),
    };
  } else if (event === 'issue_comment') {
    const number = asId(payload.issue?.number);
    const commentId = asId(payload.comment?.id);
    if (action !== 'created' || !payload.issue?.pull_request || !number || !commentId) return null;
    prs = [number];
    eventPayload.issue = { number, pull_request: {} };
    eventPayload.comment = { id: commentId };
  } else return null;

  const id = keyOf(event === 'issue_comment'
    ? [repo.full_name.toLowerCase(), event, eventPayload.comment.id]
    : [delivery || eventPayload, event]);
  return { event, payload: eventPayload, id: `event:${id}`, repo: repo.full_name.toLowerCase(), prs };
}

export function reviewDelay(failures, now, until, jitter = Math.random, { initial = 60_000, maximum = MAX_DELAY } = {}) {
  const fallback = now + Math.min(maximum, initial * 2 ** Math.min(6, failures));
  return (until > now ? until : fallback) + Math.floor(jitter() * 15_000);
}

const SCHEMA = `
  CREATE TABLE queue (
    id TEXT PRIMARY KEY, repo TEXT NOT NULL, prs TEXT NOT NULL, payload TEXT,
    pr_key TEXT, dedup_key TEXT, due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done')),
    defer_reason TEXT, finished INTEGER
  );
  CREATE INDEX queue_due ON queue(status, due);
  CREATE UNIQUE INDEX queue_active ON queue(dedup_key) WHERE status <> 'done';
  CREATE TABLE counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
  CREATE TABLE publications (
    operation TEXT PRIMARY KEY, start INTEGER NOT NULL,
    review_key TEXT UNIQUE, verdict TEXT, followups TEXT
  );
  CREATE TABLE rate_pause (scope TEXT PRIMARY KEY, until INTEGER NOT NULL, failures INTEGER NOT NULL);
  PRAGMA user_version = 1;
`;

export async function openReviewQueue(path, options = {}) {
  const { DatabaseSync } = await import('node:sqlite');
  mkdirSync(dirname(path), { mode: 0o700, recursive: true });
  // A separate SQLite write transaction is the process lock. The OS releases it after a crash.
  const lock = new DatabaseSync(`${path}.lock`);
  let db;
  try {
    lock.exec('BEGIN IMMEDIATE');
    db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (version === 0) {
      db.exec('BEGIN IMMEDIATE');
      db.exec(SCHEMA);
      db.exec('COMMIT');
    } else if (version !== 1) throw new Error('Unsupported review queue schema');
    // The v1 queue and publication tables are unchanged. A previous image can still open this file.
    db.exec(`CREATE TABLE IF NOT EXISTS author_verdicts (
      author TEXT PRIMARY KEY, approved INTEGER NOT NULL, changes_requested INTEGER NOT NULL,
      started INTEGER NOT NULL, updated INTEGER NOT NULL
    )`);
    db.exec(`
      CREATE TABLE IF NOT EXISTS review_heads (
        pr_key TEXT PRIMARY KEY, head_sha TEXT NOT NULL, task_id TEXT NOT NULL,
        checkpoint_id TEXT NOT NULL, incomplete INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS review_parts (
        operation TEXT NOT NULL, part_key TEXT NOT NULL, result TEXT NOT NULL, saved INTEGER NOT NULL,
        PRIMARY KEY (operation, part_key)
      );
      UPDATE queue SET pr_key = repo || '#' || json_extract(payload, '$.prNumber')
        WHERE status <> 'done' AND pr_key IS NOT NULL;
      UPDATE queue SET status = 'done', payload = NULL, finished = unixepoch() * 1000
        WHERE status = 'running' AND EXISTS (
          SELECT 1 FROM review_heads WHERE pr_key = queue.pr_key AND task_id <> queue.id
        );
      UPDATE queue SET status = 'queued' WHERE status = 'running';
    `);
    return createReviewQueue(db, lock, options);
  } catch (error) {
    db?.close();
    lock.close();
    throw error;
  }
}

function createReviewQueue(db, lock, { now = Date.now, maxQueued = 200, jitter = Math.random }) {
  const insert = db.prepare(`INSERT INTO queue (id, repo, prs, payload, pr_key, dedup_key, due, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'queued') ON CONFLICT DO NOTHING`);
  const queued = db.prepare("SELECT count(*) AS n FROM queue WHERE status <> 'done'");
  const known = db.prepare('SELECT 1 AS present FROM queue WHERE id = ?');
  const claim = db.prepare(`
    UPDATE queue SET status = 'running' WHERE id = (
      SELECT q.id FROM queue AS q WHERE q.status = 'queued' AND q.due <= ?
        AND (? = 0 OR q.pr_key IS NULL)
        AND (q.pr_key IS NULL OR NOT EXISTS (
          SELECT 1 FROM queue AS busy WHERE busy.pr_key = q.pr_key AND busy.status = 'running'
        ))
      ORDER BY q.due, q.rowid LIMIT 1
    ) RETURNING id, payload, attempts
  `);
  const finish = db.prepare("UPDATE queue SET status = 'done', payload = NULL, finished = ? WHERE id = ?");
  const head = db.prepare(`SELECT h.*, q.status FROM review_heads h
    LEFT JOIN queue q ON h.task_id = q.id WHERE h.pr_key = ?`);
  const saveHead = db.prepare(`INSERT INTO review_heads (pr_key, head_sha, task_id, checkpoint_id)
    VALUES (?, ?, ?, ?) ON CONFLICT (pr_key) DO UPDATE
    SET head_sha = excluded.head_sha, task_id = excluded.task_id, checkpoint_id = excluded.checkpoint_id, incomplete = 0`);
  const cancelWaiting = db.prepare(`UPDATE queue SET status = 'done', payload = NULL, finished = ?
    WHERE pr_key = ? AND status = 'queued'`);
  const runningForPr = db.prepare("SELECT id FROM queue WHERE pr_key = ? AND status = 'running'");
  const markIncomplete = db.prepare('UPDATE review_heads SET incomplete = ? WHERE pr_key = ? AND task_id = ?');
  const getPart = db.prepare('SELECT result FROM review_parts WHERE operation = ? AND part_key = ?');
  const savePart = db.prepare('INSERT OR REPLACE INTO review_parts VALUES (?, ?, ?, ?)');
  const controllers = new Map();
  const knownHead = (job) => head.get(reviewPrKey(job))?.head_sha === job.headSha;
  const requeue = db.prepare(`UPDATE queue SET status = 'queued', due = ?, defer_reason = ?,
    attempts = attempts + ? WHERE id = ?`);
  const bump = db.prepare(`INSERT INTO counters VALUES (?, 1)
    ON CONFLICT(name) DO UPDATE SET value = value + 1`);
  const bumpAuthor = db.prepare(`INSERT INTO author_verdicts VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(author) DO UPDATE SET approved = approved + excluded.approved,
      changes_requested = changes_requested + excluded.changes_requested, updated = excluded.updated`);
  const readAuthors = db.prepare('SELECT author, approved, changes_requested, started FROM author_verdicts WHERE updated >= ?');
  const pruneAuthors = db.prepare('DELETE FROM author_verdicts WHERE updated < ?');
  const getPause = db.prepare('SELECT until, failures FROM rate_pause WHERE scope = ?');
  const savePause = db.prepare(`INSERT INTO rate_pause VALUES (?, ?, ?)
    ON CONFLICT(scope) DO UPDATE SET until = excluded.until, failures = excluded.failures`);
  const clearPause = db.prepare('DELETE FROM rate_pause WHERE scope = ? AND until = ?');
  const getPublication = db.prepare('SELECT * FROM publications WHERE operation = ?');
  const startPublication = db.prepare('INSERT INTO publications (operation, start, followups) VALUES (?, ?, ?) ON CONFLICT(operation) DO UPDATE SET start = excluded.start, followups = excluded.followups WHERE review_key IS NULL');
  const completePublication = db.prepare('UPDATE OR IGNORE publications SET review_key = ?, verdict = ? WHERE operation = ? AND review_key IS NULL');
  const snapshot = db.prepare(`
    SELECT count(DISTINCT repo || '#' || value) AS total,
      count(DISTINCT CASE WHEN defer_reason = 'rate_limit' THEN repo || '#' || value END) AS rate_limited,
      count(DISTINCT CASE WHEN defer_reason = 'llm_balance' THEN repo || '#' || value END) AS llm_balance
    FROM queue, json_each(queue.prs) WHERE status = 'queued'
  `);

  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function recordJob(job, id, prKey = null, dedupKey = null) {
    insert.run(id, job.repo, JSON.stringify(job.prs), JSON.stringify(job), prKey, dedupKey, now());
  }

  function admit(job, expected, superseded) {
    const prKey = reviewPrKey(job);
    const current = head.get(prKey);
    if (expected !== undefined && expected !== (current?.task_id ?? null)) return 'changed';
    if (current?.head_sha === job.headSha
      && (!job.commentId || ['queued', 'running'].includes(current.status))) return 'duplicate';
    const id = job.commentId ? 'command:' + keyOf([prKey, job.commentId]) : randomUUID();
    if (known.get(id)) return 'duplicate';

    const checkpointId = current?.head_sha === job.headSha && current.incomplete ? current.checkpoint_id : id;
    cancelWaiting.run(now(), prKey);
    recordJob({ ...job, prKey, checkpointId }, id, prKey);
    saveHead.run(prKey, job.headSha, id, checkpointId);
    for (const running of runningForPr.all(prKey)) superseded.push(running.id);
    return 'accepted';
  }

  function resolve(jobs, eventId) {
    const superseded = [];
    const outcomes = transaction(() => {
      const values = jobs.map((job) => admit(job, job.expectedTask, superseded));
      if (eventId && !values.includes('changed')) finish.run(now(), eventId);
      return values;
    });
    for (const id of superseded) controllers.get(id)?.abort(new Error('Review superseded'));
    return outcomes;
  }

  function acceptEvent(job) {
    if (known.get(job.id)) return 'duplicate';
    const sha = job.payload?.pull_request?.head?.sha ?? job.payload?.workflow_run?.head_sha;
    const candidates = sha ? job.prs.map((prNumber) => ({ repo: job.repo, prNumber, headSha: sha })) : [];
    if (candidates.length && candidates.every(knownHead)) return 'duplicate';
    const used = queued.get().n;
    const canReplace = candidates.some((candidate) => head.get(reviewPrKey(candidate)));
    if (used >= maxQueued + Number(canReplace)) return 'full';
    recordJob(job, job.id);
    return 'accepted';
  }

  return {
    accept(job) { return acceptEvent(job) !== 'full'; },
    acceptEvent,
    knownHead,
    claim({ transportOnly = false } = {}) {
      const row = claim.get(now(), Number(transportOnly));
      if (!row) return;
      const job = { ...JSON.parse(row.payload), id: row.id, durable: true };
      if (job.prNumber) {
        const controller = new AbortController();
        controllers.set(row.id, controller);
        job.signal = controller.signal;
      }
      return { job, attempt: row.attempts };
    },
    current(job) { return head.get(reviewPrKey(job))?.task_id ?? null; },
    replace(id, jobs) { return resolve(jobs, id); },
    finish(id) {
      controllers.delete(id);
      finish.run(now(), id);
    },
    retry(id, { until, reason = null, rateLimited = false, preserveAttempt = false }) {
      const cancelled = controllers.get(id)?.signal.aborted;
      controllers.delete(id);
      if (cancelled) return finish.run(now(), id);
      requeue.run(until, rateLimited ? 'rate_limit' : reason, preserveAttempt ? 0 : 1, id);
    },
    markIncomplete(job, incomplete) { markIncomplete.run(Number(incomplete), reviewPrKey(job), job.id); },
    part(job, key) {
      const row = getPart.get(job.checkpointId ?? job.id, key);
      return row && JSON.parse(row.result);
    },
    savePart(job, key, result) {
      if (!job.signal?.aborted) savePart.run(job.checkpointId ?? job.id, key, JSON.stringify(result), now());
    },
    pause(scope) { return getPause.get(scope); },
    record403(rateLimited) { bump.run(rateLimited ? 'rate_limit' : 'other'); },
    defer(scope, until, delay) {
      return transaction(() => {
        const previous = getPause.get(scope);
        const next = Math.max(previous?.until ?? 0, reviewDelay(previous?.failures ?? 0, now(), until, jitter, delay));
        savePause.run(scope, next, (previous?.failures ?? 0) + 1);
        return next;
      });
    },
    clearPause(scope, expectedUntil) { clearPause.run(scope, expectedUntil); },
    publication(id) { return getPublication.get(id); },
    beginPublication(id, followups) { startPublication.run(id, now(), JSON.stringify(followups)); },
    published(id, reviewKey, verdict) {
      transaction(() => {
        const updated = completePublication.run(reviewKey, verdict, id);
        if (!updated.changes || !['APPROVED', 'CHANGES_REQUESTED'].includes(verdict)) return;
        bump.run(verdict);
        const publication = getPublication.get(id);
        const { author } = JSON.parse(publication.followups ?? '{}');
        if (typeof author !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,38})$/.test(author)) return;
        const time = now();
        pruneAuthors.run(time - RETENTION);
        bumpAuthor.run(author, Number(verdict === 'APPROVED'), Number(verdict === 'CHANGES_REQUESTED'), publication.start, time);
      });
    },
    metrics() {
      const counters = Object.fromEntries(db.prepare('SELECT * FROM counters').all().map(({ name, value }) => [name, value]));
      return { ...snapshot.get(), counters, authors: readAuthors.all(now() - RETENTION) };
    },
    prune() {
      const cutoff = now() - RETENTION;
      pruneAuthors.run(cutoff);
      db.prepare("DELETE FROM queue WHERE status = 'done' AND finished < ?").run(cutoff);
      db.prepare('DELETE FROM publications WHERE start < ? AND NOT EXISTS (SELECT 1 FROM queue WHERE id = operation)').run(cutoff);
      db.prepare(`DELETE FROM review_parts WHERE saved < ? AND NOT EXISTS (
        SELECT 1 FROM queue WHERE status <> 'done' AND (id = operation OR json_extract(payload, '$.checkpointId') = operation)
      )`).run(cutoff);
    },
    close() { db.close(); lock.close(); },
  };
}
