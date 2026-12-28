// GitHub forge provider: REST api.github.com, GitHub App installation token (App JWT RS256 → installation token),
// Actions variables as repo settings, webhook signature X-Hub-Signature-256. This is the former code of
// core.mjs / github-app.mjs / repo-settings.mjs moved without behaviour changes: the same paths, headers and retries.
// The bot core calls these functions through the provider object (createGithubForge); signatures are (token, full, …).

import crypto from 'node:crypto';
import { brand } from '../config.mjs';
import { resolveRepoMeta, sameOrg, DEFAULT_VAR_PREFIX } from '../repo-settings.mjs';
import { verifyHmac } from './common.mjs';
import { githubRequest, GitHubApiError } from './github-rate.mjs';

const API = 'https://api.github.com';
const WEB = 'https://github.com';
const ghHeaders = (token) => ({
  Authorization: `Bearer ${token}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': brand().userAgent,
});

export async function gh(token, path, init = {}) {
  const r = await githubRequest(`${API}${path}`, { ...init, headers: { ...ghHeaders(token), ...(init.headers || {}) } });
  if (r.status === 404) return null;
  if (!r.ok) throw new GitHubApiError(r.status);
  if (r.status === 204) return {};
  return r.json();
}

// --- App auth: JWT → installation token ---------------------------------------------------------------------

function b64url(input) {
  return Buffer.from(input).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

// App JWT, valid ~9 min. iss = App ID. iat backdated 60s for clock skew.
export function appJwt(appId, privateKeyPem) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(appId) }));
  const data = `${header}.${payload}`;
  const sig = crypto.createSign('RSA-SHA256').update(data).sign(privateKeyPem);
  return `${data}.${b64url(sig)}`;
}

async function ghApp(jwt, path, init = {}) {
  const r = await githubRequest(`${API}${path}`, { ...init, headers: { ...ghHeaders(jwt), ...(init.headers || {}) } });
  if (!r.ok) throw new GitHubApiError(r.status);
  return r.json();
}

// Resolve the installation that covers `ownerRepo`, then mint a token for it.
export async function installationToken(appId, privateKeyPem, ownerRepo) {
  const jwt = appJwt(appId, privateKeyPem);
  const [owner, repo] = ownerRepo.split('/');
  const inst = await ghApp(jwt, `/repos/${owner}/${repo}/installation`);
  const tok = await ghApp(jwt, `/app/installations/${inst.id}/access_tokens`, { method: 'POST' });
  return tok.token;
}

// --- Repo / commits / contents ------------------------------------------------------------------------------

export async function defaultBranch(token, full) {
  const meta = await gh(token, `/repos/${full}`);
  return meta.default_branch;
}
export async function latestSha(token, full, branch) {
  const c = await gh(token, `/repos/${full}/commits/${encodeURIComponent(branch)}`);
  return c.sha;
}
export async function compare(token, full, base, head) {
  return gh(token, `/repos/${full}/compare/${base}...${head}`);
}
// Git size of the repo in KB (history-inclusive — a conservative over-estimate of the depth-1 footprint).
export async function repoSizeKB(token, full) {
  const m = await gh(token, `/repos/${full}`);
  return m?.size ?? 0;
}
// Raw contents API answer: a file ({content, sha}) or a directory listing ([{type, name, path}]); 404 → null.
export async function getContents(token, full, path, ref) {
  return gh(token, `/repos/${full}/contents/${encodeURI(path)}?ref=${encodeURIComponent(ref)}`);
}
export async function fileContent(token, full, path, ref) {
  const r = await getContents(token, full, path, ref);
  return r && r.content ? Buffer.from(r.content, 'base64').toString('utf8') : null;
}
export async function readme(token, full, ref) {
  const rd = await gh(token, `/repos/${full}/readme?ref=${encodeURIComponent(ref)}`);
  return rd && rd.content ? Buffer.from(rd.content, 'base64').toString('utf8') : '';
}
// Blob paths of the branch tree (recursive) — for the API baseline when cloning is off.
export async function treePaths(token, full, branch) {
  const br = await gh(token, `/repos/${full}/branches/${encodeURIComponent(branch)}`);
  const treeSha = br?.commit?.commit?.tree?.sha;
  const tr = treeSha ? await gh(token, `/repos/${full}/git/trees/${treeSha}?recursive=1`) : null;
  return (tr?.tree || []).filter((t) => t.type === 'blob').map((t) => t.path);
}

export async function ensureBranch(token, repo, branch, baseBranch) {
  const ref = await gh(token, `/repos/${repo}/git/ref/heads/${encodeURIComponent(branch)}`);
  if (ref) return;
  const baseRef = await gh(token, `/repos/${repo}/git/ref/heads/${encodeURIComponent(baseBranch)}`);
  await gh(token, `/repos/${repo}/git/refs`, {
    method: 'POST',
    body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: baseRef.object.sha }),
  });
}
export async function compareAndSetFile(token, repo, branch, path, version, content) {
  try {
    await gh(token, '/repos/' + repo + '/contents/' + encodeURI(path), {
      method: 'PUT',
      body: JSON.stringify({ message: 'Update review state [skip ci]', branch,
        content: Buffer.from(content).toString('base64'), ...(version ? { sha: version } : {}) }),
    });
    return true;
  } catch (error) {
    if (error.status === 409 || error.status === 422) return false;
    throw error;
  }
}

export async function putFile(token, repo, branch, path, contentStr, message) {
  const apiPath = `/repos/${repo}/contents/${encodeURI(path)}`;
  const refQuery = `?ref=${encodeURIComponent(branch)}`;
  const send = (sha) => {
    const body = { message, branch, content: Buffer.from(contentStr).toString('base64') };
    if (sha) body.sha = sha;
    return gh(token, apiPath, { method: 'PUT', body: JSON.stringify(body) });
  };
  const existing = await gh(token, `${apiPath}${refQuery}`);
  try {
    await send(existing && existing.sha);
  } catch (e) {
    // Read-after-create race: a freshly created branch isn't yet visible to the contents
    // read, so the GET above 404'd (→ null → no sha), but the file DOES exist on the branch
    // → GitHub answers the PUT with 422 "sha wasn't supplied". The write path is consistent,
    // so re-fetch the sha and retry once.
    if (!/->\s*422\b/.test(e.message) || !/sha/i.test(e.message)) throw e;
    const fresh = await gh(token, `${apiPath}${refQuery}`);
    if (!fresh || !fresh.sha) throw e;
    await send(fresh.sha);
  }
}

// --- Review claim (dedup) on the state branch ---------------------------------------------------------------

const REVIEW_CLAIM_DIR = 'bot/.review-claims';
const reviewClaimPath = (dedupKey) => `${REVIEW_CLAIM_DIR}/${dedupKey.replace(/[^A-Za-z0-9._-]/g, '_')}.json`;

// Atomic review-dedup claim on the state branch (git contents CAS). alreadyReviewed is a check-then-act read
// of GitHub's eventually-consistent review list ~100s BEFORE a review posts (the LLM call sits between), so
// two triggers for ONE head SHA (pull_request + workflow_run) each pass the read and BOTH post — the
// double-review bug. claimReview takes (repo,pr,sha) FIRST: a create-only contents PUT (no sha) answers 201
// for the single winner and 422 for any later contender. A crashed review leaves a stale claim; one older
// than staleMs is taken over (conditional PUT on its blob sha) so the SHA can still be reviewed. staleMs
// defaults above the container execution_timeout (600s) so an ACTIVE review is never stolen mid-flight.
// Returns true = proceed, false = another trigger owns this SHA (skip). nowMs is injectable for tests.
export async function claimReview(token, cfg, dedupKey, { staleMs = 900000, nowMs } = {}) {
  const apiPath = `/repos/${cfg.stateRepo}/contents/${encodeURI(reviewClaimPath(dedupKey))}`;
  const now = nowMs ?? Date.now();
  const body = (sha) => JSON.stringify({
    message: `chore(doc-bot): claim review ${dedupKey} [skip ci]`,
    branch: cfg.stateBranch,
    content: Buffer.from(JSON.stringify({ key: dedupKey, ts: now })).toString('base64'),
    ...(sha ? { sha } : {}),
  });
  const put = (payload) => githubRequest(`${API}${apiPath}`, {
    method: 'PUT',
    headers: { ...ghHeaders(token), 'Content-Type': 'application/json' },
    body: payload,
  });
  const created = await put(body()); // create-only: no sha → 201 if the file is new, 422 if it already exists
  if (created.status === 201) return true;
  if (created.status !== 422) throw new GitHubApiError(created.status);
  // 422: a claim already exists. Take it over ONLY if stale (a prior run crashed after claiming, before posting).
  const existing = await gh(token, `${apiPath}?ref=${encodeURIComponent(cfg.stateBranch)}`);
  if (!existing?.sha) return false; // vanished between PUT and GET → treat as actively held (safe: skip)
  let ts = 0;
  try {
    ts = JSON.parse(Buffer.from(existing.content || '', 'base64').toString('utf8')).ts || 0;
  } catch {
    /* unreadable claim → ts=0 → treated as stale below */
  }
  if (now - ts < staleMs) return false; // fresh claim → another instance is actively reviewing this SHA
  const taken = await put(body(existing.sha)); // stale → overwrite (CAS on the current blob sha)
  if (taken.status === 200 || taken.status === 201) return true;
  if (taken.status === 409 || taken.status === 422) return false; // lost the takeover race to another instance
  throw new GitHubApiError(taken.status);
}

// Best-effort release of a review claim after the review posts, so the claims dir stays near-empty. A failed
// release is ignored — claimReview's stale-takeover backstops an orphaned claim.
export async function releaseReview(token, cfg, dedupKey) {
  const apiPath = `/repos/${cfg.stateRepo}/contents/${encodeURI(reviewClaimPath(dedupKey))}`;
  try {
    const existing = await gh(token, `${apiPath}?ref=${encodeURIComponent(cfg.stateBranch)}`);
    if (existing?.sha) {
      await gh(token, apiPath, {
        method: 'DELETE',
        body: JSON.stringify({ message: `chore(doc-bot): release review claim ${dedupKey} [skip ci]`, branch: cfg.stateBranch, sha: existing.sha }),
      });
    }
  } catch {
    /* best-effort: a stale claim is reclaimed by claimReview's staleMs takeover */
  }
}

// --- Card PR ------------------------------------------------------------------------------------------------

export async function ensurePR(token, repo, head, base, title, body) {
  const owner = repo.split('/')[0];
  const open = await gh(token, `/repos/${repo}/pulls?head=${owner}:${encodeURIComponent(head)}&base=${base}&state=open`);
  if (open && open.length) {
    await gh(token, `/repos/${repo}/pulls/${open[0].number}`, { method: 'PATCH', body: JSON.stringify({ body }) });
    return { number: open[0].number, url: open[0].html_url };
  }
  const pr = await gh(token, `/repos/${repo}/pulls`, { method: 'POST', body: JSON.stringify({ title, head, base, body }) });
  return { number: pr.number, url: pr.html_url };
}
// Card PRs only touch the managed README/CLAUDE.md blocks and nobody reads them — merge right away.
// Needs the App in the bypass list of the org ruleset (required review); without it GitHub answers
// 405 and the PR simply stays open for a human, as before. The branch is deleted after the merge so
// the next sync starts from fresh base and never conflicts with a stale doc-bot/card.
export async function mergeCardPR(token, repo, prNumber, branch, method = 'merge') {
  try {
    await gh(token, `/repos/${repo}/pulls/${prNumber}/merge`, { method: 'PUT', body: JSON.stringify({ merge_method: method }) });
  } catch (e) {
    console.warn(`mergeCardPR(${repo}#${prNumber}) skipped: ${e.message}`);
    return false;
  }
  try {
    await gh(token, `/repos/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, { method: 'DELETE' });
  } catch (e) {
    console.warn(`mergeCardPR: branch ${branch} not deleted: ${e.message}`);
  }
  return true;
}
export async function requestReviewer(token, repo, prNumber, login) {
  if (!login || login.endsWith('[bot]')) return false;
  try {
    await gh(token, `/repos/${repo}/pulls/${prNumber}/requested_reviewers`, {
      method: 'POST',
      body: JSON.stringify({ reviewers: [login] }),
    });
    return true;
  } catch (e) {
    console.warn(`requestReviewer(${login}) skipped: ${e.message}`);
    return false;
  }
}
export async function commitComment(token, full, sha, body) {
  try {
    await gh(token, `/repos/${full}/commits/${sha}/comments`, { method: 'POST', body: JSON.stringify({ body }) });
    return true;
  } catch (e) {
    console.warn(`commitComment skipped: ${e.message}`);
    return false;
  }
}

// --- Pull-request review helpers ----------------------------------------------------------------------------

// A PR's changed files (paginated; capped so a huge PR can't blow memory/time in the tiny container).
export async function listPullFiles(token, full, prNumber, maxPages = 10) {
  const files = [];
  for (let page = 1; page <= maxPages; page++) {
    const batch = await gh(token, `/repos/${full}/pulls/${prNumber}/files?per_page=100&page=${page}`);
    if (!batch || !batch.length) break;
    files.push(...batch);
    if (batch.length < 100) break;
  }
  return files;
}
export async function getPull(token, full, prNumber) {
  return gh(token, `/repos/${full}/pulls/${prNumber}`);
}
// The commit itself without the diff (git data API): only the parents are needed — for the "only a base merge" check.
// GET /commits/{sha} would also pull the merge's files, and a merge of a fresh base can have hundreds.
export async function getCommit(token, full, sha) {
  return gh(token, `/repos/${full}/git/commits/${encodeURIComponent(sha)}`);
}
// A comment in the PR conversation (issue comment) — "review not done, the LLM is unavailable".
export async function getIssueComment(token, full, id) {
  return gh(token, `/repos/${full}/issues/comments/${id}`);
}

export async function createIssueComment(token, full, prNumber, body) {
  return gh(token, `/repos/${full}/issues/${prNumber}/comments`, { method: 'POST', body: JSON.stringify({ body }) });
}
export async function addCommentReaction(token, full, commentId, content) {
  return gh(token, `/repos/${full}/issues/comments/${commentId}/reactions`, { method: 'POST', body: JSON.stringify({ content }) });
}
// Open PRs whose head is `sha` — the fork fallback when a run payload's pull_requests[] comes back empty.
export async function openPullsForSha(token, full, sha) {
  const pulls = await gh(token, `/repos/${full}/commits/${encodeURIComponent(sha)}/pulls`);
  return (pulls || []).filter((p) => p.state === 'open');
}
// Open PRs of a repo (the sweep walks them). One page of 100 is enough for one repo.
export async function listOpenPulls(token, full) {
  return (await gh(token, `/repos/${full}/pulls?state=open&per_page=100`)) || [];
}
export async function listReviews(token, full, prNumber) {
  return (await gh(token, `/repos/${full}/pulls/${prNumber}/reviews?per_page=100`)) || [];
}
// Top-level PR conversation comments (issue comments) — for the prior-review/thread grounding of every review.
export async function findReview(token, full, prNumber, matches) {
  for (let page = 1; ; page++) {
    const reviews = await gh(token, `/repos/${full}/pulls/${prNumber}/reviews?per_page=100&page=${page}`);
    if (!reviews) throw new GitHubApiError(404);
    const found = reviews.find(matches);
    if (found || reviews.length < 100) return found;
  }
}
export async function listIssueComments(token, full, prNumber) {
  return (await gh(token, `/repos/${full}/issues/${prNumber}/comments?per_page=100`)) || [];
}
// Inline review comments (the bot's findings + the humans' replies under them) — same thread grounding.
export async function listReviewComments(token, full, prNumber) {
  return (await gh(token, `/repos/${full}/pulls/${prNumber}/comments?per_page=100`)) || [];
}
// Submit a PR review in ONE call (event + summary + inline comments). If an inline anchor is rejected
// (a line not in the diff → 422), re-post the verdict + summary WITHOUT inline comments, so one bad
// anchor can't drop the whole review.
export async function createReview(token, full, prNumber, { event, body, comments, commitId }) {
  const payload = { event, body: body || '' };
  if (commitId) payload.commit_id = commitId;
  if (comments && comments.length) payload.comments = comments;
  try {
    return await gh(token, `/repos/${full}/pulls/${prNumber}/reviews`, { method: 'POST', body: JSON.stringify(payload) });
  } catch (e) {
    if (!payload.comments || e.status !== 422) throw e;
    delete payload.comments;
    return gh(token, `/repos/${full}/pulls/${prNumber}/reviews`, { method: 'POST', body: JSON.stringify(payload) });
  }
}
// Report the review verdict as a check-run (the Hybrid required-check, e.g. `docs-review`). Needs the
// App's Checks:write; NON-FATAL if it's missing (dark launch), so the review itself still posts.
export async function createCheckRun(token, full, { name, headSha, conclusion, title, summary }) {
  try {
    await gh(token, `/repos/${full}/check-runs`, {
      method: 'POST',
      body: JSON.stringify({ name, head_sha: headSha, status: 'completed', conclusion, output: { title, summary } }),
    });
    return true;
  } catch (e) {
    if (e.rateLimited) throw e;
    console.warn(`createCheckRun(${name}) skipped: ${e.message}`);
    return false;
  }
}
export async function requestReviewers(token, full, prNumber, logins) {
  const reviewers = (logins || []).filter((l) => l && !l.endsWith('[bot]'));
  if (!reviewers.length) return false;
  try {
    await gh(token, `/repos/${full}/pulls/${prNumber}/requested_reviewers`, { method: 'POST', body: JSON.stringify({ reviewers }) });
    return true;
  } catch (e) {
    if (e.rateLimited) throw e;
    console.warn(`requestReviewers skipped: ${e.message}`);
    return false;
  }
}

// --- Settings: GitHub Actions variables <prefix>* (repo → org → config.json) --------------------------------

// GET a paginated variables list → { NAME: value }. 404 = none. 401/403 = no access (App permission
// "Variables: Read" missing or not yet approved) → empty + a warning, so a permission slip degrades to the
// config defaults instead of stopping the bot org-wide. Anything else (5xx, network) THROWS → the queue
// redelivers, like every other transient GitHub failure.
async function listVars(token, path, warnings) {
  const out = {};
  for (let page = 1; page <= 10; page++) {
    let r;
    try {
      r = await gh(token, `${path}?per_page=30&page=${page}`);
    } catch (e) {
      const status = e.status;
      if (e.rateLimited) throw e;
      if (status === 401 || status === 403) {
        warnings.push(`${path}: ${status} — variables unreadable, using defaults`);
        return out;
      }
      throw e;
    }
    const vars = r?.variables || [];
    for (const v of vars) out[v.name] = v.value;
    if (vars.length < 30) break;
  }
  return out;
}

// Settings for ONE repo: two GitHub calls (repo variables + org variables shared with the repo).
export async function loadRepoMeta(token, cfg, repoName) {
  const full = `${cfg.org}/${repoName}`;
  const warnings = [];
  const [repoVars, orgVars] = await Promise.all([
    listVars(token, `/repos/${full}/actions/variables`, warnings),
    listVars(token, `/repos/${full}/actions/organization-variables`, warnings),
  ]);
  const res = resolveRepoMeta({ repoVars, orgVars, prefix: cfg.vars?.prefix || DEFAULT_VAR_PREFIX, fallbackPrefixes: cfg.vars?.fallbackPrefixes });
  return { ...res, warnings: [...warnings, ...res.warnings] };
}

// Every non-archived repo of cfg.org the App's installation can see — what reconcile/effective walk now that
// there is no repo list. The installation is org-wide ("all repositories"), so this is the whole org.
export async function listOrgRepos(token, cfg) {
  const names = [];
  for (let page = 1; page <= 20; page++) {
    const r = await gh(token, `/installation/repositories?per_page=100&page=${page}`);
    const repos = r?.repositories || [];
    for (const x of repos) {
      if (x.archived || x.disabled || !sameOrg(x.owner?.login, cfg.org)) continue;
      names.push(x.name);
    }
    if (repos.length < 100) break;
  }
  return names.sort((a, b) => a.localeCompare(b));
}

// The organization's merged PRs for a window — for the digest only (GitHub search). The digest module is loaded lazily:
// it imports this file itself.
async function listMergedPulls(token, org, win) {
  const { searchMerged } = await import('../digest-collect.mjs');
  return searchMerged(token, org, win);
}

// --- Provider object ----------------------------------------------------------------------------------------

// Basic-auth header GitHub accepts for App installation tokens (and user/OAuth tokens):
// base64("x-access-token:<token>"). Configured per-host so it is not sent across a redirect.
function cloneAuth(token) {
  if (!token) return [];
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return ['-c', `http.${WEB}/.extraheader=AUTHORIZATION: basic ${basic}`];
}

function webUrl(kind, full, arg, path = '') {
  if (kind === 'pull') return `${WEB}/${full}/pull/${arg}`;
  if (kind === 'blob') return `${WEB}/${full}/blob/${arg}/${path}`;
  return `${WEB}/${full}`;
}

const API_METHODS = {
  defaultBranch, latestSha, compare, repoSizeKB, getContents, fileContent, readme, treePaths,
  ensureBranch, putFile, compareAndSetFile, claimReview, releaseReview, ensurePR, mergeCardPR, requestReviewer, commitComment,
  listPullFiles, getPull, getCommit, getIssueComment, createIssueComment, addCommentReaction, openPullsForSha, listOpenPulls,
  listReviews, findReview, listIssueComments, listReviewComments, createReview, createCheckRun, requestReviewers,
  loadRepoMeta, listOrgRepos, listMergedPulls,
};

// appId/appKey — the App, as for the bot; staticToken (GH_TOKEN) — for scripts in GitHub Actions (reconcile, digest).
export function createGithubForge({ appId, appKey, staticToken = null, webhookSecret = null } = {}) {
  return {
    kind: 'github',
    ...API_METHODS,
    isPrivateRepository: async (token, repo) => (await gh(token, '/repos/' + repo))?.private === true,
    // A base merge is checked with compare (three dots, with patch) — GitHub has it.
    supports: { baseMerge: true },
    webhook: { eventHeader: 'x-github-event', deliveryHeader: 'x-github-delivery', signatureHeader: 'x-hub-signature-256' },
    tokenFor: (repo) => (staticToken ? Promise.resolve(staticToken) : installationToken(appId, appKey, repo)),
    verifySignature: (sig, raw) => verifyHmac(webhookSecret, raw, sig, 'sha256='),
    // GitHub events already have the shape the core expects.
    normalizeEvent: (event, payload) => ({ event, payload }),
    inScope: () => true,
    cloneUrl: (full) => `${WEB}/${full}.git`,
    cloneAuth,
    webUrl,
  };
}
