// Bot configuration: `config.json` (neutral template defaults) deep-merged with an optional `config.local.json`
// (owned by the fork that runs the bot; absent in the template — see config.local.example.json). Objects merge
// key by key, everything else (arrays, strings, null) in the local file replaces the default as a whole.
//
// A few instance values may also come from the environment when the config leaves them unset (null):
//   org        ← BOT_ORG, else GITHUB_REPOSITORY_OWNER (set in GitHub Actions)
//   stateRepo  ← BOT_STATE_REPO, else GITHUB_REPOSITORY (the repo the workflow runs in)
// The config always wins over the environment, so a fork that sets them in config.local.json is unaffected.
//
// INSTANCE values (applyInstanceEnv) are the other way round — they win over the config: a fork's config.local.json
// describes its GitHub instance, and a Forgejo instance of the same fork differs only by its environment.
//   review.botLogin              ← BOT_LOGIN (the bot's login; required for Forgejo — the bot recognises itself by it)
//   review.contractSource.repo   ← BOT_CONTRACT_REPO (the review contract repo; the path comes from the config)
//   planReview.componentsRepo    ← BOT_COMPONENTS_REPO
//     (both repos may be overridden per docs repo by <prefix>CONTRACT_REPO / <prefix>COMPONENTS_REPO — repo-settings.mjs)
//   sweep.enabled                ← BOT_SWEEP (true/false) — walk of open PRs without a review (sweep.mjs)
//   org / stateRepo              ← BOT_ORG / BOT_STATE_REPO — only with FORGE=forgejo
import { readFileSync, existsSync } from 'node:fs';
import { MESSAGES } from './messages.mjs';

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Pure. Returns a new object; neither argument is mutated.
export function deepMerge(base, over) {
  if (!isPlainObject(base) || !isPlainObject(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = isPlainObject(v) && isPlainObject(base[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

// Pure over `env`: fill org / stateRepo from the environment when the merged config left them unset.
export function applyEnvFallbacks(cfg, env = process.env) {
  const out = { ...cfg };
  if (!out.org) out.org = env.BOT_ORG || env.GITHUB_REPOSITORY_OWNER || null;
  if (!out.stateRepo) out.stateRepo = env.BOT_STATE_REPO || env.GITHUB_REPOSITORY || null;
  return out;
}

function parseFlag(v) {
  return ({ true: true, '1': true, on: true, false: false, '0': false, off: false })[String(v ?? '').trim().toLowerCase()];
}

// Instance variable → config edit. forgejoOnly — applied only with FORGE=forgejo.
const INSTANCE_ENV = [
  { name: 'BOT_LOGIN', set: (c, v) => ({ ...c, review: { ...c.review, botLogin: v } }) },
  { name: 'BOT_CONTRACT_REPO', set: (c, v) => ({ ...c, review: { ...c.review, contractSource: { ...c.review?.contractSource, repo: v } } }) },
  { name: 'BOT_COMPONENTS_REPO', set: (c, v) => ({ ...c, planReview: { ...c.planReview, componentsRepo: v } }) },
  { name: 'BOT_SWEEP', parse: parseFlag, set: (c, v) => ({ ...c, sweep: { ...c.sweep, enabled: v } }) },
  { name: 'BOT_ORG', forgejoOnly: true, set: (c, v) => ({ ...c, org: v }) },
  { name: 'BOT_STATE_REPO', forgejoOnly: true, set: (c, v) => ({ ...c, stateRepo: v }) },
];

// Pure over `env`. A GitHub instance does not set these variables, so its behaviour does not change.
export function applyInstanceEnv(cfg, env = process.env) {
  const forgejo = String(env.FORGE || '').trim().toLowerCase() === 'forgejo';
  return INSTANCE_ENV.reduce((c, k) => {
    const v = k.parse ? k.parse(env[k.name]) : env[k.name] || undefined;
    return v === undefined || (k.forgejoOnly && !forgejo) ? c : k.set(c, v);
  }, cfg);
}

// I/O. `basePath` / `localPath` exist for tests; by default both files sit next to this module.
// BOT_CONFIG_LOCAL points at another local file (e.g. a mounted ConfigMap) instead of ./config.local.json;
// BOT_CONFIG_LOCAL=none ignores the local file (the offline tests run on the template defaults, test-env.mjs).
function defaultLocalPath(env = process.env) {
  if (env.BOT_CONFIG_LOCAL === 'none') return null;
  return env.BOT_CONFIG_LOCAL || new URL('./config.local.json', import.meta.url);
}

export function loadConfig({
  basePath = new URL('./config.json', import.meta.url),
  localPath = defaultLocalPath(),
  env = process.env,
} = {}) {
  const base = readJson(basePath);
  const local = localPath && existsSync(localPath) ? readJson(localPath) : null;
  return applyInstanceEnv(applyEnvFallbacks(local ? deepMerge(base, local) : base, env), env);
}

export const CONFIG = loadConfig();

// --- Branding: everything instance-specific the bot writes into texts ----------------------------------------

// The README block name (e.g. `docs-bot:card`) — derived from the card start marker, so it can't drift from it.
export function cardBlockName(cfg = CONFIG) {
  return /<!--\s*([\w.-]+:[\w.-]+):start/.exec(cfg.cardMarkers?.start || '')?.[1] || 'docs-bot:card';
}

export function brand(cfg = CONFIG) {
  const b = cfg.brand || {};
  return {
    name: b.name || 'doc-bot',
    tag: b.tag || 'docs-bot',
    marker: b.marker || 'docs-bot',
    userAgent: b.userAgent || 'docs-bot',
    ecosystem: b.ecosystem || 'Platform',
    docsRepo: b.docsRepo || null,
    skillsPlugin: b.skillsPlugin || null,
    sharedPackages: b.sharedPackages || 'npm / PyPI',
    forkRepos: b.forkRepos || '`<product>-*`',
    cardBlock: cardBlockName(cfg),
  };
}

// Products of the digest in config order, the fallback ("Platform") last.
export function productNames(cfg = CONFIG) {
  const p = cfg.digest?.products || {};
  const names = [...(p.prefixes || []).map((r) => r.product), ...Object.values(p.overrides || {})];
  const fallback = p.fallback || 'Platform';
  return { products: [...new Set(names)].filter((n) => n !== fallback), fallback };
}

// Product names in the output language `lang`: the bot dictionary (messages.mjs → digest.productNames) merged
// with config.json → digest.products.names.<lang>. Pure over cfg.
export function localProductNames(cfg = CONFIG, lang = 'en') {
  const entry = MESSAGES[lang]?.['digest.productNames'];
  return entry ? entry({ productNames: cfg.digest?.products?.names || {} }) : {};
}

// Prompt placeholders besides {{OUTPUT_LANGUAGE}} / {{VERDICT_*}} (i18n.mjs). Pure over cfg.
export function promptPlaceholders(cfg = CONFIG, lang = 'en') {
  const b = brand(cfg);
  const { products, fallback } = productNames(cfg);
  const local = localProductNames(cfg, lang);
  const pairs = [...products, fallback].filter((n) => local[n] && local[n] !== n).map((n) => `${n} — ${local[n]}`);
  return {
    ECOSYSTEM: b.ecosystem,
    ORG: cfg.org || '<org>',
    SHARED_PACKAGES: b.sharedPackages,
    FORK_REPOS: b.forkRepos,
    PRODUCT: products[0] || 'Product',
    PRODUCT_ITEMS: [...products, fallback].map((n) => `"${n}: …"`).join(', ') + ` (${fallback} — common to all products)`,
    PRODUCT_TITLES: [...products, fallback].map((n) => `"${n}"`).join(', '),
    PRODUCT_NAMES: pairs.length ? pairs.join(', ') : 'as written in the input',
    FALLBACK_PRODUCT: fallback,
  };
}

export function fillPlaceholders(text, cfg = CONFIG, lang = 'en') {
  let s = String(text);
  for (const [k, v] of Object.entries(promptPlaceholders(cfg, lang))) s = s.replaceAll(`{{${k}}}`, v);
  return s;
}
