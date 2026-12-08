// Live test for clone.mjs — proves the deterministic, authenticated checkout actually works against a
// real repo, using the SAME auth path as the bot (App installation token via github-app.mjs).
//
// Usage (from docs/ root):
//   # A) real bot path — mint an installation token from the App private key:
//   GITHUB_APP_ID=<id> GITHUB_APP_PRIVATE_KEY_FILE=<path.pem> \
//     node bot/clone.test.mjs [owner/repo] [sha]
//   # B) shortcut — any token with read access (e.g. `gh auth token`):
//   GH_TOKEN=<token> node bot/clone.test.mjs [owner/repo] [sha]
//
// Defaults to a tiny tracked repo. If [sha] is omitted it resolves the default-branch HEAD via the API.

import './test-env.mjs'; // template defaults, not the fork's config.local.json
import { readFile, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const pexec = promisify(execFile);
import { cloneRepoAtRef } from './clone.mjs';
import { installationToken } from './github-app.mjs';
import { gh, latestSha, defaultBranch } from './core.mjs';

const full = process.argv[2] || 'acme/example-lib';
let wantSha = process.argv[3] || null;

let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? '✓' : '✗'} ${msg}`); if (!cond) failures++; };

async function resolveToken() {
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
  const appId = process.env.GITHUB_APP_ID;
  let pem = process.env.GITHUB_APP_PRIVATE_KEY;
  if (!pem && process.env.GITHUB_APP_PRIVATE_KEY_FILE) {
    pem = await readFile(process.env.GITHUB_APP_PRIVATE_KEY_FILE, 'utf8');
  }
  if (!appId || !pem) {
    throw new Error('Set GH_TOKEN, or GITHUB_APP_ID + GITHUB_APP_PRIVATE_KEY[_FILE].');
  }
  return installationToken(appId, pem.replace(/\\n/g, '\n'), full);
}

const token = await resolveToken();
if (!wantSha) {
  const branch = await defaultBranch(token, full);
  wantSha = await latestSha(token, full, branch);
}
console.log(`# clone test: ${full} @ ${wantSha.slice(0, 12)}  (token: ${process.env.GH_TOKEN ? 'GH_TOKEN' : 'App installation'})\n`);

const dir = await mkdtemp(join(tmpdir(), 'docbot-test-'));
try {
  const head = await cloneRepoAtRef({ token, full, ref: wantSha, dir });

  // 1. Deterministic pin: the checked-out commit is EXACTLY what we asked for.
  ok(head === wantSha, `checked-out HEAD == requested SHA (${head.slice(0, 12)})`);

  // 2. The working tree has real files, readable from disk.
  const entries = await readdir(dir);
  ok(entries.length > 1, `working tree is populated (${entries.length} top-level entries)`);
  ok(entries.includes('.git'), '.git present');

  // 3. A known file is actually readable (this is what the LLM/tools will do).
  let readable = false;
  for (const f of ['README.md', 'package.json', 'pyproject.toml']) {
    try { const c = await readFile(join(dir, f), 'utf8'); if (c.length) { readable = true; ok(true, `read ${f} (${c.length} bytes)`); break; } } catch {}
  }
  ok(readable, 'at least one signal file is readable from the checkout');

  // 4. Security invariant: the token did NOT leak into .git/config (it went via http.extraheader only).
  const cfg = await readFile(join(dir, '.git', 'config'), 'utf8');
  ok(!cfg.includes(token), 'token is NOT persisted in .git/config');
  ok(/url = https:\/\/github\.com\//.test(cfg), 'remote URL is the clean https url (no embedded creds)');

  // 5. Cross-check the tree against the API (same files the diff-only bot would have missed).
  const br = await gh(token, `/repos/${full}/commits/${wantSha}`);
  ok(!!br && br.sha === wantSha, 'API agrees the SHA exists on the repo');

  // 6. LEAN — only the current state: exactly ONE commit, no history.
  const { stdout: count } = await pexec('git', ['-C', dir, 'rev-list', '--count', 'HEAD']);
  ok(count.trim() === '1', `only 1 commit fetched — no history (got ${count.trim()})`);
  ok(existsSync(join(dir, '.git', 'shallow')), '.git/shallow marker present (shallow fetch)');

  // 7. LEAN — submodules were NOT cloned (.git/modules would exist if any were fetched).
  ok(!existsSync(join(dir, '.git', 'modules')), 'no submodules cloned (.git/modules absent)');
} finally {
  await rm(dir, { recursive: true, force: true });
}

console.log(`\n${failures ? `FAIL (${failures} assertion(s) failed)` : 'PASS — deterministic clone works'}`);
process.exit(failures ? 1 : 0);
