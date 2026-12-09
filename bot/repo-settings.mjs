// Per-repo bot settings from GitHub Actions VARIABLES (Forgejo: the same names in bot/settings.json of the state
// repo) — the only per-repo source (no repo list anywhere). Here only the pure part; the loaders live in the forge
// providers (forge/github.mjs — variables, forge/forgejo.mjs — the settings file).
// Every repo of cfg.org is in scope by default; a variable only overrides. Lookup chain per key:
//   repo variable  →  org variable (visible to that repo)  →  config.json default (applied downstream).
// A new repo therefore works with zero setup, and an override is a variable edit in GitHub, no commit and
// no redeploy. Variables can't be changed by a PR (only repo/org admins), so a PR can't switch off its own
// review — same reason REVIEW.md is read from the BASE branch.
//
// The result keeps the old `cfg.repos[name]` shape ({ branch, narrative, card, review:{enabled,mode,sync,syncApprove,baseMergeApprove,product,
// contractRepo}, planReview:{componentsRepo} })
// so the downstream consumers (resolveReviewCfg, syncRepoRange) stay untouched. Only keys that are actually
// SET appear in it, so config.json defaults still apply to the rest.

// Source repos (one bot instance serving several docs repos, each with its own review contract / components.md):
//   <prefix>CONTRACT_REPO    `owner/name` of the code-review contract repo (path + ref: review.contractSource, instance-wide)
//   <prefix>COMPONENTS_REPO  `owner/name` of the repo holding components.md (path: planReview.componentsPath, instance-wide)
// Precedence for a repo: this variable (repo → org) > the instance env (BOT_CONTRACT_REPO / BOT_COMPONENTS_REPO) >
// config.json (review.contractSource.repo / planReview.componentsRepo). Anything not `owner/name` is ignored with a
// warning. The bot reads them with the token it mints for THAT repo: no access → the contract load fails (the review
// is retried, as with a missing contract), components.md degrades to "no map".

// Variable names are <prefix><SUFFIX>. config.json → vars.prefix (template default DOCS_BOT_); a fork that
// renames its prefix lists the old one in vars.fallbackPrefixes, so variables already set keep working.
export const DEFAULT_VAR_PREFIX = 'DOCS_BOT_';

// suffix → where it lands in the meta object + how it's parsed.
const KEYS = [
  { suffix: 'REVIEW', path: ['review', 'enabled'], parse: parseBool },
  { suffix: 'REVIEW_MODE', path: ['review', 'mode'], parse: parseMode },
  { suffix: 'REVIEW_SYNC', path: ['review', 'sync'], parse: parseBool },
  { suffix: 'REVIEW_SYNC_APPROVE', path: ['review', 'syncApprove'], parse: parseBool },
  { suffix: 'REVIEW_BASE_MERGE_APPROVE', path: ['review', 'baseMergeApprove'], parse: parseBool },
  { suffix: 'PRODUCT', path: ['review', 'product'], parse: parseText },
  { suffix: 'CONTRACT_REPO', path: ['review', 'contractRepo'], parse: parseRepo },
  { suffix: 'REQUIREMENTS_REPO', path: ['review', 'requirementsRepo'], parse: parseRepo },
  { suffix: 'COMPONENTS_REPO', path: ['planReview', 'componentsRepo'], parse: parseRepo },
  { suffix: 'CARD', path: ['card'], parse: parseBool },
  { suffix: 'BRANCH', path: ['branch'], parse: parseText },
  { suffix: 'NARRATIVE', path: ['narrative'], parse: parseText },
];

// undefined = "not a valid value" → ignored with a warning (falls through to the next layer).
export function parseBool(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (['true', 'on', '1', 'yes'].includes(s)) return true;
  if (['false', 'off', '0', 'no'].includes(s)) return false;
  return undefined;
}
function parseMode(v) {
  const s = String(v ?? '').trim().toLowerCase();
  return s === 'code' || s === 'plan' ? s : undefined;
}
function parseText(v) {
  const s = String(v ?? '').trim();
  return s || undefined;
}
// `owner/name` only (no URL, no path, no ref) — the forge APIs take exactly that.
export function parseRepo(v) {
  const s = String(v ?? '').trim();
  const m = /^([A-Za-z0-9][A-Za-z0-9_.-]*)\/([A-Za-z0-9_.-]+)$/.exec(s);
  return m && m[2] !== '.' && m[2] !== '..' ? s : undefined;
}

// Pure. repoVars / orgVars: { NAME: value }. Returns the meta object, where each set key came from
// (sources: { 'review.enabled': 'repo' | 'org' }) and warnings for values that didn't parse.
// Lookup order per key: repo <prefix>, repo <fallback…>, org <prefix>, org <fallback…> — a repo override
// always beats the org one, whichever prefix it uses.
export function resolveRepoMeta({ repoVars = {}, orgVars = {}, prefix = DEFAULT_VAR_PREFIX, fallbackPrefixes = [] } = {}) {
  const meta = {};
  const sources = {};
  const warnings = [];
  const prefixes = [...new Set([prefix, ...(fallbackPrefixes || [])].filter(Boolean))];
  for (const k of KEYS) {
    let found = false;
    for (const [layer, vars] of [['repo', repoVars], ['org', orgVars]]) {
      for (const pfx of prefixes) {
        const name = pfx + k.suffix;
        if (!(name in vars)) continue;
        const val = k.parse(vars[name]);
        if (val === undefined) {
          warnings.push(`${layer} variable ${name}=${JSON.stringify(vars[name])} is not a valid value — ignored`);
          continue;
        }
        let o = meta;
        for (const p of k.path.slice(0, -1)) o = o[p] ??= {};
        o[k.path.at(-1)] = val;
        sources[k.path.join('.')] = layer;
        found = true;
        break;
      }
      if (found) break;
    }
  }
  return { meta, sources, warnings };
}

// Card sync is on unless switched off: repo/org variable → config.json `card.enabled` → true.
export function cardEnabled(cfg, meta) {
  return meta?.card ?? cfg.card?.enabled ?? true;
}

// Is this PR head branch a fork's upstream sync (dev-sync-forks skill names them `sync/upstream-<date>`)?
export function isSyncBranch(ref, prefix = 'sync/upstream') {
  return !!ref && ref.startsWith(prefix);
}

export function sameOrg(owner, org) {
  return !!owner && !!org && owner.toLowerCase() === org.toLowerCase();
}

// Settings from a file (Forgejo: `bot/settings.json` in the state repo — Actions variables are not something to rely on there).
// The key names are the variables' names: { "vars": { "<prefix>REVIEW": "true" }, "repos": { "<repo>": { … } } }.
// vars is the organization layer, repos.<repo> the repo layer; the rest is as with variables (resolveRepoMeta). Broken
// JSON gives the config defaults and a warning: the file is edited by hand, and a typo must not silence the bot. Pure.
export function resolveSettingsFile(text, cfg, repoName) {
  let file;
  try {
    file = JSON.parse(text ?? '{}') || {};
  } catch (e) {
    return { meta: {}, sources: {}, warnings: [`settings file is not valid JSON (${e.message}) — using defaults`] };
  }
  const prefix = cfg.vars?.prefix || DEFAULT_VAR_PREFIX;
  return resolveRepoMeta({ repoVars: file.repos?.[repoName] || {}, orgVars: file.vars || {}, prefix, fallbackPrefixes: cfg.vars?.fallbackPrefixes });
}
