// Re-approval after a base merge.
//
// A PR was approved by the bot at commit A, then a fresh base was merged into the branch ("Update branch" or
// `git merge origin/main`) — a new head H. If between A and H there are only such merges and no lines beyond the
// approved ones, a full LLM review is not needed: review.mjs approves H itself. This module only decides — on top of
// the GitHub REST API, without a clone (clone.mjs fetches one SHA without history). Requests come through `api`
// ({ getCommit, compare }), so the decision is tested offline on response fixtures.
//
// The check is fail-closed: any doubt (not the right last review, a regular commit in the chain, a file without
// a patch, a truncated diff, 404) → { ok:false, reason } → a regular full review.
//
// Known limit: an edit that moved already-approved lines to another place in the file is not caught by the line
// check. The strict variant — `git merge-tree` on a clone with history — is left for later.

import { t } from './i18n.mjs';

export const MAX_MERGE_STEPS = 5;
// GitHub compare returns at most 300 files: at that boundary the diff may be incomplete.
export const MAX_COMPARE_FILES = 300;
// listReviews reads one page of 100: on a full page the last review may be missing.
export const MAX_REVIEWS_PAGE = 100;

const ts = (r) => Date.parse(r?.submitted_at || '') || 0;

// The bot's last review must be APPROVED: its commit A is the reference point. Pure.
export function approvedAnchor(reviews, isBotUser) {
  const list = reviews || [];
  if (list.length >= MAX_REVIEWS_PAGE) return { ok: false, reason: `${list.length} reviews — the last one may be on another page` };
  const bot = list.map((r, i) => ({ r, i })).filter(({ r }) => isBotUser(r.user)).sort((a, b) => ts(a.r) - ts(b.r) || a.i - b.i);
  const last = bot.at(-1)?.r;
  if (!last) return { ok: false, reason: 'no bot review yet' };
  if (last.state !== 'APPROVED') return { ok: false, reason: `last bot review is ${last.state}` };
  if (!last.commit_id) return { ok: false, reason: 'last bot approval has no commit' };
  return { ok: true, sha: last.commit_id };
}

// Changed lines of a patch: '+text' / '-text' → how many times. Context and @@ headers do not count (like
// git patch-id), so lines shifted by other edits in the base do not disturb the comparison. Pure.
export function changedLines(patch) {
  const out = new Map();
  for (const line of String(patch || '').split('\n')) {
    if (line[0] !== '+' && line[0] !== '-') continue;
    out.set(line, (out.get(line) || 0) + 1);
  }
  return out;
}

// Every changed line of the new diff is already in the approved one (per file, counting repeats). A file without
// a patch (binary or large) and a truncated diff — an immediate no. Pure.
export function onlyApprovedLines(approvedFiles, currentFiles) {
  if (!Array.isArray(approvedFiles) || !Array.isArray(currentFiles)) return { ok: false, reason: 'compare returned no files' };
  if (approvedFiles.length >= MAX_COMPARE_FILES || currentFiles.length >= MAX_COMPARE_FILES) {
    return { ok: false, reason: `≥${MAX_COMPARE_FILES} files — compare may be truncated` };
  }
  const approved = new Map(approvedFiles.map((f) => [f.filename, f]));
  for (const f of currentFiles) {
    const why = fileOutsideApproved(f, approved.get(f.filename));
    if (why) return { ok: false, reason: `${f.filename}: ${why}` };
  }
  return { ok: true };
}

function fileOutsideApproved(cur, appr) {
  if (!cur.patch) return 'no textual patch';
  const want = changedLines(cur.patch);
  const have = changedLines(appr?.patch);
  for (const [line, n] of want) {
    if ((have.get(line) || 0) < n) return 'line not in the approved diff';
  }
  return null;
}

// One step from H to A along first parents: the step must be a base merge — two parents, the second (P) already
// in the base (compare base...P → behind / identical).
async function mergeStep(api, sha, baseRef) {
  const c = await api.getCommit(sha);
  const parents = (c?.parents || []).map((p) => p.sha);
  if (parents.length !== 2) return { ok: false, reason: `${short(sha)} is not a two-parent merge` };
  const cmp = await api.compare(baseRef, parents[1]);
  if (!cmp || !['behind', 'identical'].includes(cmp.status)) {
    return { ok: false, reason: `${short(sha)} merges ${short(parents[1])}, which is not in ${baseRef}` };
  }
  return { ok: true, first: parents[0], merged: parents[1] };
}

// A chain H → … → A of base merges only, no longer than MAX_MERGE_STEPS. Returns the freshest merged base
// (the second parent of the first step) — the diffs are compared from it.
export async function walkBaseMerges(api, { headSha, approvedSha, baseRef, maxSteps = MAX_MERGE_STEPS }) {
  let sha = headSha;
  let base = null;
  for (let step = 0; step < maxSteps; step++) {
    const s = await mergeStep(api, sha, baseRef);
    if (!s.ok) return s;
    base ??= s.merged;
    if (s.first === approvedSha) return { ok: true, base };
    sha = s.first;
  }
  return { ok: false, reason: `approved ${short(approvedSha)} not reached in ${maxSteps} merges` };
}

// The whole decision: { ok, reason, approved, base }. reviews — the PR reviews, isBotUser(user) — the same
// bot check as the review uses; api — REST (getCommit, compare), fixtures in tests.
export async function baseMergeDecision({ reviews, isBotUser, headSha, baseRef, api, maxSteps = MAX_MERGE_STEPS }) {
  const anchor = approvedAnchor(reviews, isBotUser);
  if (!anchor.ok) return anchor;
  const approved = anchor.sha;
  if (approved === headSha) return { ok: false, reason: 'head is the approved commit' };
  const walk = await walkBaseMerges(api, { headSha, approvedSha: approved, baseRef, maxSteps });
  if (!walk.ok) return { ...walk, approved };
  const [was, now] = await Promise.all([api.compare(walk.base, approved), api.compare(walk.base, headSha)]);
  const lines = onlyApprovedLines(was?.files, now?.files);
  return lines.ok ? { ok: true, reason: 'base merge only', approved, base: walk.base } : { ...lines, approved, base: walk.base };
}

// Approval body. The last line is the same verdict line as in any bot review. Pure.
export function baseMergeApproveBody(base, approved) {
  return `${t('review.baseMerge', { base: short(base), approved: short(approved) })}\n\n${t('verdict.approve')}`;
}

function short(sha) {
  return String(sha || '').slice(0, 7);
}
