import { createHash, randomUUID } from 'node:crypto';
import { ReviewDeferred } from './review-publication.mjs';
import { withReviewSignal } from './review-execution.mjs';
import { reviewPrKey } from './review-queue.mjs';

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const DEFER_MS = 30_000;
const STATE_RACES = 5;

// A private forge repository holds scheduling metadata for independent YMQ workers.
// It does not hold prompts or generated review text in Git history.
export function createSharedReviewState({ forge, repo, branch, now = Date.now, leaseMs = 900_000, pollMs = 10_000 }) {
  let verifiedRepo;
  async function tokenForState() {
    const token = await forge.tokenFor(repo);
    verifiedRepo ??= forge.isPrivateRepository(token, repo).then((privateRepo) => {
      if (!privateRepo) throw new Error('Shared review state requires a private repository');
    }).catch((error) => {
      verifiedRepo = null;
      throw error;
    });
    await verifiedRepo;
    return token;
  }

  async function read(token, path) {
    const file = await forge.getContents(token, repo, path, branch);
    return file ? { version: file.sha, value: JSON.parse(Buffer.from(file.content, 'base64').toString()) }
      : { version: null, value: null };
  }

  const save = (token, path, version, value) => forge.compareAndSetFile(token, repo, branch, path, version, JSON.stringify(value));

  async function acquire({ job, path, token, operation, actor }) {
    const sourceToken = await forge.tokenFor(job.full);
    for (let i = 0; i < STATE_RACES; i++) {
      const { version, value } = await read(token, path);
      const pr = await forge.getPull(sourceToken, job.full, job.prNumber);
      if (pr?.state !== 'open' || pr.draft || pr.head?.sha !== job.headSha) return 'stale';

      const sameHead = value?.sha === job.headSha;
      const sameOperation = sameHead && value.operation === operation;
      if (sameOperation && value.done) return 'duplicate';
      if (sameHead && !sameOperation && (!job.commentId || !value.done || job.commentId <= (value.commentId ?? 0))) {
        return 'duplicate';
      }
      const time = now();
      const lease = value?.lease?.expiresAt > time ? value.lease : null;
      if (sameOperation && lease) throw new ReviewDeferred(time + DEFER_MS, 'review_lease');
      const candidate = { sha: job.headSha, operation, commentId: job.commentId, done: false,
        lease: lease ?? { actor, expiresAt: time + leaseMs } };
      if (!await save(token, path, version, candidate)) continue;
      if (lease) throw new ReviewDeferred(time + DEFER_MS, 'review_superseded');
      return 'accepted';
    }
    throw new ReviewDeferred(now() + DEFER_MS, 'review_state_conflict');
  }

  async function release({ token, path, actor, operation, done }) {
    for (let i = 0; i < STATE_RACES; i++) {
      const { version, value } = await read(token, path);
      if (value?.lease?.actor !== actor) return;
      const released = { ...value, lease: null, done: value.operation === operation && done };
      if (await save(token, path, version, released)) return;
    }
    throw new ReviewDeferred(now() + DEFER_MS, 'review_state_conflict');
  }

  async function run(job, { delivery, lastAttempt }, execute) {
    const token = await tokenForState();
    const path = ['bot/.review-heads', digest(reviewPrKey(job)) + '.json'].join('/');
    const operation = digest([job.headSha, job.commentId ?? delivery ?? 'auto']);
    const actor = randomUUID();
    const status = await acquire({ job, path, token, operation, actor });
    if (status !== 'accepted') return { pr: job.prNumber, skipped: status };

    const controller = new AbortController();
    let checking = false;
    let checkError;
    const timer = setInterval(async () => {
      if (checking || controller.signal.aborted) return;
      checking = true;
      try {
        const { value } = await read(token, path);
        if (value?.operation !== operation || value.lease?.actor !== actor) {
          controller.abort(new Error('Review superseded'));
        }
      } catch (error) {
        checkError = error;
        controller.abort(error);
      } finally {
        checking = false;
      }
    }, pollMs);
    timer.unref();
    let done = false;
    try {
      const result = await withReviewSignal(controller.signal, execute);
      controller.signal.throwIfAborted();
      done = true;
      return result;
    } catch (error) {
      if (controller.signal.aborted && !checkError) return { pr: job.prNumber, skipped: 'superseded' };
      done = lastAttempt;
      throw error;
    } finally {
      clearInterval(timer);
      await release({ token, path, actor, operation, done });
    }
  }

  return { run };
}
