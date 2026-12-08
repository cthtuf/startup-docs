// Read-only: the EFFECTIVE bot settings of every org repo and where each value came from — the single view
// that replaced the old repo list. Nothing is written anywhere.
//
//   GH_TOKEN=<App installation token> node bot/effective.mjs [repo …]
//   FORGE=forgejo FORGE_URL=… FORGE_TOKEN=… FORGE_WEBHOOK_SECRET=… BOT_LOGIN=… node bot/effective.mjs [repo …]
//
// Source tags: repo = repo variable, org = org variable (Forgejo: repos.<repo> / vars of bot/settings.json),
// cfg = config.json default (or the instance env), gh = the forge's default branch.

import { CONFIG } from './config.mjs';
import { cardEnabled } from './repo-settings.mjs';
import { resolveReviewCfg } from './review.mjs';
import { createForge } from './forge/index.mjs';

const cfg = CONFIG; // config.json + config.local.json (config.mjs)
const forge = createForge();
if (forge.kind === 'github' && !process.env.GH_TOKEN) {
  console.error('Set GH_TOKEN (an App installation token: needs Metadata + Variables read).');
  process.exit(1);
}
const token = await forge.tokenFor(cfg.stateRepo);

const only = process.argv.slice(2);
const names = only.length ? only : await forge.listOrgRepos(token, cfg);
const tag = (sources, key) => sources[key] || 'cfg';
const rows = [];
const warnings = [];
for (const name of names) {
  const s = await forge.loadRepoMeta(token, cfg, name);
  s.warnings.forEach((w) => warnings.push(`${name}: ${w}`));
  const rc = resolveReviewCfg({ ...cfg, repos: { [name]: s.meta } }, name);
  rows.push([
    name,
    `${rc.enabled} (${tag(s.sources, 'review.enabled')})`,
    `${rc.mode} (${tag(s.sources, 'review.mode')})`,
    `${rc.sync} (${tag(s.sources, 'review.sync')})`,
    `${rc.syncApprove} (${tag(s.sources, 'review.syncApprove')})`,
    `${rc.baseMergeApprove} (${tag(s.sources, 'review.baseMergeApprove')})`,
    `${cardEnabled(cfg, s.meta)} (${tag(s.sources, 'card')})`,
    s.meta.branch ? `${s.meta.branch} (repo)` : '— (gh)',
    s.meta.narrative ? 'yes' : '—',
    `${rc.contractRepo || '—'} (${tag(s.sources, 'review.contractRepo')})`,
    `${rc.componentsRepo || '—'} (${tag(s.sources, 'planReview.componentsRepo')})`,
  ]);
}

const head = ['repo', 'review', 'mode', 'review sync', 'sync approve', 'base-merge approve', 'card', 'branch', 'narrative', 'contract repo', 'components repo'];
const width = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
const line = (r) => '| ' + r.map((c, i) => c.padEnd(width[i])).join(' | ') + ' |';
console.log(line(head));
console.log('|' + width.map((w) => '-'.repeat(w + 2)).join('|') + '|');
rows.forEach((r) => console.log(line(r)));
console.log(`\n${rows.length} repos`);
if (warnings.length) console.log('\nWarnings:\n' + warnings.map((w) => `- ${w}`).join('\n'));
