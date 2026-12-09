// Deterministic, shallow, token-authenticated checkout of a repo at an EXACT commit into a temp dir.
// This is the substrate that lets the doc-bot READ project files (not just the diff) before it writes
// the card. Zero npm deps: shells out to the `git` binary (node:child_process). Two invariants:
//
//   1. DETERMINISTIC — we pin to the exact `ref` (a full commit SHA from the webhook `after`, or a
//      resolved head), NOT the moving branch tip. `git fetch --depth 1 origin <sha>` + detached
//      checkout reproduces the same tree even if the branch advanced while the message sat in the queue.
//   2. TOKEN NEVER TOUCHES DISK — the token is passed as an `http.extraheader` (exactly like
//      actions/checkout), scoped to the forge host (forge.cloneAuth), so it never lands in `.git/config`
//      (which a `https://x-access-token:TOKEN@host/...` remote URL would persist) nor in the remote URL.
//   3. LEAN — only the CURRENT state is downloaded: `--depth 1` fetches exactly ONE commit (tree +
//      blobs), no history; `--no-tags` skips tag refs; and submodules are NOT fetched (no
//      `--recurse-submodules`, plus an explicit `fetch.recurseSubmodules=no` in case a global git
//      config enabled it). Guard against a repo with huge HEAD blobs lives upstream (a repo-size
//      pre-flight in core.mjs), since `--depth 1` still pulls oversized blobs present at head.
//
// The alpine image has no git by default → the Dockerfile installs it (`apk add --no-cache git`).

import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { span } from './telemetry.mjs';
import { createGithubForge } from './forge/github.mjs';

const pexec = promisify(execFile);

// git access to the forge comes from the provider (forge/*.mjs): the repo URL and the auth header for its host.
// GitHub by default (live tests and older calls without a provider).
const GITHUB = createGithubForge();

// Redact the token from any surfaced error text (belt-and-suspenders: it should never appear anyway).
function scrub(s, token) {
  const str = String(s ?? '');
  return token ? str.split(token).join('***') : str;
}

async function git(cwd, args, token, auth = []) {
  try {
    const { stdout } = await pexec(
      'git',
      ['-C', cwd, '-c', 'protocol.version=2', ...auth, ...args],
      { maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
    );
    return stdout;
  } catch (e) {
    throw new Error(`git ${args[0]} failed: ${scrub(e.stderr || e.message, token)}`);
  }
}

// Deterministic shallow checkout of `full` (`owner/repo`) at commit `ref` into the (existing) `dir`.
// `ref` should be a full commit SHA for reproducibility; a branch/tag also works (resolved to its tip).
// Returns the checked-out commit SHA (so callers can assert the pin).
export async function cloneRepoAtRef({ token, full, ref, dir, forge = GITHUB }) {
  if (!ref) throw new Error('cloneRepoAtRef: ref is required (pass the exact head SHA)');
  await fetchShallow({ token, full, refs: [ref], dir, forge });
  await git(dir, ['checkout', '-q', '--detach', 'FETCH_HEAD'], null);
  return (await git(dir, ['rev-parse', 'HEAD'], null)).trim();
}

// Init + fetch ONLY the given commits, one level deep, no tags, no submodule recursion. GitHub and Forgejo
// honor fetching an arbitrary reachable SHA, so we never download history or other branches — a few MB for a
// source repo. `-c fetch.recurseSubmodules=no` defends against a global git config.
async function fetchShallow({ token, full, refs, dir, forge }) {
  await git(dir, ['init', '-q'], null);
  await git(dir, ['remote', 'add', 'origin', forge.cloneUrl(full)], null);
  await git(dir, ['-c', 'fetch.recurseSubmodules=no', 'fetch', '-q', '--depth', '1', '--no-tags', 'origin', ...refs], token, forge.cloneAuth(token));
}

// Diff of two commits (tree of base → tree of head) from a depth-1 clone of both SHAs. For a push to a branch where
// base is an ancestor of head, this is exactly what the push brought. Needed by a provider whose compare has no patch (Forgejo).
export async function diffCommits({ token, full, base, head, forge = GITHUB }) {
  const dir = await mkdtemp(join(tmpdir(), 'docbot-diff-'));
  try {
    await span('git.diff', { 'github.repo': full, 'git.base': base, 'git.ref': head }, () => fetchShallow({ token, full, refs: [base, head], dir, forge }));
    return await git(dir, ['diff', '--no-color', '-M', base, head], null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// A clone that outlives one function: the reviewer's tools read it during the LLM calls. The caller MUST close().
export async function openRepoClone({ token, full, ref, forge = GITHUB }) {
  const dir = await mkdtemp(join(tmpdir(), 'docbot-'));
  try {
    await span('git.clone', { 'github.repo': full, 'git.ref': ref }, () => cloneRepoAtRef({ token, full, ref, dir, forge }));
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    throw e;
  }
  return { dir, close: () => rm(dir, { recursive: true, force: true }) };
}

// Clone into a fresh temp dir, run `fn(dir)`, and ALWAYS clean up (even on throw). Returns fn's result.
// This is the wrapper the sync flow uses so the working copy lives only for the duration of one run.
export async function withRepoClone({ token, full, ref, forge = GITHUB }, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'docbot-'));
  try {
    const sha = await span('git.clone', { 'github.repo': full, 'git.ref': ref }, () => cloneRepoAtRef({ token, full, ref, dir, forge }));
    return await fn(dir, sha);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
