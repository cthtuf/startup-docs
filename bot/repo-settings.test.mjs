// Offline tests for repo-settings.mjs — per-repo overrides from DOCS_BOT_* variables (repo → org → config).
// fetch is stubbed; no token, no network.
//
//   node bot/repo-settings.test.mjs

import './test-env.mjs'; // template defaults, not the fork's config.local.json
import {
  parseBool, parseRepo, resolveRepoMeta, resolveSettingsFile, cardEnabled, isSyncBranch, sameOrg,
} from './repo-settings.mjs';
import { loadRepoMeta, listOrgRepos } from './forge/github.mjs';
import { resolveReviewCfg } from './review.mjs';

let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? '✓' : '✗'} ${msg}`); if (!cond) failures++; };

// --- parseBool ---
ok(['true', 'TRUE', ' on ', '1', 'yes'].every((v) => parseBool(v) === true), 'parseBool: true/on/1/yes (any case, trimmed)');
ok(['false', 'Off', '0', 'no'].every((v) => parseBool(v) === false), 'parseBool: false/off/0/no');
ok(['', 'maybe', undefined, null].every((v) => parseBool(v) === undefined), 'parseBool: junk/empty → undefined (ignored)');

// --- resolveRepoMeta: layer precedence ---
{
  const r = resolveRepoMeta({});
  ok(JSON.stringify(r.meta) === '{}' && JSON.stringify(r.sources) === '{}' && !r.warnings.length, 'resolveRepoMeta: no variables → empty meta (config defaults apply downstream)');
}
{
  const r = resolveRepoMeta({ orgVars: { DOCS_BOT_REVIEW: 'true', DOCS_BOT_CARD: 'true', DOCS_BOT_REVIEW_SYNC: 'false', DOCS_BOT_REVIEW_MODE: 'code' } });
  ok(r.meta.review.enabled === true && r.meta.card === true && r.meta.review.sync === false && r.meta.review.mode === 'code', 'resolveRepoMeta: org variables apply to a repo without its own');
  ok(r.sources['review.enabled'] === 'org' && r.sources.card === 'org', 'resolveRepoMeta: sources say org');
}
{
  const r = resolveRepoMeta({ repoVars: { DOCS_BOT_REVIEW_BASE_MERGE_APPROVE: 'false' } });
  ok(r.meta.review.baseMergeApprove === false && r.sources['review.baseMergeApprove'] === 'repo', 'resolveRepoMeta: DOCS_BOT_REVIEW_BASE_MERGE_APPROVE → review.baseMergeApprove');
  ok(resolveReviewCfg({ review: {}, repos: { x: r.meta } }, 'x').baseMergeApprove === false, 'resolveReviewCfg: DOCS_BOT_REVIEW_BASE_MERGE_APPROVE=false turns base-merge re-approval off');
  ok(resolveReviewCfg({ review: {}, repos: { x: resolveRepoMeta({}).meta } }, 'x').baseMergeApprove === true, 'resolveReviewCfg: base-merge re-approval is on by default');
}
{
  const r = resolveRepoMeta({ repoVars: { DOCS_BOT_REVIEW_SYNC_APPROVE: 'false' }, orgVars: { DOCS_BOT_REVIEW_SYNC: 'false' } });
  ok(r.meta.review.syncApprove === false && r.meta.review.sync === false && r.sources['review.syncApprove'] === 'repo', 'resolveRepoMeta: DOCS_BOT_REVIEW_SYNC_APPROVE is a separate key from DOCS_BOT_REVIEW_SYNC');
  ok(resolveReviewCfg({ review: {}, repos: { x: r.meta } }, 'x').syncApprove === false, 'resolveReviewCfg on variable meta: DOCS_BOT_REVIEW_SYNC_APPROVE=false turns sync auto-approve off');
  ok(resolveReviewCfg({ review: {}, repos: { x: resolveRepoMeta({}).meta } }, 'x').syncApprove === true, 'resolveReviewCfg: no variable → sync auto-approve on');
}
{
  const r = resolveRepoMeta({
    repoVars: { DOCS_BOT_REVIEW_MODE: 'plan', DOCS_BOT_CARD: 'false' },
    orgVars: { DOCS_BOT_REVIEW_MODE: 'code', DOCS_BOT_CARD: 'true', DOCS_BOT_REVIEW: 'true' },
  });
  ok(r.meta.review.mode === 'plan' && r.meta.card === false, 'resolveRepoMeta: repo variable beats org variable (docs: plan, no card)');
  ok(r.meta.review.enabled === true && r.sources['review.enabled'] === 'org', 'resolveRepoMeta: unset repo key still falls through to org');
  ok(r.sources['review.mode'] === 'repo' && r.sources.card === 'repo', 'resolveRepoMeta: sources say repo for repo-level keys');
}
{
  const r = resolveRepoMeta({ repoVars: { DOCS_BOT_REVIEW: 'yep', DOCS_BOT_REVIEW_MODE: 'deep' }, orgVars: { DOCS_BOT_REVIEW: 'false' } });
  ok(r.meta.review.enabled === false && r.sources['review.enabled'] === 'org', 'resolveRepoMeta: invalid repo value is ignored → org value wins');
  ok(r.meta.review.mode === undefined, 'resolveRepoMeta: invalid mode with no fallback layer → unset');
  ok(r.warnings.length === 2 && r.warnings.every((w) => w.includes('ignored')), 'resolveRepoMeta: one warning per invalid value');
}
{
  const r = resolveRepoMeta({ repoVars: { DOCS_BOT_BRANCH: ' dev ', DOCS_BOT_NARRATIVE: 'ecosystem/v2/04-a2a-conventions.md', DOCS_BOT_UNKNOWN: 'x', CI_RUNNER: '[]' } });
  ok(r.meta.branch === 'dev' && r.meta.narrative === 'ecosystem/v2/04-a2a-conventions.md', 'resolveRepoMeta: BRANCH (trimmed) and NARRATIVE land in the old meta shape');
  ok(!('UNKNOWN' in r.meta) && Object.keys(r.meta).length === 2, 'resolveRepoMeta: unknown / foreign variables are ignored');
  const e = resolveRepoMeta({ repoVars: { DOCS_BOT_BRANCH: '   ' } });
  ok(e.meta.branch === undefined && e.warnings.length === 1, 'resolveRepoMeta: blank BRANCH ignored with a warning (default branch stays)');
}
{
  const r = resolveRepoMeta({ repoVars: { DOCS_BOT_PRODUCT: ' alpha ' }, orgVars: { DOCS_BOT_PRODUCT: 'all' } });
  ok(r.meta.review.product === 'alpha' && r.sources['review.product'] === 'repo', 'resolveRepoMeta: DOCS_BOT_PRODUCT (trimmed) → review.product, repo beats org');
  ok(resolveReviewCfg({ review: {}, repos: { x: r.meta } }, 'x').product === 'alpha', 'resolveReviewCfg: product passes through from DOCS_BOT_PRODUCT');
  ok(resolveReviewCfg({ review: {}, repos: { x: resolveRepoMeta({}).meta } }, 'x').product === null, 'resolveReviewCfg: no DOCS_BOT_PRODUCT → product null (requirements/all only)');
  const blank = resolveRepoMeta({ repoVars: { DOCS_BOT_PRODUCT: '  ' } });
  ok(blank.meta.review?.product === undefined && blank.warnings.length === 1, 'resolveRepoMeta: blank DOCS_BOT_PRODUCT ignored with a warning');
}
// --- CONTRACT_REPO / COMPONENTS_REPO: per-repo source repos (owner/name only) ---
ok(['acme/kit', ' acme/kit-2 ', 'a.b/c_d.e'].every((v) => parseRepo(v) === String(v).trim()), 'parseRepo: owner/name (trimmed)');
ok(['', 'acme', 'acme/', '/kit', 'acme/kit/x', 'https://host/acme/kit', 'acme/kit@main', 'acme/..', 'ac me/kit', undefined].every((v) => parseRepo(v) === undefined),
  'parseRepo: anything but owner/name → undefined (ignored)');
{
  const r = resolveRepoMeta({ repoVars: { X_CONTRACT_REPO: 'beta/kit', X_COMPONENTS_REPO: 'nope' }, orgVars: { X_COMPONENTS_REPO: 'org/kit', X_CONTRACT_REPO: 'org/kit' }, prefix: 'X_' });
  ok(r.meta.review.contractRepo === 'beta/kit' && r.sources['review.contractRepo'] === 'repo', 'resolveRepoMeta: X_CONTRACT_REPO → review.contractRepo, repo beats org');
  ok(r.meta.planReview.componentsRepo === 'org/kit' && r.sources['planReview.componentsRepo'] === 'org', 'resolveRepoMeta: invalid repo X_COMPONENTS_REPO ignored → org value');
  ok(r.warnings.length === 1 && r.warnings[0].includes('X_COMPONENTS_REPO'), 'resolveRepoMeta: one warning for the invalid repo value');
  const f = resolveSettingsFile(JSON.stringify({ repos: { docs: { DOCS_BOT_CONTRACT_REPO: 'beta/kit', DOCS_BOT_COMPONENTS_REPO: 'beta/kit' } } }), {}, 'docs');
  ok(f.meta.review.contractRepo === 'beta/kit' && f.meta.planReview.componentsRepo === 'beta/kit', 'resolveSettingsFile (Forgejo): the same names in bot/settings.json');
}
// --- REQUIREMENTS_REPO: the requirements repo of a code repo (one instance, several products' docs repos) ---
{
  const r = resolveRepoMeta({ repoVars: { X_REQUIREMENTS_REPO: 'acme/alpha-docs' }, orgVars: { X_REQUIREMENTS_REPO: 'acme/docs' }, prefix: 'X_' });
  ok(r.meta.review.requirementsRepo === 'acme/alpha-docs' && r.sources['review.requirementsRepo'] === 'repo', 'resolveRepoMeta: X_REQUIREMENTS_REPO → review.requirementsRepo, repo beats org');
  const bad = resolveRepoMeta({ repoVars: { X_REQUIREMENTS_REPO: 'https://host/acme/docs' }, orgVars: { X_REQUIREMENTS_REPO: 'acme/docs' }, prefix: 'X_' });
  ok(bad.meta.review.requirementsRepo === 'acme/docs' && bad.warnings.length === 1, 'resolveRepoMeta: invalid X_REQUIREMENTS_REPO ignored with a warning → org value');
  const f = resolveSettingsFile(JSON.stringify({ vars: { DOCS_BOT_REQUIREMENTS_REPO: 'acme/alpha-docs' } }), {}, 'svc');
  ok(f.meta.review.requirementsRepo === 'acme/alpha-docs', 'resolveSettingsFile (Forgejo): REQUIREMENTS_REPO at the organization layer');
  const cfg = { review: { requirements: { enabled: true, repo: 'acme/docs' } } };
  ok(resolveReviewCfg({ ...cfg, repos: { svc: r.meta } }, 'svc').requirementsRepo === 'acme/alpha-docs', 'resolveReviewCfg: per-repo REQUIREMENTS_REPO beats review.requirements.repo');
  ok(resolveReviewCfg({ ...cfg, repos: { svc: {} } }, 'svc').requirementsRepo === 'acme/docs', 'resolveReviewCfg: no variable → review.requirements.repo');
  ok(resolveReviewCfg({ review: {} }, 'svc').requirementsRepo === null, 'resolveReviewCfg: neither → null');
}
// Precedence: per-repo variable > instance env (BOT_CONTRACT_REPO / BOT_COMPONENTS_REPO) > config.json.
{
  const { applyInstanceEnv } = await import('./config.mjs');
  const base = { review: { contractSource: { repo: 'cfg/kit', path: 'c.md', ref: null } }, planReview: { componentsRepo: 'cfg/kit' } };
  const env = applyInstanceEnv(base, { BOT_CONTRACT_REPO: 'env/kit', BOT_COMPONENTS_REPO: 'env/kit' });
  const per = resolveRepoMeta({ repoVars: { DOCS_BOT_CONTRACT_REPO: 'beta/kit', DOCS_BOT_COMPONENTS_REPO: 'beta/comp' } }).meta;
  const none = resolveRepoMeta({}).meta;
  const rcOf = (c, meta) => resolveReviewCfg({ ...c, repos: { docs: meta } }, 'docs');
  ok(rcOf(env, per).contractRepo === 'beta/kit' && rcOf(env, per).componentsRepo === 'beta/comp', 'precedence: per-repo variable beats the instance env');
  ok(rcOf(env, none).contractRepo === 'env/kit' && rcOf(env, none).componentsRepo === 'env/kit', 'precedence: no variable → the instance env');
  ok(rcOf(base, none).contractRepo === 'cfg/kit' && rcOf(base, none).componentsRepo === 'cfg/kit', 'precedence: no variable, no env → config.json');
  ok(rcOf({ review: {}, planReview: {} }, none).contractRepo === null && rcOf({ review: {}, planReview: {} }, none).componentsRepo === null, 'precedence: nothing set → null');
  ok(rcOf(base, per).contractRepo === 'beta/kit' && rcOf({ review: {} }, resolveRepoMeta({ repoVars: { DOCS_BOT_CONTRACT_REPO: 'beta/kit' } }).meta).componentsRepo === null,
    'precedence: the two keys are independent');
}
ok(resolveRepoMeta({ repoVars: { X_REVIEW: 'false' }, prefix: 'X_' }).meta.review.enabled === false, 'resolveRepoMeta: prefix comes from config');
// vars.fallbackPrefixes: a fork that renamed its prefix keeps the old variables working; repo still beats org.
{
  const r = resolveRepoMeta({
    repoVars: { OLD_BOT_CARD: 'false', NEW_BOT_REVIEW_MODE: 'plan', OLD_BOT_REVIEW_MODE: 'code' },
    orgVars: { NEW_BOT_CARD: 'true', OLD_BOT_REVIEW: 'false' },
    prefix: 'NEW_BOT_', fallbackPrefixes: ['OLD_BOT_'],
  });
  ok(r.meta.card === false && r.sources.card === 'repo', 'resolveRepoMeta: fallback prefix on the repo beats the new prefix on the org');
  ok(r.meta.review.mode === 'plan', 'resolveRepoMeta: the main prefix beats a fallback on the same layer');
  ok(r.meta.review.enabled === false && r.sources['review.enabled'] === 'org', 'resolveRepoMeta: fallback prefix read on the org layer too');
  const only = resolveRepoMeta({ repoVars: { OLD_BOT_REVIEW: 'true' }, prefix: 'NEW_BOT_' });
  ok(only.meta.review === undefined, 'resolveRepoMeta: without fallbackPrefixes an old prefix is ignored');
  const bad = resolveRepoMeta({ repoVars: { NEW_BOT_REVIEW: 'maybe', OLD_BOT_REVIEW: 'false' }, prefix: 'NEW_BOT_', fallbackPrefixes: ['OLD_BOT_'] });
  ok(bad.meta.review.enabled === false && bad.warnings.length === 1, 'resolveRepoMeta: invalid value under the main prefix falls through to the fallback');
}

// --- the meta plugs into resolveReviewCfg unchanged ---
{
  const cfg = { review: { enabled: true, mode: 'code' } };
  const { meta } = resolveRepoMeta({ repoVars: { DOCS_BOT_REVIEW_MODE: 'plan' } });
  const rc = resolveReviewCfg({ ...cfg, repos: { docs: meta } }, 'docs');
  ok(rc.enabled === true && rc.mode === 'plan', 'resolveReviewCfg on variable meta: repo mode=plan, enabled from config');
  const off = resolveRepoMeta({ repoVars: { DOCS_BOT_REVIEW: 'false' } }).meta;
  ok(resolveReviewCfg({ ...cfg, repos: { x: off } }, 'x').enabled === false, 'resolveReviewCfg on variable meta: DOCS_BOT_REVIEW=false turns review off');
}

// --- cardEnabled / isSyncBranch / sameOrg ---
ok(cardEnabled({}, {}) === true, 'cardEnabled: default on');
ok(cardEnabled({ card: { enabled: false } }, {}) === false, 'cardEnabled: config default respected');
ok(cardEnabled({ card: { enabled: false } }, { card: true }) === true && cardEnabled({}, { card: false }) === false, 'cardEnabled: variable beats config');
ok(isSyncBranch('sync/upstream-2026-11-02') && isSyncBranch('sync/upstream-20261028'), 'isSyncBranch: both date formats seen in forks');
ok(!isSyncBranch('feat/sync/upstream') && !isSyncBranch(undefined) && !isSyncBranch(''), 'isSyncBranch: prefix only, empty → false');
ok(isSyncBranch('fork-sync/x', 'fork-sync/'), 'isSyncBranch: custom prefix');
ok(sameOrg('acme', 'acme') && !sameOrg('other-org', 'acme') && !sameOrg(undefined, 'acme'), 'sameOrg: case-insensitive, missing owner → false');

// --- loadRepoMeta / listOrgRepos with a stubbed GitHub ---
const realFetch = globalThis.fetch;
const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
const cfg = { org: 'acme', vars: { prefix: 'DOCS_BOT_' } };
const vars = (o) => ({ total_count: Object.keys(o).length, variables: Object.entries(o).map(([name, value]) => ({ name, value })) });
const route = (map) => async (url) => {
  const u = String(url);
  for (const [frag, res] of map) if (u.includes(frag)) return typeof res === 'function' ? res(u) : res;
  return reply(404, { message: 'Not Found' });
};

globalThis.fetch = route([
  ['/actions/organization-variables', reply(200, vars({ DOCS_BOT_REVIEW: 'true', DOCS_BOT_CARD: 'true' }))],
  ['/actions/variables', reply(200, vars({ DOCS_BOT_CARD: 'false', DOCS_BOT_REVIEW_MODE: 'plan' }))],
]);
{
  const r = await loadRepoMeta('t', cfg, 'docs');
  ok(r.meta.card === false && r.meta.review.mode === 'plan' && r.meta.review.enabled === true, 'loadRepoMeta: merges repo + org variables');
  ok(r.sources.card === 'repo' && r.sources['review.enabled'] === 'org' && !r.warnings.length, 'loadRepoMeta: sources + no warnings');
}

globalThis.fetch = route([['/actions/organization-variables', reply(200, vars({ DOCS_BOT_REVIEW: 'true' }))]]);
{
  const r = await loadRepoMeta('t', cfg, 'fresh');
  ok(r.meta.review.enabled === true && !r.warnings.length, 'loadRepoMeta: repo variables 404 → treated as none');
}

globalThis.fetch = route([['/actions/', reply(403, { message: 'Resource not accessible by integration' })]]);
{
  const r = await loadRepoMeta('t', cfg, 'x');
  ok(JSON.stringify(r.meta) === '{}' && r.warnings.length === 2 && r.warnings.every((w) => w.includes('403')), 'loadRepoMeta: 403 (no Variables permission) → defaults + warnings, no throw');
}

globalThis.fetch = route([['/actions/', reply(502, { message: 'Bad Gateway' })]]);
ok(await loadRepoMeta('t', cfg, 'x').then(() => false, () => true), 'loadRepoMeta: 5xx THROWS (queue retries) — not silently defaults');

{
  const page1 = Array.from({ length: 30 }, (_, i) => ({ name: `V${i}`, value: 'x' }));
  globalThis.fetch = route([
    ['/actions/organization-variables', reply(200, vars({}))],
    ['/actions/variables', (u) => (/[?&]page=1$/.test(u) ? reply(200, { variables: page1 }) : reply(200, vars({ DOCS_BOT_CARD: 'false' })))],
  ]);
  const r = await loadRepoMeta('t', cfg, 'many');
  ok(r.meta.card === false, 'loadRepoMeta: paginates past 30 repo variables');
}

{
  const repo = (name, o = {}) => ({ name, archived: !!o.archived, disabled: false, owner: { login: o.owner ?? 'acme' } });
  const full = Array.from({ length: 100 }, (_, i) => repo(`r${String(i).padStart(3, '0')}`));
  globalThis.fetch = route([['/installation/repositories', (u) => reply(200, {
    repositories: /[?&]page=1$/.test(u) ? full : [repo('zeta'), repo('old', { archived: true }), repo('alien', { owner: 'Other' })],
  })]]);
  const names = await listOrgRepos('t', cfg);
  ok(names.length === 101 && names.includes('zeta'), 'listOrgRepos: paginates the installation (100/page)');
  ok(!names.includes('old') && !names.includes('alien'), 'listOrgRepos: skips archived repos and other owners');
}
globalThis.fetch = realFetch;

console.log(`\n${failures ? `FAIL (${failures} failed)` : 'PASS — repo settings'}`);
process.exit(failures ? 1 : 0);
