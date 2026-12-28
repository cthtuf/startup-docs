// A single conservative pause for the bot's GitHub App traffic, including sweep and installation-token requests.
// The instance works across one organization, so all its repositories share this gate.
const SCOPE = 'github-app';
let queue = null;
let probing = false;

export function configureGitHubRateGate(store) {
  queue = store;
}

export class GitHubApiError extends Error {
  constructor(status, { until = 0, rateLimited = false } = {}) {
    super(`GitHub API -> ${status}${rateLimited ? ' (rate limited)' : ''}`);
    this.status = status;
    this.rateLimited = rateLimited;
    this.until = until;
  }
}

export function classifyGitHubLimit(status, headers, message, now = Date.now()) {
  if (status !== 403 && status !== 429) return null;
  const retryAfter = headers?.get?.('retry-after');
  const remaining = headers?.get?.('x-ratelimit-remaining');
  const reset = Number(headers?.get?.('x-ratelimit-reset')) * 1000;
  const retry = retryAfter && /^\d+$/.test(retryAfter)
    ? now + Number(retryAfter) * 1000
    : (retryAfter ? Date.parse(retryAfter) : 0);
  const rateLimited = status === 429 || remaining === '0' || Boolean(retryAfter)
    || /rate limit|abuse detection/i.test(message);
  if (!rateLimited) return null;
  return { until: Math.max(remaining === '0' && Number.isFinite(reset) ? reset : 0, Number.isFinite(retry) ? retry : 0) };
}

export async function githubRequest(url, init) {
  const now = Date.now();
  const pause = queue?.pause(SCOPE);
  if (pause && (pause.until > now || probing)) {
    throw new GitHubApiError(429, { until: Math.max(pause.until, now + 2_000), rateLimited: true });
  }
  if (pause) probing = true;

  try {
    const response = await fetch(url, init);
    if (response.status !== 403 && response.status !== 429) {
      if (pause) {
        if (response.status < 500) queue.clearPause(SCOPE, pause.until);
        else queue.defer(SCOPE, 0);
      }
      return response;
    }

    const message = String(await response.text?.().catch(() => '') ?? '').slice(0, 4096);
    const limit = classifyGitHubLimit(response.status, response.headers, message, Date.now());
    if (response.status === 403) queue?.record403(Boolean(limit));
    if (!limit) {
      if (pause) queue.clearPause(SCOPE, pause.until);
      throw new GitHubApiError(response.status);
    }

    const until = queue?.defer(SCOPE, limit.until) ?? limit.until;
    throw new GitHubApiError(response.status, { until, rateLimited: true });
  } catch (error) {
    if (pause && !(error instanceof GitHubApiError)) queue.defer(SCOPE, 0);
    throw error;
  } finally {
    if (pause) probing = false;
  }
}
