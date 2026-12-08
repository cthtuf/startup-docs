// Deterministic, shallow, token-authenticated checkout of a repo at an EXACT commit into a temp dir.
// This is the substrate that lets the doc-bot READ project files (not just the diff) before it writes
// the card. Zero npm deps: shells out to the `git` binary (node:child_process). Two invariants:
//
//   1. DETERMINISTIC — we pin to the exact `ref` (a full commit SHA from the webhook `after`, or a
//      resolved head), NOT the moving branch tip. `git fetch --depth 1 origin <sha>` + detached
//      checkout reproduces the same tree even if the branch advanced while the message sat in the queue.
//   2. TOKEN NEVER TOUCHES DISK — the install token is passed as an `http.extraheader` (exactly like
//      actions/checkout), scoped to github.com, so it never lands in `.git/config` (which a
//      `https://x-access-token:TOKEN@github.com/...` remote URL would persist) nor in the remote URL.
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

const pexec = promisify(execFile);

// Basic-auth header GitHub accepts for App installation tokens (and user/OAuth tokens):
// base64("x-access-token:<token>"). Configured per-host so it is not sent across a redirect.
function extraHeaderArgs(token) {
  if (!token) return [];
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return ['-c', `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`];
}

// Redact the token from any surfaced error text (belt-and-suspenders: it should never appear anyway).
function scrub(s, token) {
  const str = String(s ?? '');
  return token ? str.split(token).join('***') : str;
}

async function git(cwd, args, token) {
  try {
    const { stdout } = await pexec(
      'git',
      ['-C', cwd, '-c', 'protocol.version=2', ...extraHeaderArgs(token), ...args],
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
export async function cloneRepoAtRef({ token, full, ref, dir }) {
  if (!ref) throw new Error('cloneRepoAtRef: ref is required (pass the exact head SHA)');
  const url = `https://github.com/${full}.git`;
  await git(dir, ['init', '-q'], null);
  await git(dir, ['remote', 'add', 'origin', url], null);
  // Fetch ONLY the one commit, one level deep, no tags, no submodule recursion. GitHub honors fetching
  // an arbitrary reachable SHA (allowAnySHA1InWant), so we never download history or other branches —
  // a few MB for a source repo. `-c fetch.recurseSubmodules=no` defends against a global git config.
  await git(dir, ['-c', 'fetch.recurseSubmodules=no', 'fetch', '-q', '--depth', '1', '--no-tags', 'origin', ref], token);
  await git(dir, ['checkout', '-q', '--detach', 'FETCH_HEAD'], null);
  return (await git(dir, ['rev-parse', 'HEAD'], null)).trim();
}

// Clone into a fresh temp dir, run `fn(dir)`, and ALWAYS clean up (even on throw). Returns fn's result.
// This is the wrapper the sync flow uses so the working copy lives only for the duration of one run.
export async function withRepoClone({ token, full, ref }, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'docbot-'));
  try {
    const sha = await span('git.clone', { 'github.repo': full, 'git.ref': ref }, () => cloneRepoAtRef({ token, full, ref, dir }));
    return await fn(dir, sha);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
