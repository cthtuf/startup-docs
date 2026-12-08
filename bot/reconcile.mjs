// docs-bot — backfill / safety-net reconcile (GitHub Actions, workflow_dispatch).
// Walks every non-archived repo of the org (minus <prefix>CARD=false, vars.prefix), diffs last-synced..HEAD, regenerates
// the card, and opens a doc-bot/card PR IN EACH repo. A repo never synced before gets its full baseline card. This is the ONLY pull path (no cron); the live path is the webhook (server.mjs).
// State (last-synced SHA per repo) is persisted in the docs repo on the doc-bot/state branch.

import {
  makeLlm, syncRepoRange, ensurePR, mergeCardPR, ensureBranch, putFile, fileContent, defaultBranch, latestSha,
} from './core.mjs';
import { listOrgRepos, loadRepoMeta, cardEnabled } from './repo-settings.mjs';
import { t } from './i18n.mjs';
import { CONFIG, brand } from './config.mjs';

const cfg = CONFIG; // config.json + config.local.json (config.mjs)
const token = process.env.GH_TOKEN;
const llm = makeLlm({
  base: process.env.LLM_BASE_URL,
  key: process.env.LLM_API_KEY,
  model: process.env.LLM_MODEL,
});

// Load state from docs@doc-bot/state (survives across runs, independent of checkout).
const stateRaw = await fileContent(token, cfg.stateRepo, cfg.statePath, cfg.stateBranch);
const state = stateRaw ? JSON.parse(stateRaw) : {};

// No repo list: every org repo the App installation sees, same scope as the webhook path. Per-repo overrides
// come from the bot variables (vars.prefix) (repo → org → config.json defaults).
const repoNames = await listOrgRepos(token, cfg);
cfg.repos = {};
console.log(`# ${repoNames.length} repos in ${cfg.org}`);

const flagsAll = [];
for (const repoName of repoNames) {
  const full = `${cfg.org}/${repoName}`;
  try {
    const s = await loadRepoMeta(token, cfg, repoName);
    s.warnings.forEach((w) => console.warn(`! ${full}: ${w}`));
    cfg.repos[repoName] = s.meta;
    if (!cardEnabled(cfg, s.meta)) {
      console.log(`- ${full} card sync off (${s.sources.card || 'config'})`);
      continue;
    }
    const branch = cfg.repos[repoName].branch || (await defaultBranch(token, full));
    const head = await latestSha(token, full, branch);
    if (state[repoName] === head) {
      console.log(`= ${full} up to date`);
      continue;
    }
    const res = await syncRepoRange({ token, llm, cfg, repoName, base: state[repoName], head });
    if (res.tooLarge) {
      flagsAll.push(t('card.reconcileTooLarge', { full, files: res.changedFiles, lines: res.diffLines }));
      state[repoName] = head;
      console.log(`~ ${full} too large — skipped, baselined`);
      continue;
    }
    if (res.wrote) {
      const body = t('card.reconcileBody', { full });
      const pr = await ensurePR(token, full, cfg.prBranch, res.branch, `docs: sync ${brand().tag} card (README)`, body);
      const merged = cfg.card?.autoMerge && (await mergeCardPR(token, full, pr.number, cfg.prBranch, cfg.card.mergeMethod));
      console.log(`+ ${full} -> ${pr.url}${merged ? ' (merged)' : ''}`);
    } else {
      console.log(`= ${full} card unchanged`);
    }
    (res.flags || []).forEach((f) => flagsAll.push(`- **${full}**: ${f}`));
    state[repoName] = head;
  } catch (e) {
    console.error(`! ${full}: ${e.message}`);
    flagsAll.push(`- **${full}**: FAILED — ${e.message}`);
  }
}

// Persist state back to docs@doc-bot/state. Non-fatal: the card PRs are already open, so a
// state-write hiccup must not fail the whole job (or the next run would re-scan everything).
try {
  await ensureBranch(token, cfg.stateRepo, cfg.stateBranch, await defaultBranch(token, cfg.stateRepo));
  await putFile(token, cfg.stateRepo, cfg.stateBranch, cfg.statePath, JSON.stringify(state, null, 2) + '\n', 'chore: doc-bot reconcile state [skip ci]');
} catch (e) {
  console.error(`! state persist failed (non-fatal): ${e.message}`);
  flagsAll.push(`- **state**: persist failed — ${e.message}`);
}

console.log('\n## Flags\n' + (flagsAll.length ? flagsAll.join('\n') : '(none)'));
