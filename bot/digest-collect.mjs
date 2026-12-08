// Digest — collection from GitHub (I/O). One search query for the whole organization instead of walking the repos,
// then the details of each PR. Only the repos the App is installed in are visible. GitHub only: searchMerged is
// the GitHub provider's listMergedPulls, Forgejo has no digest.

import { gh } from './forge/github.mjs';
import { searchQuery, splitWindow, extractPlanRefs } from './digest-core.mjs';

const SEARCH_CAP = 1000;

async function searchPage(token, q, page) {
  return gh(token, `/search/issues?q=${encodeURIComponent(q)}&per_page=100&page=${page}`);
}

// All merged PRs of the window. A window above the search ceiling is split in half until it fits.
export async function searchMerged(token, org, win) {
  const q = searchQuery(org, win);
  const first = await searchPage(token, q, 1);
  const total = first?.total_count ?? 0;
  if (total > SEARCH_CAP) {
    const halves = splitWindow(win);
    if (!halves) throw new Error(`digest: ${total} PRs in the minimal window ${q} — above the search ceiling`);
    const parts = await Promise.all(halves.map((h) => searchMerged(token, org, h)));
    return parts.flat();
  }
  const items = [...(first?.items || [])];
  for (let page = 2; items.length < total; page++) {
    const next = await searchPage(token, q, page);
    if (!next?.items?.length) break;
    items.push(...next.items);
  }
  return items.map((it) => ({ id: it.id, number: it.number, repoFull: it.repository_url.split('/repos/')[1] }));
}

// PR details: branches, author, size, body and file paths (the first 50).
export async function enrichPull(token, hit, planRepo = null) {
  const pr = await gh(token, `/repos/${hit.repoFull}/pulls/${hit.number}`);
  const files = (await gh(token, `/repos/${hit.repoFull}/pulls/${hit.number}/files?per_page=50`)) || [];
  return {
    id: hit.id,
    repo: pr.base.repo.name,
    number: pr.number,
    url: pr.html_url,
    title: pr.title,
    body: pr.body || '',
    author: pr.user?.login,
    authorType: pr.user?.type,
    headRef: pr.head.ref,
    baseRef: pr.base.ref,
    defaultBranch: pr.base.repo.default_branch,
    mergedAt: pr.merged_at,
    additions: pr.additions,
    deletions: pr.deletions,
    changedFiles: pr.changed_files,
    files: files.map((f) => f.filename),
    plans: extractPlanRefs(`${pr.title}\n${pr.body || ''}`, planRepo),
  };
}

// A small pool, so that 150 PRs do not go strictly one by one, yet do not hit the GitHub limits all at once.
export async function mapPool(list, size, fn) {
  const out = new Array(list.length);
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const i = next++;
      out[i] = await fn(list[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, list.length) }, worker));
  return out;
}

// Plan PR titles in digest.planRepo — these are the names of the top-level tasks. Not set — empty.
export async function fetchPlanTitles(token, planRepo, nums) {
  const titles = {};
  if (!planRepo) return titles;
  await mapPool(nums, 6, async (n) => {
    const pr = await gh(token, `/repos/${planRepo}/pulls/${n}`);
    if (pr?.title) titles[n] = pr.title;
  });
  return titles;
}
