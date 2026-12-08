// Offline tests for config.mjs: config.json defaults + config.local.json overlay (deep merge), env fallbacks,
// branding/placeholders, and a guard that the template bot/ carries no instance brand.
// Run: node bot/config.test.mjs
import './test-env.mjs'; // template defaults, not the fork's config.local.json
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deepMerge, loadConfig, applyEnvFallbacks, brand, cardBlockName, promptPlaceholders, fillPlaceholders, productNames } from './config.mjs';

let failed = 0;
function ok(cond, name) {
  console.log(`${cond ? '✓' : '✗'} ${name}`);
  if (!cond) failed++;
}
const here = (f) => new URL(`./${f}`, import.meta.url);

// --- deepMerge ---
{
  const base = { a: 1, o: { x: 1, y: 2, deep: { k: 'v' } }, arr: [1, 2], n: 'keep' };
  const m = deepMerge(base, { o: { y: 3, deep: { k2: 'w' } }, arr: [9], n: null, extra: true });
  ok(m.a === 1 && m.o.x === 1 && m.o.y === 3 && m.o.deep.k === 'v' && m.o.deep.k2 === 'w', 'deepMerge: objects merge key by key, at any depth');
  ok(JSON.stringify(m.arr) === '[9]', 'deepMerge: arrays are replaced, not concatenated');
  ok(m.n === null && m.extra === true, 'deepMerge: null replaces a default, new keys are added');
  ok(base.o.y === 2 && base.o.deep.k2 === undefined, 'deepMerge: inputs are not mutated');
}

// --- template defaults: neutral, sections that need an instance value are off ---
const dir = mkdtempSync(join(tmpdir(), 'docs-bot-config-'));
const none = join(dir, 'no-such-local.json');
const def = loadConfig({ localPath: none, env: {} });
ok(def.org === null && def.stateRepo === null, 'defaults: org and stateRepo unset (the fork sets them)');
ok(def.review.contractSource === null && def.review.requirements.repo === null && def.planReview.componentsRepo === null,
  'defaults: contract / requirements / components sources unset → those sections are skipped');
ok(def.digest.planRepo === null && def.digest.products.prefixes.length === 0, 'defaults: no plan repo, no products');
ok(def.vars.prefix === 'DOCS_BOT_' && def.review.command === '/docs-review', 'defaults: neutral variable prefix and review command');
ok(cardBlockName(def) === 'docs-bot:card' && def.claudeMarkers.start.startsWith('<!-- docs-bot:context:start'), 'defaults: neutral card/context markers');

// --- config.local.json overrides the defaults ---
{
  const local = join(dir, 'config.local.json');
  writeFileSync(local, JSON.stringify({
    org: 'acme',
    stateRepo: 'acme/docs',
    brand: { tag: 'acme', marker: 'acme-bot', docsRepo: 'acme/docs' },
    cardMarkers: { start: '<!-- acme:card:start (managed) -->', end: '<!-- acme:card:end -->' },
    vars: { prefix: 'ACME_BOT_' },
    review: { command: '/acme-review', contractSource: { repo: 'acme/dev-kit', path: 'contract.md', ref: null } },
    digest: { planRepo: 'acme/docs', products: { prefixes: [{ prefix: 'shop-', product: 'Shop' }], names: { ru: { Shop: 'Магазин' } } } },
  }));
  const c = loadConfig({ localPath: local, env: { BOT_ORG: 'ignored', GITHUB_REPOSITORY: 'ignored/repo' } });
  ok(c.org === 'acme' && c.stateRepo === 'acme/docs', 'local: org / stateRepo from config.local.json win over env');
  ok(c.review.command === '/acme-review' && c.review.contractSource.repo === 'acme/dev-kit', 'local: review values overridden');
  ok(c.review.minConfidence === def.review.minConfidence && c.review.requirements.enabled === false, 'local: untouched review defaults survive the merge');
  ok(c.vars.prefix === 'ACME_BOT_' && Array.isArray(c.vars.fallbackPrefixes), 'local: vars.prefix overridden, fallbackPrefixes kept');
  ok(cardBlockName(c) === 'acme:card', 'local: card block name follows the markers');
  const b = brand(c);
  ok(b.tag === 'acme' && b.marker === 'acme-bot' && b.docsRepo === 'acme/docs' && b.name === 'doc-bot', 'local: brand merges over defaults');
  ok(c.digest.products.fallback === 'Platform' && c.digest.products.names.ru.Shop === 'Магазин', 'local: products merge, fallback kept');
  const ph = promptPlaceholders(c);
  ok(ph.ORG === 'acme' && ph.PRODUCT === 'Shop' && ph.PRODUCT_TITLES === '"Shop", "Platform"', 'placeholders: org and products from the config');
  ok(ph.PRODUCT_NAMES === 'as written in the input', 'placeholders: en — product names as configured');
  ok(promptPlaceholders(c, 'ru').PRODUCT_NAMES === 'Shop — Магазин, Platform — Платформа', 'placeholders (ru locale): Russian product names from config + dictionary');
  ok(fillPlaceholders('{{ECOSYSTEM}} / {{ORG}} / {{UNKNOWN}}', c) === 'Platform / acme / {{UNKNOWN}}', 'fillPlaceholders: known keys only');
}

