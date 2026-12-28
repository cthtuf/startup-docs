import { isBotUser } from './forge/common.mjs';
import { reviewSignal } from './review-execution.mjs';

const RECONCILE_DELAY = 30_000;
const STATES = { APPROVE: 'APPROVED', REQUEST_CHANGES: 'CHANGES_REQUESTED', COMMENT: 'COMMENTED' };

export class ReviewDeferred extends Error {
  constructor(until, reason = null) {
    super('Review deferred');
    this.until = until;
    this.deferred = true;
    this.deferReason = reason;
  }
}

export function createReviewPublication({ queue, id, forge, token, rc, full, prNumber, headSha, now = Date.now }) {
  const marker = `<!-- watcher-review:${id} -->`;
  const save = (review, state) => {
    if (review?.id == null) throw new ReviewDeferred(now() + RECONCILE_DELAY);
    queue.published(id, `${forge.kind}:${full.toLowerCase()}#${prNumber}/${review.id}`, state);
  };

  async function activeHead() {
    const pr = await forge.getPull(token, full, prNumber);
    return pr?.state === 'open' && !pr.draft && pr.head?.sha === headSha ? pr : null;
  }

  async function followUp({ review_key, followups }) {
    if (!review_key) return false;
    if (!await activeHead()) return true;
    const { reviewers, check } = JSON.parse(followups);
    if (reviewers?.length) await forge.requestReviewers(token, full, prNumber, reviewers);
    if (check) await forge.createCheckRun(token, full, { ...check, headSha });
    return true;
  }

  async function recover() {
    const prior = queue.publication(id);
    if (!prior) return false;
    if (prior.review_key) return followUp(prior);
    const matches = (review) => review.commit_id === headSha
      && isBotUser(review.user?.type, review.user?.login, rc.botLogin)
      && review.body?.startsWith(`${marker}\n\n`);
    // Read all pages where supported. A failed read must not turn into an absent review.
    let found;
    try {
      found = forge.findReview
        ? await forge.findReview(token, full, prNumber, matches)
        : (await forge.listReviews(token, full, prNumber)).find(matches);
    } catch (error) {
      if (error.rateLimited || error.status === 403) throw error;
      throw new ReviewDeferred(now() + RECONCILE_DELAY);
    }
    if (found) {
      save(found, found.state);
      return followUp(queue.publication(id));
    }
    if (now() < prior.start + RECONCILE_DELAY) throw new ReviewDeferred(prior.start + RECONCILE_DELAY);
    return false;
  }

  return {
    recover,
    async publish({ request, check, reviewers }) {
      const pr = await activeHead();
      if (!pr) return false;
      const author = forge.kind === 'github' && typeof pr.user?.login === 'string'
        ? pr.user.login.toLowerCase()
        : undefined;
      // Retain only identifiers and the check conclusion. Generated review text stays on the forge.
      const safeCheck = check && { name: check.name, conclusion: check.conclusion, title: check.title, summary: check.title };
      queue.beginPublication(id, { check: safeCheck, reviewers, author });
      reviewSignal()?.throwIfAborted();
      const review = await forge.createReview(token, full, prNumber, { ...request, body: `${marker}\n\n${request.body}` });
      save(review, STATES[request.event]);
      return followUp(queue.publication(id));
    },
  };
}
