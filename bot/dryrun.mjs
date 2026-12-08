// Local dry-run: preview the README card block for ONE repo, WITHOUT touching GitHub (no branch, no
// commit, no PR). Reads the current card from the live repo README. CLAUDE.md is a static pointer
// seeded once by the bot and is not previewed here.
//
// Usage (from the docs repo root):
//   GH_TOKEN=<repo-read-token> LLM_BASE_URL=… LLM_MODEL=… LLM_API_KEY=… \
//     node bot/dryrun.mjs <repo> [baseline | baseSha] [headSha]
// - "baseline" as 2nd arg → preview the INITIAL full card (README + tree + key files).
// - otherwise diff mode: headSha = latest on default branch; baseSha = parent of head.

import { CONFIG, cardBlockName } from './config.mjs';
import { makeLlm, buildDiffText, updateFacts, gatherBaseline, extractBlock } from './core.mjs';
import { createForge } from './forge/index.mjs';

const cfg = CONFIG; // config.json + config.local.json (config.mjs)
const repoName = process.argv[2];
const forge = createForge();
if (forge.kind === 'github' && !process.env.GH_TOKEN) {
  console.error('Set GH_TOKEN (read access to the repo and its Actions variables).');
  process.exit(1);
}
if (!repoName) {
  console.error('Usage: node bot/dryrun.mjs <repo> [baseline | baseSha] [headSha]');
  process.exit(1);
}
// Per-repo overrides (narrative, branch) from the bot variables (vars.prefix), same as the live paths.
const token = await forge.tokenFor(cfg.stateRepo);
const { meta, warnings } = await forge.loadRepoMeta(token, cfg, repoName);
warnings.forEach((w) => console.error(`# ! ${w}`));
const full = `${cfg.org}/${repoName}`;
const llm = makeLlm({ base: process.env.LLM_BASE_URL, key: process.env.LLM_API_KEY, model: process.env.LLM_MODEL });

const branch = meta.branch || (await forge.defaultBranch(token, full));
const readme = (await forge.fileContent(token, full, cfg.readmeFile, branch)) ?? '';
const currentCard = extractBlock(readme, cfg.cardMarkers.start, cfg.cardMarkers.end) || `# ${repoName}\n\n_(seed)_`;

let commitLines;
let diffText = '';
let baselineMaterial = null;

if (process.argv[3] === 'baseline') {
  console.error(`# dry-run BASELINE ${full} (branch ${branch})`);
  commitLines = ['(initial baseline)'];
  baselineMaterial = await gatherBaseline(forge, token, full, branch, cfg.maxDiffChars);
} else {
  const head = process.argv[4] || (await forge.latestSha(token, full, branch));
  let base = process.argv[3];
  if (!base) {
    const c = await forge.getCommit(token, full, head);
    base = c.parents?.[0]?.sha;
  }
  console.error(`# dry-run ${full} — ${base?.slice(0, 7)}..${head.slice(0, 7)} (branch ${branch})`);
  const cmp = await forge.compare(token, full, base, head);
  const changedFiles = (cmp.files || []).length;
  const diffLines = (cmp.files || []).reduce((n, f) => n + (f.additions || 0) + (f.deletions || 0), 0);
  console.error(`# changed files: ${changedFiles} | diff lines: ${diffLines} (skip at ${cfg.skip?.maxChangedFiles}/${cfg.skip?.maxDiffLines})`);
  if (changedFiles > (cfg.skip?.maxChangedFiles ?? Infinity) || diffLines > (cfg.skip?.maxDiffLines ?? Infinity)) {
    console.error('# → TOO LARGE: the bot would skip and comment on the merge commit.');
    process.exit(0);
  }
  commitLines = cmp.commits.map((c) => `- ${c.sha.slice(0, 7)} ${c.commit.message.split('\n')[0]}`);
  diffText = buildDiffText(cmp.files, cfg.maxDiffChars);
}

const { card, flags } = await updateFacts(llm, {
  full, branch, commitLines, diffText, currentCard, narrative: meta.narrative, baselineMaterial,
});

console.log(`\n===== README card (block ${cardBlockName(cfg)}) =====\n\n${card}`);
console.log(`\n===== FLAGS (${flags.length}) =====\n${flags.length ? flags.map((f) => `- ${f}`).join('\n') : '(none)'}`);
console.error('\n# dry-run complete — NOTHING was written to GitHub.');