// --- env fallbacks when the config leaves org / stateRepo unset ---
{
  const a = applyEnvFallbacks({ org: null, stateRepo: null }, { GITHUB_REPOSITORY_OWNER: 'gh-owner', GITHUB_REPOSITORY: 'gh-owner/docs' });
  ok(a.org === 'gh-owner' && a.stateRepo === 'gh-owner/docs', 'env: GitHub Actions owner/repo fill unset values');
  const b = applyEnvFallbacks({ org: null, stateRepo: null }, { BOT_ORG: 'o', BOT_STATE_REPO: 'o/s', GITHUB_REPOSITORY_OWNER: 'x', GITHUB_REPOSITORY: 'x/y' });
  ok(b.org === 'o' && b.stateRepo === 'o/s', 'env: BOT_ORG / BOT_STATE_REPO beat the GitHub Actions values');
  const c = applyEnvFallbacks({ org: null, stateRepo: null }, {});
  ok(c.org === null && c.stateRepo === null, 'env: nothing set → stays null');
}

// --- placeholders without products ---
{
  const ph = promptPlaceholders(def);
  ok(productNames(def).products.length === 0 && ph.PRODUCT === 'Product' && ph.PRODUCT_ITEMS.startsWith('"Platform: …"'), 'placeholders: no products → fallback only');
  ok(ph.ORG === '<org>', 'placeholders: org unset → <org>');
}

// --- the example local config is valid JSON and only overrides known sections ---
{
  const ex = JSON.parse(readFileSync(here('config.local.example.json'), 'utf8'));
  const base = JSON.parse(readFileSync(here('config.json'), 'utf8'));
  const unknown = Object.keys(ex).filter((k) => !(k in base));
  ok(unknown.length === 0, `config.local.example.json: only keys known to config.json${unknown.length ? ` (${unknown.join(', ')})` : ''}`);
  const merged = loadConfig({ localPath: here('config.local.example.json'), env: {} });
  ok(!!merged.org && !!merged.stateRepo && !!merged.review.contractSource?.repo && !!merged.digest.planRepo,
    'config.local.example.json: fills every instance value the template leaves unset');
}

// --- brand guard: the template bot/ carries no instance (company / product) names ---
// The pattern is assembled from pieces so this file does not match itself.
{
  const words = [['AI', '-37'], ['ai', '37'], ['AI', '37'], ['sp', '-ai'], ['pd', '-ai'], ['graph', 'ema'], ['polimet', 'rika'], ['min', 'stroy'], ['sp', 'ai'], ['pd', 'ai'], ['\u041f\u043e\u043b\u0438\u043c\u0435\u0442', '\u0440\u0438\u043a'], ['\u0413\u0440\u0430\u0444', '\u0435\u043c'], ['time', 'web']]
    .map((p) => p.join(''));
  const re = new RegExp(words.join('|'), 'i');
  const allowed = new Set(['config.local.example.json', 'config.local.json']);
  const root = new URL('.', import.meta.url).pathname;
  const files = [];
  const walk = (d) => {
    for (const f of readdirSync(d)) {
      if (f === 'node_modules' || f.startsWith('.')) continue;
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else files.push(p);
    }
  };
  walk(root);
  const hits = [];
  for (const p of files) {
    const rel = p.slice(root.length);
    if (allowed.has(rel)) continue;
    readFileSync(p, 'utf8').split('\n').forEach((line, i) => { if (re.test(line)) hits.push(`${rel}:${i + 1}`); });
  }
  ok(hits.length === 0, `brand guard: no instance names in bot/ (except config.local*.json)${hits.length ? ` — ${hits.slice(0, 10).join(', ')}` : ''}`);
}

console.log(failed ? `\nFAIL — ${failed} check(s)` : '\nPASS — config');
process.exit(failed ? 1 : 0);
