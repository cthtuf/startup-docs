// Forgejo forge provider: REST `<FORGE_URL>/api/v1`, a static token of the bot user (`Authorization: token`),
// webhook signature X-Forgejo-Signature (bare hex). It hands the core objects in the same shape as the GitHub
// provider, so review, cards and prompts are shared. The substantial differences from GitHub are hidden here:
//   • PR files carry no patch — the diff comes from `pulls/{n}.diff`, split per file (parseUnifiedDiff);
//   • reviews: events APPROVED / REQUEST_CHANGES / COMMENT, inline — new_position / old_position without ranges
//     (the last line is taken); the prior thread — via `reviews/{id}/comments`, there is no flat list and no in_reply_to;
//   • branches — POST /branches, files — POST (create) / PUT (update), merge — POST …/merge {Do}, PR by
//     branch — GET /pulls/{base}/{head}; no commit comments and no check runs — a commit status instead;
//   • compare has no patch: the push diff for the card is computed by git over two SHAs (clone.mjs → diffCommits);
//   • the review lock lives in process memory (one replica, Recreate), not as a file in the state branch;
//   • repo settings — bot/settings.json in the state repo (Actions variables are not relied on);
//   • pagination — `limit` (the server caps it at MAX_RESPONSE_ITEMS, usually 50).

import { brand } from '../config.mjs';
import { resolveSettingsFile } from '../repo-settings.mjs';
import { diffCommits } from '../clone.mjs';
import { verifyHmac } from './common.mjs';

const PAGE = 50;
const MAX_PAGES = 20;
const SETTINGS_PATH = 'bot/settings.json';
const STATUS_DESCRIPTION_MAX = 250;

// The core's review event word (as on GitHub) → Forgejo's word; and back for review states.
const REVIEW_EVENT = { APPROVE: 'APPROVED', REQUEST_CHANGES: 'REQUEST_CHANGES', COMMENT: 'COMMENT' };
const REVIEW_STATE = { REQUEST_CHANGES: 'CHANGES_REQUESTED', COMMENT: 'COMMENTED' };
// "Review request" entries and pending drafts in Forgejo's review list are not reviews.
const NOT_A_REVIEW = new Set(['PENDING', 'REQUEST_REVIEW']);
// Check-run conclusion → commit status. On GitHub neutral does not block a required check — here it is success.
const CHECK_STATE = { success: 'success', failure: 'failure', neutral: 'success' };

// --- Parsing .diff --------------------------------------------------------------------------------------------

// A quoted path from a git header (non-ASCII and special characters): "a/\320\277…" → UTF-8. Pure.
export function unquoteGitPath(p) {
  const s = String(p ?? '');
  if (!s.startsWith('"')) return s;
  const bytes = [];
  const body = s.slice(1, -1);
  const esc = { n: 10, t: 9, '"': 34, '\\': 92 };
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== '\\') { bytes.push(...Buffer.from(body[i], 'utf8')); continue; }
    const oct = /^[0-7]{3}/.exec(body.slice(i + 1));
    if (oct) { bytes.push(parseInt(oct[0], 8)); i += 3; continue; }
    bytes.push(esc[body[i + 1]] ?? body.charCodeAt(i + 1));
    i += 1;
  }
  return Buffer.from(bytes).toString('utf8');
}

