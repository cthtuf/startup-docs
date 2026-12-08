// Live test for the checkout-backed material builders (core.mjs) on a real clone (clone.mjs).
// Proves the full deterministic chain the bot runs BEFORE the LLM call: clone at head → read whole
// files from disk → assemble LLM material. No GitHub writes, no LLM call.
//
//   GITHUB_APP_ID=<id> GITHUB_APP_PRIVATE_KEY_FILE=<pem> node bot/gather.test.mjs [owner/repo]
//   GH_TOKEN=<token> node bot/gather.test.mjs [owner/repo]

import './test-env.mjs'; // template defaults, not the fork's config.local.json
import { readFile } from 'node:fs/promises';
import { withRepoClone } from './clone.mjs';
import { installationToken } from './github-app.mjs';
import {
  gh, compare, defaultBranch, latestSha,
  listCheckoutFiles, gatherBaselineFromCheckout, readChangedFiles,
} from './core.mjs';

const full = process.argv[2] || 'acme/example-service';
let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? '✓' : '✗'} ${msg}`); if (!cond) failures++; };

async function resolveToken() {
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
  const appId = process.env.GITHUB_APP_ID;
  let pem = process.env.GITHUB_APP_PRIVATE_KEY;
  if (!pem && process.env.GITHUB_APP_PRIVATE_KEY_FILE) pem = await readFile(process.env.GITHUB_APP_PRIVATE_KEY_FILE, 'utf8');
  if (!appId || !pem) throw new Error('Set GH_TOKEN, or GITHUB_APP_ID + GITHUB_APP_PRIVATE_KEY[_FILE].');
  return installationToken(appId, pem.replace(/\\n/g, '\n'), full);
}

const token = await resolveToken();
const branch = await defaultBranch(token, full);
const head = await latestSha(token, full, branch);
const headCommit = await gh(token, `/repos/${full}/commits/${head}`);
const base = headCommit.parents?.[0]?.sha;
const cmp = await compare(token, full, base, head);
const changed = cmp.files || [];
console.log(`# gather test: ${full} @ ${head.slice(0, 12)} (branch ${branch}); ${changed.length} changed file(s) vs parent\n`);

await withRepoClone({ token, full, ref: head }, async (dir, sha) => {
  ok(sha === head, `clone pinned to head (${sha.slice(0, 12)})`);

  // listCheckoutFiles — real tree, .git excluded.
  const files = listCheckoutFiles(dir);
  ok(files.length > 0, `listCheckoutFiles found ${files.length} files`);
  ok(!files.some((p) => p.startsWith('.git/')), '.git/ excluded from the file list');

  // Baseline material (initial-pass shape) built entirely from disk.
  const baseline = gatherBaselineFromCheckout(dir, 60000);
  ok(baseline.includes('## README'), 'baseline material has README section');
  ok(baseline.includes('## FILE TREE'), 'baseline material has FILE TREE section');
  ok(baseline.includes('## KEY FILES'), 'baseline material has KEY FILES section');
  ok(baseline.length > 200, `baseline material is substantive (${baseline.length} chars)`);

  // Whole changed-file bodies from disk — the grounding the diff alone can't give.
  const bodies = readChangedFiles(dir, changed, { maxFileBytes: 12000, maxTotalBytes: 120000 });
  const nonRemoved = changed.filter((f) => f.status !== 'removed');
  if (nonRemoved.length) {
    ok(bodies.length > 0, `readChangedFiles returned bodies for changed files (${bodies.length} chars)`);
    const sample = nonRemoved.find((f) => !f.filename.includes('lock'));
    if (sample) ok(bodies.includes(`### ${sample.filename}`), `bodies include a changed file header (${sample.filename})`);
  } else {
    ok(true, 'no non-removed changed files (nothing to read) — skipped body assertion');
  }

  // Budget is respected: force a tiny total budget and confirm truncation happens.
  const tiny = readChangedFiles(dir, changed, { maxFileBytes: 500, maxTotalBytes: 800 });
  ok(tiny.length <= 1200, `total byte budget enforced (tiny gather = ${tiny.length} chars)`);
});

console.log(`\n${failures ? `FAIL (${failures} failed)` : 'PASS — checkout-backed material builders work'}`);
process.exit(failures ? 1 : 0);
