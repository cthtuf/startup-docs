// Per-repo bot settings from GitHub Actions VARIABLES — the only per-repo source (no repo list anywhere).
// Every repo of cfg.org is in scope by default; a variable only overrides. Lookup chain per key:
//   repo variable  →  org variable (visible to that repo)  →  config.json default (applied downstream).
// A new repo therefore works with zero setup, and an override is a variable edit in GitHub, no commit and
// no redeploy. Variables can't be changed by a PR (only repo/org admins), so a PR can't switch off its own
// review — same reason REVIEW.md is read from the BASE branch.
//
// The result keeps the old `cfg.repos[name]` shape ({ branch, narrative, card, review:{enabled,mode,sync,syncApprove,baseMergeApprove,product} })
// so the downstream consumers (resolveReviewCfg, syncRepoRange) stay untouched. Only keys that are actually
// SET appear in it, so config.json defaults still apply to the rest.

import { gh } from './core.mjs';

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

// GET a paginated variables list → { NAME: value }. 404 = none. 401/403 = no access (App permission
// "Variables: Read" missing or not yet approved) → empty + a warning, so a permission slip degrades to the
// config defaults instead of stopping the bot org-wide. Anything else (5xx, network) THROWS → the queue
// redelivers, like every other transient GitHub failure.
async function listVars(token, path, warnings) {
  const out = {};
  for (let page = 1; page <= 10; page++) {
    let r;
    try {
      r = await gh(token, `${path}?per_page=30&page=${page}`);
    } catch (e) {
      const status = Number(/-> (\d{3})/.exec(e.message)?.[1]);
      if (status === 401 || status === 403) {
        warnings.push(`${path}: ${status} — variables unreadable, using defaults`);
        return out;
      }
      throw e;
    }
    const vars = r?.variables || [];
    for (const v of vars) out[v.name] = v.value;
    if (vars.length < 30) break;
  }
  return out;
}

// I/O. Settings for ONE repo: two GitHub calls (repo variables + org variables shared with the repo).
export async function loadRepoMeta(token, cfg, repoName) {
  const full = `${cfg.org}/${repoName}`;
  const warnings = [];
  const [repoVars, orgVars] = await Promise.all([
    listVars(token, `/repos/${full}/actions/variables`, warnings),
    listVars(token, `/repos/${full}/actions/organization-variables`, warnings),
  ]);
  const res = resolveRepoMeta({ repoVars, orgVars, prefix: cfg.vars?.prefix || DEFAULT_VAR_PREFIX, fallbackPrefixes: cfg.vars?.fallbackPrefixes });
  return { ...res, warnings: [...warnings, ...res.warnings] };
}

// Every non-archived repo of cfg.org the App's installation can see — what reconcile/effective walk now that
// there is no repo list. The installation is org-wide ("all repositories"), so this is the whole org.
export async function listOrgRepos(token, cfg) {
  const names = [];
  for (let page = 1; page <= 20; page++) {
    const r = await gh(token, `/installation/repositories?per_page=100&page=${page}`);
    const repos = r?.repositories || [];
    for (const x of repos) {
      if (x.archived || x.disabled || !sameOrg(x.owner?.login, cfg.org)) continue;
      names.push(x.name);
    }
    if (repos.length < 100) break;
  }
  return names.sort((a, b) => a.localeCompare(b));
}