const stripSide = (p) => unquoteGitPath(p).replace(/^[ab]\//, '');

// Header lines of a diff file: prefix → what it changes in the file description. /dev/null — a side that does not exist.
const HEADER_LINES = [
  ['new file mode', (m) => { m.status = 'added'; }],
  ['deleted file mode', (m) => { m.status = 'removed'; }],
  ['rename from ', (m, v) => { m.status = 'renamed'; m.from = unquoteGitPath(v); }],
  ['rename to ', (m, v) => { m.to = unquoteGitPath(v); }],
  ['--- ', (m, v) => { if (v !== '/dev/null') m.from = stripSide(v); }],
  ['+++ ', (m, v) => { if (v !== '/dev/null') m.to = stripSide(v); }],
];

// The header of one diff file (lines before the first @@) → { filename, previous_filename, status }.
function fileHeader(lines) {
  const head = /^diff --git (\S+|"[^"]+") (\S+|"[^"]+")$/.exec(lines[0]) || [];
  const meta = { from: stripSide(head[1]), to: stripSide(head[2]), status: 'modified' };
  for (const l of lines) {
    const hit = HEADER_LINES.find(([prefix]) => l.startsWith(prefix));
    if (hit) hit[1](meta, l.slice(hit[0].length));
  }
  const filename = meta.status === 'removed' ? meta.from : meta.to;
  return { filename, status: meta.status, ...(meta.status === 'renamed' ? { previous_filename: meta.from } : {}) };
}

// One `diff --git …` block → a file in GitHub's shape: filename, status, additions, deletions, patch (from the first @@;
// a binary file and a pure rename have no patch — as on GitHub).
function parseFileBlock(block) {
  const lines = block.split('\n');
  const at = lines.findIndex((l) => l.startsWith('@@'));
  const header = fileHeader(at < 0 ? lines : lines.slice(0, at));
  if (at < 0) return { ...header, additions: 0, deletions: 0 };
  const body = lines.slice(at);
  while (body.length && body.at(-1) === '') body.pop();
  const count = (c) => body.filter((l) => l[0] === c).length;
  return { ...header, additions: count('+'), deletions: count('-'), patch: body.join('\n') };
}

// Unified diff (output of `pulls/{n}.diff` or `git diff`) → a file list, like GitHub's `pulls/{n}/files`. Pure.
export function parseUnifiedDiff(text) {
  const blocks = String(text || '').split(/^(?=diff --git )/m).filter((b) => b.startsWith('diff --git '));
  return blocks.map(parseFileBlock);
}

// --- Normalizing Forgejo answers to GitHub's shape ------------------------------------------------------------

export const normalizeReview = (r) => ({ ...r, state: REVIEW_STATE[r.state] || r.state });

// Inline review comment: on Forgejo the line is position (new side) or original_position (old side).
export const normalizeReviewComment = (c) => ({
  ...c,
  line: c.position || c.original_position || null,
  side: c.position ? 'RIGHT' : 'LEFT',
});

// The core's inline comment (path, line, side, start_line…) → Forgejo's CreatePullReviewComment. There are no ranges:
// the core's line is the last line of the range, and that is the one taken.
export function toForgejoComment(c) {
  const left = c.side === 'LEFT';
  return { path: c.path, body: c.body || '', new_position: left ? 0 : c.line, old_position: left ? c.line : 0 };
}

// Forgejo webhook → the GitHub shape the core expects: a new PR commit is `synchronized` here, `synchronize` on GitHub.
export function normalizeForgejoEvent(event, payload) {
  if (event === 'pull_request' && payload?.action === 'synchronized') return { event, payload: { ...payload, action: 'synchronize' } };
  return { event, payload };
}

// Review lock in process memory: the same contract as GitHub's claimReview (true — go ahead, false — taken),
// but without the state branch — a Forgejo instance runs one replica. A stuck lock older than staleMs is taken over.
export function createMemoryClaims({ staleMs = 900000, now = Date.now } = {}) {
  const held = new Map();
  return {
    claim(key) {
      const ts = held.get(key);
      if (ts !== undefined && now() - ts < staleMs) return false;
      held.set(key, now());
      return true;
    },
    release(key) {
      held.delete(key);
    },
  };
}

// --- Provider ------------------------------------------------------------------------------------------------

// url — the API address (e.g. from inside the cluster), publicUrl — the address for links shown to humans (the same by default).
export function createForgejoForge({ url, token, webhookSecret, botLogin, publicUrl = null, fetchImpl = (...a) => fetch(...a) }) {
  const base = String(url || '').replace(/\/+$/, '');
  const web = String(publicUrl || base).replace(/\/+$/, '');
  const claims = createMemoryClaims();

  async function call(path, init = {}, as = 'json') {
    const headers = { Authorization: `token ${token}`, Accept: 'application/json', 'User-Agent': brand().userAgent };
    if (init.body) headers['Content-Type'] = 'application/json';
    const r = await fetchImpl(`${base}/api/v1${path}`, { ...init, headers: { ...headers, ...(init.headers || {}) } });
    if (r.status === 404) return null;
    if (!r.ok) throw Object.assign(new Error(`Forgejo API -> ${r.status}`), { status: r.status });
    if (r.status === 204) return {};
    return as === 'text' ? r.text() : r.json();
  }
  const send = (path, method, body) => call(path, { method, body: JSON.stringify(body) });
  const q = (s) => encodeURIComponent(s);

  // All pages of a list (`limit`), at most MAX_PAGES.
  async function pages(path, { required = false } = {}) {
    const out = [];
    const sep = path.includes('?') ? '&' : '?';
    for (let page = 1; page <= MAX_PAGES; page++) {
      const response = await call(`${path}${sep}limit=${PAGE}&page=${page}`);
      if (response == null && required) throw Object.assign(new Error('Forgejo review list unavailable'), { status: 404 });
      const batch = response || [];
      out.push(...batch);
      if (batch.length < PAGE) break;
    }
    return out;
  }

  async function warnOnFail(what, fn) {
    try {
      await fn();
      return true;
    } catch (e) {
      console.warn(`${what} skipped: ${e.message}`);
      return false;
    }
  }

  const getRepo = (_t, full) => call(`/repos/${full}`);
  const getContents = (_t, full, path, ref) => call(`/repos/${full}/contents/${encodeURI(path)}${ref ? `?ref=${q(ref)}` : ''}`);
  async function fileContent(t, full, path, ref) {
    const r = await getContents(t, full, path, ref);
    return r && r.content ? Buffer.from(r.content, 'base64').toString('utf8') : null;
  }
  async function latestSha(_t, full, branch) {
    return (await call(`/repos/${full}/branches/${q(branch)}`))?.commit?.id;
  }
  const setStatus = (_t, full, sha, { state, context, description }) =>
    send(`/repos/${full}/statuses/${sha}`, 'POST', { state, context, description: String(description || '').slice(0, STATUS_DESCRIPTION_MAX) });
  const notBot = (l) => l && !l.endsWith('[bot]') && l !== botLogin;
  const rawReviews = (_t, full, n) => pages(`/repos/${full}/pulls/${n}/reviews`);
  const postReview = (full, n, payload) => send(`/repos/${full}/pulls/${n}/reviews`, 'POST', payload);

  const api = {
    defaultBranch: async (t, full) => (await getRepo(t, full)).default_branch,
    latestSha,
    repoSizeKB: async (t, full) => (await getRepo(t, full))?.size ?? 0,
    getContents,
    fileContent,
    readme: async (t, full, ref) => (await fileContent(t, full, 'README.md', ref)) || '',
    async treePaths(t, full, branch) {
      const sha = await latestSha(t, full, branch);
      const tr = sha ? await call(`/repos/${full}/git/trees/${sha}?recursive=true&per_page=10000`) : null;
      return (tr?.tree || []).filter((x) => x.type === 'blob').map((x) => x.path);
    },

    // Commits from the API (oldest first, as on GitHub), files with patch — from a git diff of the two SHAs.
    async compare(t, full, b, h) {
      const cmp = await call(`/repos/${full}/compare/${b}...${h}`);
      if (!cmp) return null;
      const files = parseUnifiedDiff(await diffCommits({ token: t, full, base: b, head: h, forge: provider }));
      return { commits: [...(cmp.commits || [])].reverse(), files };
    },

    async ensureBranch(_t, repo, branch, baseBranch) {
      if (await call(`/repos/${repo}/branches/${q(branch)}`)) return;
      await send(`/repos/${repo}/branches`, 'POST', { new_branch_name: branch, old_ref_name: baseBranch });
    },
    // File exists — PUT with its sha, otherwise POST (Forgejo does not create a file via PUT without a sha).
    async putFile(t, repo, branch, path, contentStr, message) {
      const existing = await getContents(t, repo, path, branch);
      const body = { message, branch, content: Buffer.from(contentStr).toString('base64') };
      const apiPath = `/repos/${repo}/contents/${encodeURI(path)}`;
      if (existing?.sha) await send(apiPath, 'PUT', { ...body, sha: existing.sha });
      else await send(apiPath, 'POST', body);
    },

    isPrivateRepository: async (_t, repo) => (await call('/repos/' + repo))?.private === true,
    async compareAndSetFile(_t, repo, branch, path, version, content) {
      try {
        await send('/repos/' + repo + '/contents/' + encodeURI(path), version ? 'PUT' : 'POST', {
          message: 'Update review state [skip ci]', branch, content: Buffer.from(content).toString('base64'),
          ...(version ? { sha: version } : {}),
        });
        return true;
      } catch (error) {
        if ([400, 409, 422].includes(error.status)) return false;
        throw error;
      }
    },

    claimReview: async (_t, _cfg, key) => claims.claim(key),
    releaseReview: async (_t, _cfg, key) => claims.release(key),

    async ensurePR(_t, repo, head, baseRef, title, body) {
      const found = await call(`/repos/${repo}/pulls/${q(baseRef)}/${q(head)}`);
      if (found && found.state === 'open') {
        await send(`/repos/${repo}/pulls/${found.number}`, 'PATCH', { body });
        return { number: found.number, url: found.html_url };
      }
      const pr = await send(`/repos/${repo}/pulls`, 'POST', { title, head, base: baseRef, body });
      return { number: pr.number, url: pr.html_url };
    },
    // Card merge by the bot: the bot must be in the protected branch's merge whitelist, otherwise the PR stays open.
    async mergeCardPR(_t, repo, prNumber, branch, method = 'merge') {
      if (!(await warnOnFail(`mergeCardPR(${repo}#${prNumber})`, () => send(`/repos/${repo}/pulls/${prNumber}/merge`, 'POST', { Do: method })))) return false;
      await warnOnFail(`mergeCardPR: branch ${branch} delete`, () => call(`/repos/${repo}/branches/${q(branch)}`, { method: 'DELETE' }));
      return true;
    },
    requestReviewer: (t, repo, n, login) => api.requestReviewers(t, repo, n, [login]),
    async requestReviewers(_t, full, n, logins) {
      const reviewers = (logins || []).filter(notBot);
      if (!reviewers.length) return false;
      return warnOnFail('requestReviewers', () => send(`/repos/${full}/pulls/${n}/requested_reviewers`, 'POST', { reviewers }));
    },
    // Forgejo has no commit comments — the note ("card too large") goes into a commit status.
    commitComment: (t, full, sha, body) =>
      warnOnFail('commitComment', () => setStatus(t, full, sha, { state: 'warning', context: `${brand().tag}/card`, description: body })),
    // No check runs — the review outcome goes out as a commit status with the same name (review.checkName).
    createCheckRun: (t, full, { name, headSha, conclusion, title }) =>
      warnOnFail(`createCheckRun(${name})`, () => setStatus(t, full, headSha, { state: CHECK_STATE[conclusion] || 'success', context: name, description: title })),

    listPullFiles: async (_t, full, n) => parseUnifiedDiff(await call(`/repos/${full}/pulls/${n}.diff`, {}, 'text')),
    getPull: (_t, full, n) => call(`/repos/${full}/pulls/${n}`),
    getCommit: (_t, full, sha) => call(`/repos/${full}/git/commits/${q(sha)}`),
    getIssueComment: (_t, full, id) => call(`/repos/${full}/issues/comments/${id}`),
    createIssueComment: (_t, full, n, body) => send(`/repos/${full}/issues/${n}/comments`, 'POST', { body }),
    addCommentReaction: (_t, full, id, content) => send(`/repos/${full}/issues/comments/${id}/reactions`, 'POST', { content }),
    async openPullsForSha(_t, full, sha) {
      const pr = await call(`/repos/${full}/commits/${q(sha)}/pull`);
      return pr && pr.state === 'open' ? [pr] : [];
    },
    listOpenPulls: (_t, full) => pages(`/repos/${full}/pulls?state=open`),
    listReviews: async (t, full, n) => (await rawReviews(t, full, n)).filter((r) => !NOT_A_REVIEW.has(r.state)).map(normalizeReview),
    findReview: async (_t, full, n, matches) => {
      const reviews = await pages(`/repos/${full}/pulls/${n}/reviews`, { required: true });
      return reviews.filter((r) => !NOT_A_REVIEW.has(r.state)).map(normalizeReview).find(matches);
    },
    listIssueComments: async (_t, full, n) => (await call(`/repos/${full}/issues/${n}/comments`)) || [],
    // Forgejo has no flat list of a PR's inline comments — collect them per review that has comments.
    async listReviewComments(t, full, n) {
      const withComments = (await rawReviews(t, full, n)).filter((r) => r.comments_count > 0);
      const lists = await Promise.all(withComments.map((r) => call(`/repos/${full}/pulls/${n}/reviews/${r.id}/comments`)));
      return lists.flatMap((l) => l || []).map(normalizeReviewComment);
    },
    // One request (event + summary + inline). An anchor outside the diff → 422 → the same review without inline comments.
    async createReview(_t, full, n, { event, body, comments, commitId }) {
      const payload = { event: REVIEW_EVENT[event] || event, body: body || '' };
      if (commitId) payload.commit_id = commitId;
      if (comments && comments.length) payload.comments = comments.map(toForgejoComment);
      try {
        return await postReview(full, n, payload);
      } catch (e) {
        if (!payload.comments || e.status !== 422) throw e;
        delete payload.comments;
        return postReview(full, n, payload);
      }
    },

    async loadRepoMeta(t, cfg, repoName) {
      const text = cfg.stateRepo ? await fileContent(t, cfg.stateRepo, cfg.settingsPath || SETTINGS_PATH) : null;
      return resolveSettingsFile(text, cfg, repoName);
    },
    // The organization's repos without archived ones and mirrors: the bot neither writes to nor reviews mirrors.
    async listOrgRepos(_t, cfg) {
      const repos = await pages(`/orgs/${cfg.org}/repos`);
      return repos.filter((r) => !r.archived && !r.mirror).map((r) => r.name).sort((a, b) => a.localeCompare(b));
    },
    async listMergedPulls() {
      throw new Error('Forgejo: the merged-PR digest (listMergedPulls) is not supported — the digest works with GitHub only');
    },
  };

  const provider = {
    kind: 'forgejo',
    ...api,
    // compare here is two trees, not merge-base…head: re-approving a base merge without the LLM is off (full review).
    supports: { baseMerge: false },
    webhook: { eventHeader: 'x-forgejo-event', deliveryHeader: 'x-forgejo-delivery', signatureHeader: 'x-forgejo-signature' },
    tokenFor: async () => token,
    verifySignature: (sig, raw) => verifyHmac(webhookSecret, raw, sig, ''),
    normalizeEvent: normalizeForgejoEvent,
    inScope: (repo) => !repo?.mirror,
    cloneUrl: (full) => `${base}/${full}.git`,
    cloneAuth(t) {
      if (!t) return [];
      const basic = Buffer.from(`${botLogin}:${t}`).toString('base64');
      return ['-c', `http.${base}/.extraheader=AUTHORIZATION: basic ${basic}`];
    },
    webUrl(kind, full, arg, path = '') {
      if (kind === 'pull') return `${web}/${full}/pulls/${arg}`;
      if (kind === 'blob') return `${web}/${full}/src/branch/${arg}/${path}`;
      return `${web}/${full}`;
    },
  };
  return provider;
}
