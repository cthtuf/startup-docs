import { isLlmBalanceError } from './core.mjs';
import { ReviewDeferred } from './review-publication.mjs';

const BALANCE_DELAY = { initial: 5 * 60_000, maximum: 30 * 60_000 };

export function withLlmBalanceRetry(llm, queue, model, now = Date.now) {
  const scope = `llm-balance:${model}`;
  let probing = false;

  async function run(call) {
    const time = now();
    const pause = queue.pause(scope);
    if (pause && (pause.until > time || probing)) {
      throw new ReviewDeferred(Math.max(pause.until, time + 15_000), 'llm_balance');
    }
    if (pause) probing = true;

    try {
      const result = await call();
      if (pause) queue.clearPause(scope, pause.until);
      return result;
    } catch (error) {
      if (isLlmBalanceError(error)) {
        const until = queue.defer(scope, 0, BALANCE_DELAY);
        console.warn(JSON.stringify({ at: 'review_deferred', status: 402, reason: 'llm_balance' }));
        throw new ReviewDeferred(until, 'llm_balance');
      }
      if (pause) queue.clearPause(scope, pause.until);
      throw error;
    } finally {
      if (pause) probing = false;
    }
  }

  const wrapped = (...args) => run(() => llm(...args));
  if (llm.chat) wrapped.chat = (...args) => run(() => llm.chat(...args));
  return wrapped;
}
