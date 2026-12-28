// Pure unit tests for the review path's deterministic logic (review.mjs) — NO network, NO token, NO LLM.
// Covers the gate decision, event normalization, dedup, verdict→GitHub mapping, and the CODEOWNERS matcher.
//
//   node bot/review.test.mjs
//
// (The card path's clone.test.mjs / gather.test.mjs are LIVE tests needing a token; this one is offline.)

import './test-env.mjs'; // template defaults, not the fork's config.local.json
import {
  resolveReviewCfg, normalizeEvent, reviewGateDecision, reviewDedupKey, alreadyReviewed,
  parseReviewJson, mapVerdictToGithub, ownersForPaths, buildReviewUserMessage, prDescriptionOf,
  isPlanPR, planFilesOf, extractEcosystemRefs, buildPlanReviewUserMessage, docKindsOf, ecosystemContextDocs, buildPlansIndex,
  heuristicPlanDocs, reReviewSection, priorThreadSection,
  parseVerifyJson, applyVerifyResult, commandGateDecision,
  resolveContractSource, contractConfigured, checkContract, loadReviewContract, handleReviewGate, syncApproveBody,
  VERDICT_LINE, setVerdictLine, effectiveVerdict, isFinding, escalateFindings, applyDeferred, DEFERRED_RULE,
  parseHumanVerifyJson, applyHumanVerifyResult, verifyHumanCall, formatPriorThread,
  handleReviewCommand, runQueuedReview, LLM_UNAVAILABLE_MARKER, llmUnavailableBody, llmUnavailableNoted, llmFailureIsFinal,
  fitReviewPrompt, promptBytes, diffOmittedFiles, coverageNote, promptTooLargeBody, PROMPT_TOO_LARGE_MARKER,
  parseRequirementFile, selectActiveRequirements, renderRequirementsSection, requirementsAttr, loadRequirements,
  coverageGaps, coverageFindings, mergeFindings, requirementsOmitted,
  prSurfaces, declaredSurfaces, surfacesAttr, requirementSurfaces,
  planGateFindings, planGateSection, acFindings, acSection, applyDeterministic,
  specRecordsOf, specBasisCheck, specBasisSection, namedTexts,
} from './review.mjs';
import { planGate } from './ac.mjs';
import { generateKeyPairSync } from 'node:crypto';
import { extractIntroducedIdentifiers, LlmError, llmErrorReason, isTerminalLlmStatus, grepRepo, buildDiffText } from './core.mjs';
import { claimReview, createGithubForge } from './forge/github.mjs';
import { createInbox } from './ingest.mjs';
import { withLlmBalanceRetry } from './review-balance.mjs';
import { openReviewQueue } from './review-queue.mjs';
import { mkdtempSync, rmSync, writeFileSync as writeFileSyncT } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync as spawnSyncT } from 'node:child_process';
import {
  approvedAnchor, changedLines, onlyApprovedLines, walkBaseMerges, baseMergeDecision, baseMergeApproveBody,
} from './base-merge.mjs';

let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? '✓' : '✗'} ${msg}`); if (!cond) failures++; };

const cfg = {
  org: 'acme',
  maxDiffChars: 60000,
  review: {
    enabled: false, ciWorkflow: 'CI', reviewFile: 'REVIEW.md', checkName: null,
    minConfidence: 80, maxComments: 30, ownersFile: '.github/CODEOWNERS',
    botLogin: 'docs-bot[bot]', admins: ['alice'],
  },
  repos: { 'on-repo': { review: { enabled: true } }, 'off-repo': {} },
};

const wr = (o = {}) => ({
  action: o.action ?? 'completed',
  repository: { name: o.repo ?? 'on-repo', owner: { login: o.owner ?? 'acme' } },
  sender: o.sender ?? { type: 'User', login: 'dev' },
  workflow_run: {
    name: o.name ?? 'CI', event: o.ev ?? 'pull_request', conclusion: o.concl ?? 'success',
    head_sha: o.sha ?? 'abc', head_branch: o.headRef ?? 'feat/x', pull_requests: o.prs ?? [{ number: 7, base: { ref: 'main' } }],
  },
});

const prEv = (o = {}) => ({
  action: o.action ?? 'synchronize',
  repository: { name: o.repo ?? 'on-repo', owner: { login: o.owner ?? 'acme' } },
  sender: o.sender ?? { type: 'User', login: 'dev' },
  pull_request: { number: o.num ?? 5, head: { sha: o.sha ?? 'h1', ref: o.headRef ?? 'feat/x' }, base: { ref: o.base ?? 'main' } },
});

// --- resolveReviewCfg: per-repo override wins over global default ---
ok(resolveReviewCfg(cfg, 'on-repo').enabled === true, 'resolveReviewCfg: per-repo enable overrides global false');
ok(resolveReviewCfg(cfg, 'off-repo').enabled === false, 'resolveReviewCfg: falls back to global disabled');
ok(resolveReviewCfg(cfg, 'on-repo').ciWorkflow === 'CI', 'resolveReviewCfg: inherits global ciWorkflow');
ok(resolveReviewCfg(cfg, 'on-repo').botLogin === 'docs-bot[bot]', 'resolveReviewCfg: botLogin from global');
ok(resolveReviewCfg({ ...cfg, review: { ...cfg.review, enabled: true } }, 'never-seen').enabled === true, 'resolveReviewCfg: repo without overrides gets the global default (no repo list)');
ok(resolveReviewCfg(cfg, 'on-repo').sync === false && resolveReviewCfg(cfg, 'on-repo').syncBranchPrefix === 'sync/upstream', 'resolveReviewCfg: sync PRs not LLM-reviewed by default');
ok(resolveReviewCfg(cfg, 'on-repo').syncApprove === true, 'resolveReviewCfg: sync PRs auto-approved by default (syncApprove)');
ok(resolveReviewCfg({ ...cfg, repos: { x: { review: { syncApprove: false } } } }, 'x').syncApprove === false, 'resolveReviewCfg: per-repo syncApprove=false wins');

// --- normalizeEvent ---
const nwr = normalizeEvent('workflow_run', wr());
ok(nwr.kind === 'workflow_run' && nwr.headSha === 'abc' && nwr.prRefs[0].number === 7 && nwr.owner === 'acme' && nwr.headRef === 'feat/x', 'normalizeEvent: workflow_run fields');
const npr = normalizeEvent('pull_request', { action: 'opened', repository: { name: 'on-repo' }, pull_request: { number: 3, head: { sha: 'h1' }, base: { ref: 'dev' } }, sender: { type: 'User' } });
ok(npr.kind === 'pull_request' && npr.headSha === 'h1' && npr.prRefs[0].baseRef === 'dev', 'normalizeEvent: pull_request fields');

// --- reviewGateDecision matrix ---
ok(reviewGateDecision({ event: 'workflow_run', payload: wr(), cfg }).ok === true, 'gate: happy path OK');
ok(/outside org/.test(reviewGateDecision({ event: 'workflow_run', payload: wr({ owner: 'someone-else' }), cfg }).reason), 'gate: repo of another org skipped');
ok(reviewGateDecision({ event: 'workflow_run', payload: wr({ owner: 'acme' }), cfg }).ok === true, 'gate: org match is case-insensitive');
{
  const g = reviewGateDecision({ event: 'workflow_run', payload: wr({ headRef: 'sync/upstream-2026-11-02' }), cfg });
  ok(g.ok === true && g.syncApprove === true && g.reason === 'sync-approve', 'gate: workflow_run of a sync/upstream-* PR → sync-approve');
}
ok(/review disabled/.test(reviewGateDecision({ event: 'workflow_run', payload: wr({ repo: 'off-repo' }), cfg }).reason), 'gate: disabled repo skipped');
ok(/!= gate/.test(reviewGateDecision({ event: 'workflow_run', payload: wr({ name: 'Other' }), cfg }).reason), 'gate: wrong CI workflow skipped');
ok(/conclusion failure/.test(reviewGateDecision({ event: 'workflow_run', payload: wr({ concl: 'failure' }), cfg }).reason), 'gate: failed CI skipped');
ok(/not a PR run/.test(reviewGateDecision({ event: 'workflow_run', payload: wr({ ev: 'push' }), cfg }).reason), 'gate: non-PR run skipped');
ok(/bot sender/.test(reviewGateDecision({ event: 'workflow_run', payload: wr({ sender: { type: 'Bot', login: 'x[bot]' } }), cfg }).reason), 'gate: bot sender skipped (loop-guard)');
ok(/action requested/.test(reviewGateDecision({ event: 'workflow_run', payload: wr({ action: 'requested' }), cfg }).reason), 'gate: non-completed action skipped');

// --- reviewGateDecision: pull_request "review on every commit" trigger ---
ok(reviewGateDecision({ event: 'pull_request', payload: prEv(), cfg }).ok === true, 'gate: pull_request synchronize (new commit) triggers review');
ok(reviewGateDecision({ event: 'pull_request', payload: prEv({ action: 'opened' }), cfg }).ok === true, 'gate: pull_request opened triggers review');
ok(reviewGateDecision({ event: 'pull_request', payload: prEv({ action: 'reopened' }), cfg }).ok === true, 'gate: pull_request reopened triggers review');
ok(reviewGateDecision({ event: 'pull_request', payload: prEv({ action: 'ready_for_review' }), cfg }).ok === true, 'gate: draft→ready triggers review');
ok(/not a review trigger/.test(reviewGateDecision({ event: 'pull_request', payload: prEv({ action: 'labeled' }), cfg }).reason), 'gate: pull_request labeled is NOT a trigger');
ok(/not a review trigger/.test(reviewGateDecision({ event: 'pull_request', payload: prEv({ action: 'review_requested' }), cfg }).reason), 'gate: review_requested (our own requestReviewers) is NOT a trigger (no self-loop)');
ok(/not a review trigger/.test(reviewGateDecision({ event: 'pull_request', payload: {}, cfg }).reason), 'gate: action-less pull_request is not a trigger');
ok(/bot sender/.test(reviewGateDecision({ event: 'pull_request', payload: prEv({ sender: { type: 'Bot', login: 'x[bot]' } }), cfg }).reason), 'gate: pull_request bot sender skipped (loop-guard)');
ok(/outside org/.test(reviewGateDecision({ event: 'pull_request', payload: prEv({ owner: 'someone-else' }), cfg }).reason), 'gate: pull_request from another org skipped');
ok(/outside org/.test(reviewGateDecision({ event: 'pull_request', payload: { ...prEv(), repository: { name: 'on-repo' } }, cfg }).reason), 'gate: pull_request without owner skipped');
const anyCfg = { ...cfg, review: { ...cfg.review, enabled: true }, repos: {} };
ok(reviewGateDecision({ event: 'pull_request', payload: prEv({ repo: 'brand-new' }), cfg: anyCfg }).ok === true, 'gate: brand-new org repo with no overrides is reviewed (default on)');
{
  const g = reviewGateDecision({ event: 'pull_request', payload: prEv({ headRef: 'sync/upstream-20261028' }), cfg });
  ok(g.ok === true && g.syncApprove === true && g.reason === 'sync-approve' && g.repoName === 'on-repo' && g.n.headSha === 'h1', 'gate: sync/upstream-* PR → sync-approve by default');
  ok(reviewGateDecision({ event: 'pull_request', payload: prEv(), cfg }).syncApprove === undefined, 'gate: ordinary PR is not a sync-approve');
  const noApprove = { ...cfg, repos: { 'on-repo': { review: { enabled: true, syncApprove: false } } } };
  ok(/fork sync PR/.test(reviewGateDecision({ event: 'pull_request', payload: prEv({ headRef: 'sync/upstream-20261028' }), cfg: noApprove }).reason), 'gate: DOCS_BOT_REVIEW_SYNC_APPROVE=false → sync PR skipped (old behaviour)');
  ok(/fork sync PR/.test(reviewGateDecision({ event: 'workflow_run', payload: wr({ headRef: 'sync/upstream-20261028' }), cfg: noApprove }).reason), 'gate: workflow_run sync PR with syncApprove=false → skipped');
  const syncCiOnly = { ...cfg, repos: { 'on-repo': { review: { enabled: true, onCommit: false } } } };
  ok(reviewGateDecision({ event: 'pull_request', payload: prEv({ headRef: 'sync/upstream-20261028' }), cfg: syncCiOnly }).syncApprove === true, 'gate: sync-approve on pull_request does not require onCommit');
  ok(/bot sender/.test(reviewGateDecision({ event: 'pull_request', payload: prEv({ headRef: 'sync/upstream-20261028', sender: { type: 'Bot', login: 'x[bot]' } }), cfg }).reason), 'gate: sync PR from a bot sender still skipped (loop-guard)');
  ok(/review disabled/.test(reviewGateDecision({ event: 'pull_request', payload: prEv({ repo: 'off-repo', headRef: 'sync/upstream-20261028' }), cfg }).reason), 'gate: sync PR in a review-disabled repo skipped');
}
ok(reviewGateDecision({ event: 'pull_request', payload: prEv({ headRef: 'feat/sync-upstream-docs' }), cfg }).ok === true, 'gate: branch merely containing "sync" is still reviewed (prefix match only)');
const syncOnCfg = { ...cfg, repos: { 'on-repo': { review: { enabled: true, sync: true } } } };
{
  const g = reviewGateDecision({ event: 'pull_request', payload: prEv({ headRef: 'sync/upstream-2026-11-02' }), cfg: syncOnCfg });
  ok(g.ok === true && g.reason === 'review' && !g.syncApprove, 'gate: DOCS_BOT_REVIEW_SYNC=true → sync PR gets the full (LLM) review, not sync-approve');
}
ok(/review disabled/.test(reviewGateDecision({ event: 'pull_request', payload: prEv({ repo: 'off-repo' }), cfg }).reason), 'gate: pull_request disabled repo skipped');
const ciOnlyCfg = { ...cfg, repos: { 'on-repo': { review: { enabled: true, onCommit: false } } } };
ok(/on-commit review disabled/.test(reviewGateDecision({ event: 'pull_request', payload: prEv(), cfg: ciOnlyCfg }).reason), 'gate: onCommit=false → pull_request skipped (CI-gated only)');
ok(reviewGateDecision({ event: 'workflow_run', payload: wr(), cfg: ciOnlyCfg }).ok === true, 'gate: onCommit=false still allows the workflow_run CI trigger');

// --- dedup ---
ok(reviewDedupKey('r', 7, 'abc') === 'r#7@abc', 'reviewDedupKey format');
const reviews = [{ commit_id: 'abc', user: { type: 'Bot', login: 'docs-bot[bot]' } }, { commit_id: 'abc', user: { type: 'User', login: 'dev' } }];
ok(alreadyReviewed(reviews, 'abc', 'docs-bot[bot]') === true, 'alreadyReviewed: bot review at head found');
ok(alreadyReviewed(reviews, 'zzz', 'docs-bot[bot]') === false, 'alreadyReviewed: different head not found');
ok(alreadyReviewed([{ commit_id: 'abc', user: { type: 'User' } }], 'abc', null) === false, 'alreadyReviewed: human review does not count');

// --- parseReviewJson ---
ok(parseReviewJson('{"verdict":"approve"}')?.verdict === 'approve', 'parseReviewJson: valid');
ok(parseReviewJson('{bad json') === null, 'parseReviewJson: invalid → null');
ok(parseReviewJson('{"summary":"x"}') === null, 'parseReviewJson: missing verdict → null');
ok(parseReviewJson('<think>reasoning…</think>\n{"verdict":"approve"}')?.verdict === 'approve', 'parseReviewJson: strips leaked <think> block (bare vLLM)');
ok(parseReviewJson('```json\n{"verdict":"comment"}\n```')?.verdict === 'comment', 'parseReviewJson: strips ```json fence');
ok(parseReviewJson('') === null, 'parseReviewJson: empty content (DeepSeek json_object) → null');
ok(parseReviewJson(null) === null, 'parseReviewJson: null content → null (no throw)');

// --- mapVerdictToGithub ---
const rcMap = { minConfidence: 80, maxComments: 30 };
const mApprove = mapVerdictToGithub({ verdict: 'approve', comments: [{ path: 'a', line: 1, confidence: 95, body: 'x' }] }, rcMap);
ok(mApprove.event === 'APPROVE' && mApprove.comments.length === 0 && mApprove.conclusion === 'success', 'map: approve strips inline comments, conclusion success');
const mRC = mapVerdictToGithub({ verdict: 'request_changes', comments: [{ path: 'a', line: 2, confidence: 90, body: 'keep' }, { path: 'b', line: 3, confidence: 50, body: 'drop' }] }, rcMap);
ok(mRC.event === 'REQUEST_CHANGES' && mRC.comments.length === 1 && mRC.comments[0].path === 'a' && mRC.conclusion === 'failure', 'map: request_changes keeps >=minConfidence, drops the rest, conclusion failure');
const mAmb = mapVerdictToGithub({ verdict: 'approve', ambiguous: true }, rcMap);
ok(mAmb.verdict === 'comment' && mAmb.event === 'COMMENT' && mAmb.conclusion === 'neutral', 'map: ambiguous never auto-approves → comment/neutral');
const mMulti = mapVerdictToGithub({ verdict: 'request_changes', comments: [{ path: 'a', line: 10, start_line: 8, side: 'RIGHT', confidence: 85, body: 'range' }] }, rcMap);
ok(mMulti.comments[0].start_line === 8 && mMulti.comments[0].start_side === 'RIGHT', 'map: multi-line comment keeps start_line/start_side');
const mCap = mapVerdictToGithub({ verdict: 'request_changes', comments: [1, 2, 3].map((i) => ({ path: `f${i}`, line: i, confidence: 90, body: 'x' })) }, { minConfidence: 0, maxComments: 2 });
ok(mCap.comments.length === 2, 'map: maxComments cap enforced');
const mBad = mapVerdictToGithub({ verdict: 'request_changes', comments: [{ path: 'a' }, { line: 1 }, { path: 'b', line: 4, confidence: 90, body: 'ok' }] }, rcMap);
ok(mBad.comments.length === 1, 'map: malformed comments (missing path/line) dropped');

// --- ownersForPaths (CODEOWNERS last-match-wins) ---
const owners = '# comment\n*  @team\nsrc/auth/**  @sec\n/infra/  @ops\n';
ok(JSON.stringify(ownersForPaths(owners, ['README.md'])) === JSON.stringify(['team']), 'owners: catch-all * matches root file');
ok(ownersForPaths(owners, ['src/auth/login.ts']).includes('sec'), 'owners: deeper glob wins over * (last match)');
ok(ownersForPaths(owners, ['infra/main.tf']).includes('ops'), 'owners: anchored dir pattern matches');
ok(ownersForPaths('', ['x']).length === 0, 'owners: empty CODEOWNERS → no owners');

// --- buildReviewUserMessage ---
const msg = buildReviewUserMessage({ full: 'acme/x', prNumber: 7, baseRef: 'main', headSha: 'deadbeefcafe', reviewMd: 'RULES', diffText: 'DIFF', checkoutFiles: 'BODIES' });
ok(msg.includes('REPO REVIEW.md (overlay') && msg.includes('CODE DIFF') && msg.includes('FULL CHANGED FILES'), 'buildReviewUserMessage: sections present with overlay');
const msg2 = buildReviewUserMessage({ full: 'acme/x', prNumber: 7, baseRef: 'main', headSha: 'd', reviewMd: null, diffText: 'DIFF' });
ok(msg2.includes('apply the common contract only') && !msg2.includes('FULL CHANGED FILES'), 'buildReviewUserMessage: no-overlay + no-checkout fallbacks');


// --- plan review: resolveReviewCfg mode ---
ok(resolveReviewCfg(cfg, 'on-repo').mode === 'code', 'resolveReviewCfg: mode defaults to code');
const planCfg = { review: {}, repos: { docs: { review: { enabled: true, mode: 'plan' } } } };
ok(resolveReviewCfg(planCfg, 'docs').mode === 'plan', 'resolveReviewCfg: per-repo mode=plan wins');

// --- isPlanPR / planFilesOf ---
const pf = [{ filename: 'plans/my-feature.md', status: 'added' }, { filename: 'ecosystem/v2/01-architecture.md', status: 'modified' }];
ok(isPlanPR(pf, 'plan/my-feature') === true, 'isPlanPR: plans/<slug>.md changed → true');
ok(isPlanPR([{ filename: 'bot/core.mjs', status: 'modified' }], 'feat/x') === false, 'isPlanPR: code PR → false');
ok(isPlanPR([{ filename: 'bot/core.mjs', status: 'modified' }], 'plan/foo') === true, 'isPlanPR: plan/ branch → true even without a plans file');
ok(isPlanPR([{ filename: 'plans/doc-bot-pr-review/reviews/x.md', status: 'added' }], 'feat/x') === false, 'isPlanPR: plans/<slug>/reviews/* overlay is NOT a plan file');
ok(isPlanPR([{ filename: 'plans/old.md', status: 'removed' }], 'feat/x') === false, 'isPlanPR: a removed plan file does not count');
ok(JSON.stringify(planFilesOf(pf)) === JSON.stringify(['plans/my-feature.md']), 'planFilesOf: returns only top-level plan files');

// --- extractEcosystemRefs ---
const refs = extractEcosystemRefs('align to ecosystem/v2/05-orchestrator.md and ecosystem/v2/04-a2a-conventions.md', ['ecosystem/v2/00-overview.md']);
ok(refs.includes('ecosystem/v2/00-overview.md') && refs.includes('ecosystem/v2/05-orchestrator.md') && refs.includes('ecosystem/v2/04-a2a-conventions.md'), 'extractEcosystemRefs: core + cited refs collected');
ok(extractEcosystemRefs('ecosystem/v2/01-architecture.md then ecosystem/v2/01-architecture.md again', ['ecosystem/v2/01-architecture.md']).length === 1, 'extractEcosystemRefs: dedups repeats');

// --- buildPlanReviewUserMessage ---
const pm = buildPlanReviewUserMessage({ full: 'acme/docs', prNumber: 9, baseRef: 'main', headSha: 'abcdef012345', planText: 'PLAN', ecoText: 'ECO', components: 'COMP', diffText: 'DIFF' });
ok(pm.includes('THE PLAN') && pm.includes('ECOSYSTEM DOCS') && pm.includes('components.md') && pm.includes('DIFF (line anchors') && pm.includes('DOCS PR #9') && pm.includes('DOC KINDS CHANGED: plan'), 'buildPlanReviewUserMessage: all sections present with components');
const pm2 = buildPlanReviewUserMessage({ full: 'acme/docs', prNumber: 9, baseRef: 'main', headSha: 'd', planText: 'PLAN', ecoText: 'ECO', components: null, diffText: 'DIFF' });
ok(!pm2.includes('components.md') && pm2.includes('THE PLAN'), 'buildPlanReviewUserMessage: components section omitted when null');

// --- doc review kinds: plans + ecosystem + requirements ---
{
  const dk = docKindsOf([{ filename: 'ecosystem/v2.4/03-mcp.md', status: 'modified' }, { filename: 'bot/core.mjs', status: 'modified' }], 'feat/x');
  ok(JSON.stringify(dk.kinds) === '["ecosystem"]' && dk.ecosystem[0] === 'ecosystem/v2.4/03-mcp.md' && !dk.plans.length, 'docKindsOf: ecosystem edit → kind ecosystem');
  const dr = docKindsOf([{ filename: 'requirements/alpha/REQ-12.md', status: 'added' }, { filename: 'requirements/all/REQ-3.md', status: 'modified' }, { filename: 'requirements/README.md', status: 'modified' }], 'req/REQ-12-x');
  ok(JSON.stringify(dr.kinds) === '["requirements"]' && dr.requirements.length === 2 && JSON.stringify(dr.products.sort()) === '["all","alpha"]', 'docKindsOf: REQ files → kind requirements + their products; README is not a requirement');
  const dm = docKindsOf([{ filename: 'plans/a.md', status: 'added' }, { filename: 'ecosystem/v5/README.md', status: 'modified' }], 'plan/a');
  ok(JSON.stringify(dm.kinds) === '["plan","ecosystem"]', 'docKindsOf: mixed PR → both kinds');
  ok(docKindsOf([{ filename: 'ecosystem/v1/old.md', status: 'removed' }], 'x').kinds[0] === 'ecosystem', 'docKindsOf: a removed ecosystem doc is still reviewed');
  ok(docKindsOf([{ filename: 'bot/core.mjs', status: 'modified' }, { filename: 'ecosystem/diagram.png', status: 'added' }], 'feat/x').kinds.length === 0, 'docKindsOf: bot code / non-md → not a docs PR');
  const ds = docKindsOf([
    { filename: 'spec/alpha/calc/quantities.yaml', status: 'modified' },
    { filename: 'spec/alpha/access/rules.yaml', status: 'added' },
    { filename: 'spec/beta/calc/principles.yaml', status: 'renamed', previous_filename: 'spec/beta/calc/old.yaml' },
    { filename: 'spec/alpha/calc/MAP.svc.md', status: 'modified' },
    { filename: 'spec/alpha/matrix.svc.json', status: 'modified' },
  ], 'feat/norm');
  ok(JSON.stringify(ds.kinds) === '["spec"]' && ds.spec.length === 3 && !ds.spec.some((f) => /MAP|matrix/.test(f)), 'docKindsOf: spec records → kind spec; the generated MAP and matrix are not');
  ok(JSON.stringify(ds.specBase) === '["spec/alpha/calc/quantities.yaml","spec/beta/calc/old.yaml"]', 'docKindsOf: specBase — paths at base (a rename\'s old path, no added file)');
  ok(JSON.stringify(ds.specDomains.sort()) === '["alpha/access","alpha/calc","beta/calc"]', 'docKindsOf: specDomains — the touched <product>/<domain> directories');
  ok(docKindsOf([{ filename: 'spec/alpha/calc/MAP.svc.md', status: 'modified' }, { filename: 'spec/alpha/matrix.svc.json', status: 'added' }], 'chore/drop-maps').kinds.length === 0, 'docKindsOf: a PR touching only legacy MAP/matrix copies → not a docs PR');
  ok(docKindsOf([{ filename: 'spec/profiles/calc.md', status: 'modified' }], 'x').kinds[0] === 'spec' && docKindsOf([{ filename: 'spec/alpha/calc/quantities.yaml', status: 'removed' }], 'x').kinds[0] === 'spec', 'docKindsOf: a profile edit and a removed record file are spec too');
  const sm = buildPlanReviewUserMessage({ full: 'acme/docs', prNumber: 4, baseRef: 'main', headSha: 'h', kinds: ['spec'], specText: 'SPEC-HEAD', specBaseText: 'SPEC-BASE', specDomainText: 'SPEC-DOMAIN', specBasis: '\n\n--- SPEC BASIS (x) ---\nall 1', ecoText: 'ECO', diffText: 'D' });
  ok(sm.includes('DOC KINDS CHANGED: spec') && sm.includes('norm records (spec/<product>/<domain>/)') && sm.includes('CHANGED SPEC FILES (full text at head) ---\nSPEC-HEAD') && sm.includes('AT BASE') && sm.includes('SPEC-BASE') && sm.includes('SPEC-DOMAIN') && !sm.includes('THE PLAN') && !sm.includes('CHANGED REQUIREMENTS'),
    'buildPlanReviewUserMessage: spec sections (head, base, the domain\'s other records), no plan / requirement section');
  ok(sm.indexOf('SPEC BASIS') < sm.indexOf('CHANGED SPEC FILES'), 'buildPlanReviewUserMessage: the basis facts come before the files');
  ok(!pm.includes('CHANGED SPEC FILES'), 'buildPlanReviewUserMessage: no spec section on a plan PR');
  const blank = buildPlanReviewUserMessage({ full: 'acme/docs', prNumber: 4, baseRef: 'main', headSha: 'h', kinds: ['spec'], diffText: 'D' });
  ok(blank.includes('(removed or unreadable — see the diff)') && blank.includes('(none — new files)'), 'buildPlanReviewUserMessage: empty spec material → placeholders');
  const ctx = ecosystemContextDocs(['ecosystem/v2.4/03-mcp.md', 'ecosystem/v2.4/05-x.md']);
  ok(ctx.includes('ecosystem/README.md') && ctx.includes('ecosystem/v2.4/README.md') && ctx.includes('ecosystem/v2.4/CHANGELOG.md') && ctx.length === 3, 'ecosystemContextDocs: root README + the version folder README/CHANGELOG, deduped');
  const idx = buildPlansIndex([{ path: 'plans/a.md', text: '> MOVED\n\n# Plan: Alpha\n' }, { path: 'plans/b.md', text: 'no title' }]);
  ok(idx.includes('- plans/a.md — Plan: Alpha') && idx.includes('- plans/b.md\n'), 'buildPlansIndex: path + first H1 title');
  ok(buildPlansIndex(Array.from({ length: 50 }, (_, i) => ({ path: `plans/p${i}.md`, text: '# T' })), 200).includes('[index truncated]'), 'buildPlansIndex: capped');
  const em = buildPlanReviewUserMessage({ full: 'acme/docs', prNumber: 3, baseRef: 'main', headSha: 'h', kinds: ['ecosystem', 'requirements'], changedEcoText: 'NEWCANON', reqText: 'REQTEXT', productRequirements: 'OTHERREQ', plansIndex: 'IDX', reviewMd: 'LENS', ecoText: 'ECO', diffText: 'D' });
  ok(em.includes('CHANGED ECOSYSTEM DOCS') && em.includes('NEWCANON') && em.includes('CHANGED REQUIREMENTS') && em.includes('OTHERREQ') && em.includes('PLANS INDEX') && em.includes('REPO REVIEW.md') && !em.includes('THE PLAN'), 'buildPlanReviewUserMessage: ecosystem + requirements sections, no plan section');
}

// --- reuse index: extractIntroducedIdentifiers ---
const idFiles = [
  { filename: 'src/a.ts', status: 'modified', patch: '@@\n+export function resolvePayment(x) {\n+  const paymentBlocked = true;\n- old line\n+  return "rag-search";\n' },
  { filename: 'src/b.py', status: 'added', patch: '@@\n+def compute_daylight(a):\n+    return a\n' },
];
const ids = extractIntroducedIdentifiers(idFiles);
ok(ids.includes('resolvePayment') && ids.includes('compute_daylight'), 'extractIntroducedIdentifiers: fn/def names from added lines');
ok(ids.includes('rag-search'), 'extractIntroducedIdentifiers: kebab string literal captured');
ok(!ids.includes('const') && !ids.includes('return') && !ids.includes('old'), 'extractIntroducedIdentifiers: stop-words / removed lines excluded');
ok(extractIntroducedIdentifiers([{ filename: 'x', status: 'removed', patch: '+def gone():' }]).length === 0, 'extractIntroducedIdentifiers: removed files skipped');

// --- heuristicPlanDocs ---
ok(heuristicPlanDocs('this plan adds a new JWT scope in Authentik').includes('ecosystem/v2/02-authentication.md'), 'heuristicPlanDocs: auth → 02');
ok(heuristicPlanDocs('a new Lago entitlement and usage metric').includes('ecosystem/v2/03-billing.md'), 'heuristicPlanDocs: billing → 03');
ok(heuristicPlanDocs('changes the agent card and confirm_mode').includes('ecosystem/v2/04-a2a-conventions.md'), 'heuristicPlanDocs: a2a → 04');
ok(heuristicPlanDocs('a small UI copy tweak on a button').length === 0, 'heuristicPlanDocs: unrelated plan → no seam docs');

// --- reuse index + re-review + thread sections in the user message ---
const rm = buildReviewUserMessage({ full: 'acme/x', prNumber: 7, baseRef: 'main', headSha: 'h', reviewMd: 'R', diffText: 'D', checkoutFiles: 'F', reuseIndex: 'IDX', extraContext: 'recheck the billing path', priorThread: 'earlier: LGTM' });
ok(rm.includes('REUSE INDEX') && rm.includes('IDX'), 'buildReviewUserMessage: REUSE INDEX section present when given');
ok(rm.includes('RE-REVIEW REQUEST') && rm.includes('recheck the billing path'), 'buildReviewUserMessage: RE-REVIEW REQUEST section present');
ok(rm.includes('PRIOR REVIEW') && rm.includes('earlier: LGTM'), 'buildReviewUserMessage: PRIOR REVIEW section present');
ok(reReviewSection('') === '' && priorThreadSection(null) === '', 'reReview/priorThread sections empty when absent');
const rd = buildReviewUserMessage({ full: 'acme/x', prNumber: 7, baseRef: 'main', headSha: 'h', reviewMd: 'R', diffText: 'D', prDescription: 'feat: X\n\nPlan: 0 to add' });
ok(rd.includes('--- PR DESCRIPTION') && rd.includes('Plan: 0 to add') && rd.indexOf('PR DESCRIPTION') < rd.indexOf('CODE DIFF'), 'code review message carries the PR description before the diff');
ok(prDescriptionOf({ title: 'T', body: 'x'.repeat(7000) }).length <= 6003 && prDescriptionOf(null) === '', 'prDescriptionOf: title+body capped, null-safe');
const rm2 = buildReviewUserMessage({ full: 'acme/x', prNumber: 7, baseRef: 'main', headSha: 'h', reviewMd: 'R', diffText: 'D', checkoutFiles: 'F' });
ok(!rm2.includes('REUSE INDEX') && !rm2.includes('RE-REVIEW') && !rm2.includes('PRIOR REVIEW'), 'buildReviewUserMessage: optional sections omitted when absent');

// --- adversarial verify: parseVerifyJson / applyVerifyResult ---
ok(parseVerifyJson('{"keep":[0],"drop":[{"id":1,"why":"x"}]}')?.drop.length === 1, 'parseVerifyJson: valid');
ok(parseVerifyJson('{"keep":[0]}') === null, 'parseVerifyJson: missing drop[] → null');
ok(parseVerifyJson('```json\n{"keep":[],"drop":[]}\n```')?.drop.length === 0, 'parseVerifyJson: strips fence');
const av = applyVerifyResult({ verdict: 'request_changes', comments: [{ body: 'a' }, { body: 'b' }, { body: 'c' }] }, { drop: [{ id: 1 }] });
ok(av.comments.length === 2 && av.comments[0].body === 'a' && av.comments[1].body === 'c' && av.verdict === 'request_changes', 'applyVerifyResult: drops refuted by index, keeps verdict when some survive');
const avAll = applyVerifyResult({ verdict: 'request_changes', comments: [{ body: 'a' }] }, { drop: [{ id: 0 }] });
ok(avAll.comments.length === 0 && avAll.verdict === 'comment' && avAll.ambiguous === true, 'applyVerifyResult: all refuted → downgrade to comment/ambiguous, never approve');
{
  const d = applyVerifyResult({ verdict: 'request_changes', summary: 'Text.\n\nVerdict: changes required — see comments.', comments: [{ body: 'a' }] }, { drop: [{ id: 0 }] });
  ok(d.summary.endsWith(VERDICT_LINE.comment) && !d.summary.includes(VERDICT_LINE.request_changes), 'applyVerifyResult: downgrade rewrites the verdict line to the comment one');
}

// --- commandGateDecision (/docs-review) ---
const cmdCfg = { org: 'acme', review: { enabled: false, command: '/docs-review', commandMinAssociation: 'COLLABORATOR', botLogin: 'docs-bot[bot]' }, repos: { 'on-repo': { review: { enabled: true } } } };
const icom = (o = {}) => ({ action: o.action ?? 'created', repository: { name: o.repo ?? 'on-repo', owner: { login: o.owner ?? 'acme' } }, issue: { number: 7, pull_request: o.isPr === false ? undefined : {} }, comment: { id: 11, body: o.body ?? '/docs-review recheck billing', author_association: o.assoc ?? 'MEMBER', user: o.user ?? { type: 'User', login: 'dev' } } });
const cg = commandGateDecision({ payload: icom(), cfg: cmdCfg });
ok(cg.ok && cg.prNumber === 7 && cg.commentId === 11 && cg.extraContext === 'recheck billing', 'commandGateDecision: happy path parses PR + comment id + extra context');
ok(!commandGateDecision({ payload: icom({ isPr: false }), cfg: cmdCfg }).ok, 'commandGateDecision: not on a PR → skip');
ok(!commandGateDecision({ payload: icom({ body: 'please review this' }), cfg: cmdCfg }).ok, 'commandGateDecision: no command → skip');
ok(!commandGateDecision({ payload: icom({ assoc: 'NONE' }), cfg: cmdCfg }).ok, 'commandGateDecision: below min association → skip (abuse guard)');
ok(!commandGateDecision({ payload: icom({ user: { type: 'Bot', login: 'x[bot]' } }), cfg: cmdCfg }).ok, 'commandGateDecision: bot comment → skip (loop-guard)');
ok(/outside org/.test(commandGateDecision({ payload: icom({ owner: 'someone-else' }), cfg: cmdCfg }).reason), 'commandGateDecision: repo of another org → skip');
ok(/review disabled/.test(commandGateDecision({ payload: icom({ repo: 'off-repo' }), cfg: cmdCfg }).reason), 'commandGateDecision: review off for the repo → skip');

// --- /docs-review open to ANY user: the shipped default is commandMinAssociation "NONE" ---
const openCfg = { org: 'acme', review: { enabled: false, command: '/docs-review', commandMinAssociation: 'NONE', botLogin: 'docs-bot[bot]' }, repos: { 'on-repo': { review: { enabled: true } } } };
ok(commandGateDecision({ payload: icom({ assoc: 'NONE' }), cfg: openCfg }).ok, 'commandGateDecision: NONE floor lets any user (NONE association) run /docs-review');
ok(commandGateDecision({ payload: icom({ assoc: 'FIRST_TIMER' }), cfg: openCfg }).ok, 'commandGateDecision: first-timer allowed under NONE floor');
ok(commandGateDecision({ payload: icom({ assoc: 'CONTRIBUTOR' }), cfg: openCfg }).ok, 'commandGateDecision: contributor allowed under NONE floor');
ok(!commandGateDecision({ payload: icom({ user: { type: 'Bot', login: 'x[bot]' }, assoc: 'NONE' }), cfg: openCfg }).ok, 'commandGateDecision: bot still blocked even under NONE floor (loop-guard)');
// And with commandMinAssociation absent, the code default is also NONE (any user), matching config.json.
const noAssocCfg = { org: 'acme', review: { enabled: false, command: '/docs-review', botLogin: 'docs-bot[bot]' }, repos: { 'on-repo': { review: { enabled: true } } } };
ok(commandGateDecision({ payload: icom({ assoc: 'NONE' }), cfg: noAssocCfg }).ok, 'commandGateDecision: default (no commandMinAssociation) → any user');

// --- claimReview: atomic review dedup (mock globalThis.fetch to script the GitHub contents API) ---
{
  const realFetch = globalThis.fetch;
  const claimCfg = { stateRepo: 'acme/docs', stateBranch: 'doc-bot/state' };
  const res = (status, jsonBody) => ({ status, ok: status >= 200 && status < 300, json: async () => jsonBody, text: async () => JSON.stringify(jsonBody || {}) });
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64');

  // 1) create → 201 → claim won (the single winner proceeds to review)
  const calls = [];
  globalThis.fetch = async (_url, init) => { calls.push(init?.method || 'GET'); return res(201, {}); };
  ok((await claimReview('t', claimCfg, 'acme/x#1@sha', { nowMs: 1000 })) === true, 'claimReview: create 201 → true (winner proceeds)');
  ok(calls[0] === 'PUT', 'claimReview: first call is the create PUT');

  // 2) create → 422 (exists), GET a FRESH claim → false (a concurrent trigger owns this SHA → skip)
  globalThis.fetch = async (_url, init) => ((init?.method || 'GET') === 'PUT'
    ? res(422, { message: 'exists' })
    : res(200, { sha: 's1', content: b64({ ts: 900 }) }));
  ok((await claimReview('t', claimCfg, 'k', { nowMs: 1000, staleMs: 500 })) === false, 'claimReview: fresh existing claim → false (skip)');

  // 3) create → 422, GET a STALE claim → takeover PUT 200 → true (a crashed run self-heals)
  let puts = 0;
  globalThis.fetch = async (_url, init) => {
    if ((init?.method || 'GET') === 'PUT') { puts += 1; return puts === 1 ? res(422, { message: 'exists' }) : res(200, {}); }
    return res(200, { sha: 's1', content: b64({ ts: 0 }) });
  };
  ok((await claimReview('t', claimCfg, 'k', { nowMs: 10000000, staleMs: 900 })) === true, 'claimReview: stale existing claim → takeover → true');
  ok(puts === 2, 'claimReview: takeover issues a second (conditional) PUT on the stale blob');

  globalThis.fetch = realFetch;
}

// --- review contract: loaded per review from dev-kit (no baked copy), THROWS on any failure ---
{
  const path = 'skills/dev-self-review/references/contract.md';
  const s1 = resolveContractSource({ review: { contractSource: { repo: 'acme/dev-kit', path, ref: null } } });
  ok(s1.repo === 'acme/dev-kit' && s1.path === path && s1.ref === null, 'resolveContractSource: repo + path, ref null = default branch');
  const s2 = resolveContractSource({ review: { contractSource: { repo: 'acme/other', path, ref: 'abc123' } } });
  ok(s2.repo === 'acme/other' && s2.ref === 'abc123', 'resolveContractSource: explicit ref kept');
  let threw = false; try { resolveContractSource({ review: { contractSource: { repo: 'acme/dev-kit' } } }); } catch { threw = true; }
  ok(threw, 'resolveContractSource: no path → throws');
  threw = false; try { resolveContractSource({ review: { contractSource: { path } } }); } catch { threw = true; }
  ok(threw, 'resolveContractSource: no repo → throws (no hidden fallback)');
  ok(!contractConfigured({ review: { contractSource: null } }) && !contractConfigured({}) && !contractConfigured({ review: { contractSource: {} } }),
    'contractConfigured: null / absent / empty → not configured (code review skipped)');
  ok(contractConfigured({ review: { contractSource: { repo: 'acme/dev-kit' } } }), 'contractConfigured: half-configured counts as configured (and then throws)');

  // Per-repo contract repo (<prefix>CONTRACT_REPO → rc.contractRepo): replaces the repo, path/ref stay instance-wide.
  const s3 = resolveContractSource({ review: { contractSource: { repo: 'acme/dev-kit', path, ref: 'v1' } } }, { contractRepo: 'beta/kit' });
  ok(s3.repo === 'beta/kit' && s3.path === path && s3.ref === 'v1', 'resolveContractSource: rc.contractRepo wins, path + ref from the config');
  ok(resolveContractSource({ review: { contractSource: { repo: 'acme/dev-kit', path } } }, { contractRepo: null }).repo === 'acme/dev-kit', 'resolveContractSource: no per-repo value → the config repo');
  threw = false; try { resolveContractSource({ review: { contractSource: null } }, { contractRepo: 'beta/kit' }); } catch { threw = true; }
  ok(threw && contractConfigured({ review: { contractSource: null } }, { contractRepo: 'beta/kit' }), 'resolveContractSource: per-repo repo without an instance path → configured, throws (half-configured)');

  const good = 'You are a senior reviewer…\n## Output\n{"verdict":"approve|request_changes|comment"}\n';
  ok(checkContract(`  ${good}  `, 'x') === good.trim(), 'checkContract: valid contract is returned trimmed');
  for (const [bad, why] of [[null, 'missing'], ['   ', 'empty'], ['## Output only', 'no "verdict"'], ['{"verdict":1}', 'no ## Output']]) {
    threw = false; try { checkContract(bad, 'x'); } catch { threw = true; }
    ok(threw, `checkContract: ${why} → throws`);
  }

  const realFetch = globalThis.fetch;
  const seen = [];
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
  const cfgC = { review: { contractSource: { repo: 'acme/dev-kit', path, ref: null } } };
  const tokenFor = async (repo) => `tok:${repo}`;
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), auth: init?.headers?.Authorization });
    if (String(url).endsWith('/repos/acme/dev-kit')) return reply(200, { default_branch: 'main' });
    return reply(200, { sha: 'blob1', content: Buffer.from(good).toString('base64') });
  };
  const c = await loadReviewContract({ cfg: cfgC, deps: { tokenFor } });
  ok(c.system === good.trim() && c.source === 'acme/dev-kit@main blob=blob1', 'loadReviewContract: default branch, returns text + source with blob sha');
  ok(seen.some((x) => x.url.includes(`/contents/${path}?ref=main`)) && seen.every((x) => x.auth === 'Bearer tok:acme/dev-kit'), 'loadReviewContract: reads the contract path at that ref with the contract repo token');

  // The answer language in the shared contract is a placeholder: the bot fills in the PLATFORM_LOCALE language (no env — English).
  const withLang = `${good}Write in {{OUTPUT_LANGUAGE}}.\n`;
  globalThis.fetch = async () => reply(200, { sha: 'blob2', content: Buffer.from(withLang).toString('base64') });
  const cl = await loadReviewContract({ cfg: { review: { contractSource: { repo: 'acme/dev-kit', path, ref: 'main' } } }, deps: { tokenFor } });
  ok(cl.system.endsWith('Write in English.') && !cl.system.includes('{{'), 'loadReviewContract: {{OUTPUT_LANGUAGE}} filled with the bot language');

  seen.length = 0;
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), auth: init?.headers?.Authorization });
    if (String(url).endsWith('/repos/beta/kit')) return reply(200, { default_branch: 'trunk' });
    return reply(200, { sha: 'blob3', content: Buffer.from(good).toString('base64') });
  };
  const cp = await loadReviewContract({ cfg: cfgC, rc: { contractRepo: 'beta/kit' }, deps: { tokenFor } });
  ok(cp.source === 'beta/kit@trunk blob=blob3' && seen.every((x) => x.url.includes('/repos/beta/kit') && x.auth === 'Bearer tok:beta/kit'),
    'loadReviewContract: per-repo contract repo → fetched from it, with a token for it');
  // No access to the per-repo contract repo (another owner without the App): throws like a missing contract, logs the repo.
  const errs = [];
  const realErr = console.error;
  console.error = (...a) => errs.push(a.join(' '));
  const noAccess = await loadReviewContract({ cfg: cfgC, rc: { contractRepo: 'other/kit' }, deps: { tokenFor: async () => { throw new Error('GitHub 404 /repos/other/kit/installation'); } } })
    .then(() => null, (e) => e);
  console.error = realErr;
  ok(noAccess && errs.some((l) => l.includes(`other/kit/${path}`)), 'loadReviewContract: unreachable per-repo contract repo → throws, the log names the repo it tried');

  globalThis.fetch = async () => reply(404, { message: 'Not Found' });
  ok(await loadReviewContract({ cfg: { review: { contractSource: { repo: 'acme/dev-kit', path, ref: 'main' } } }, deps: { tokenFor } }).then(() => false, () => true), 'loadReviewContract: 404 → throws (no baked fallback)');
  globalThis.fetch = async () => reply(200, { sha: 'b', content: Buffer.from('no output section').toString('base64') });
  ok(await loadReviewContract({ cfg: { review: { contractSource: { repo: 'acme/dev-kit', path, ref: 'main' } } }, deps: { tokenFor } }).then(() => false, () => true), 'loadReviewContract: broken contract → throws');
  globalThis.fetch = realFetch;
}

// --- sync-approve end to end: handleReviewGate approves a sync PR WITHOUT any LLM call (GitHub stubbed) ---
{
  ok(syncApproveBody('sync/upstream-2026-11-10').includes('`sync/upstream-2026-11-10`'), 'syncApproveBody: names the head branch');
  ok(syncApproveBody('x').split('\n').at(-1) === 'Verdict: no changes required.', 'syncApproveBody: last line is the verdict line');

  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const appKey = privateKey.export({ type: 'pkcs1', format: 'pem' });
  const realFetch = globalThis.fetch;
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
  const run = async ({ reviews = [], checkName = null } = {}) => {
    const posted = [];
    let llmCalls = 0;
    const llm = async () => { llmCalls += 1; return '{"verdict":"request_changes"}'; };
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      const m = init.method || 'GET';
      if (u.endsWith('/installation')) return reply(200, { id: 1 });
      if (u.includes('/access_tokens')) return reply(201, { token: 'tok' });
      if (u.includes('/contents/') && m === 'PUT') return reply(201, {});
      if (u.includes('/contents/')) return reply(404, { message: 'Not Found' });
      if (u.includes('/pulls/5/reviews') && m === 'POST') { posted.push({ kind: 'review', ...JSON.parse(init.body) }); return reply(200, { id: 9 }); }
      if (u.includes('/pulls/5/reviews')) return reply(200, reviews);
      if (u.includes('/check-runs')) { posted.push({ kind: 'check', ...JSON.parse(init.body) }); return reply(201, {}); }
      if (u.endsWith('/repos/acme/on-repo/pulls/5')) {
        return reply(200, { number: 5, state: 'open', draft: false, user: { type: 'User', login: 'dev' }, head: { sha: 'h1', ref: 'sync/upstream-20261028' }, base: { ref: 'main' } });
      }
      return reply(404, { message: `unexpected ${m} ${u}` });
    };
    const scfg = { ...cfg, stateRepo: 'acme/docs', stateBranch: 'doc-bot/state', repos: { 'on-repo': { review: { enabled: true, checkName } } } };
    try {
      const out = await handleReviewGate({ event: 'pull_request', payload: prEv({ headRef: 'sync/upstream-20261028' }), llm, verifyLlm: llm, cfg: scfg, appId: 1, appKey });
      return { out, posted, llmCalls };
    } finally {
      globalThis.fetch = realFetch;
    }
  };

  const a = await run();
  const rv = a.posted.find((p) => p.kind === 'review');
  ok(a.llmCalls === 0, 'sync-approve: no LLM call');
  ok(rv?.event === 'APPROVE' && rv.commit_id === 'h1' && !rv.comments, 'sync-approve: APPROVE at the head SHA, no inline comments');
  ok(!!rv?.body.endsWith('Verdict: no changes required.') && rv.body.includes('sync/upstream-20261028'), 'sync-approve: body with the branch + verdict line');
  ok(a.out.results[0].verdict === 'approve' && a.out.results[0].mode === 'sync', 'sync-approve: result says approve / mode sync');
  ok(!a.posted.some((p) => p.kind === 'check'), 'sync-approve: no check-run without checkName');

  const c = await run({ checkName: 'docs-review' });
  ok(c.posted.some((p) => p.kind === 'check' && p.conclusion === 'success' && p.head_sha === 'h1'), 'sync-approve: checkName → success check-run');

  const d = await run({ reviews: [{ commit_id: 'h1', user: { type: 'Bot', login: 'docs-bot[bot]' } }] });
  ok(d.out.results[0].skipped === 'already reviewed at head' && !d.posted.length && d.llmCalls === 0, 'sync-approve: already reviewed at head → nothing posted');
}

// --- fewer human calls: verdict line, finding ⇒ request_changes, human-call check, thread on every review ---
const HUMAN = 'Verdict: human decision required.';
const RC_LINE = 'Verdict: changes required — see comments.';
const APPROVE_LINE = 'Verdict: no changes required.';
{
  ok(setVerdictLine(`Gist.\n\n${HUMAN}`, 'approve') === `Gist.\n\n${APPROVE_LINE}`, 'setVerdictLine: replaces the trailing verdict line');
  ok(setVerdictLine(`Gist.\n\n${HUMAN}\n`, 'request_changes', 'Note.') === `Gist.\n\nNote.\n${RC_LINE}`, 'setVerdictLine: note goes right before the new verdict line');
  ok(setVerdictLine('Gist without a verdict.', 'approve') === `Gist without a verdict.\n\n${APPROVE_LINE}`, 'setVerdictLine: missing verdict line is appended');
  ok(setVerdictLine('', 'comment') === HUMAN, 'setVerdictLine: empty summary → just the verdict line');
  ok(effectiveVerdict({ verdict: 'approve', ambiguous: true }) === 'comment' && effectiveVerdict({ verdict: 'weird' }) === 'comment' && effectiveVerdict({ verdict: 'approve' }) === 'approve', 'effectiveVerdict: ambiguous approve / unknown → comment');
  const major = { path: 'a.ts', line: 3, severity: 'major', confidence: 90, body: 'b' };
  ok(isFinding(major, { minConfidence: 80 }) && isFinding({ ...major, severity: 'blocker' }, { minConfidence: 80 }), 'isFinding: blocker/major ≥ threshold is a finding');
  ok(!isFinding({ ...major, severity: 'minor' }, { minConfidence: 80 }) && !isFinding({ ...major, confidence: 50 }, { minConfidence: 80 }) && !isFinding({ ...major, line: undefined }, { minConfidence: 80 }), 'isFinding: minor / below threshold / unanchored is not');
  ok(isFinding({ path: 'plans/x.md', line: 4, confidence: 85, body: 'b' }, { minConfidence: 80, isPlan: true }), 'isFinding: plan comment without severity counts');
}

// (1b) Deferred by plan → a note, never a block
{
  const RC = (comments, extra = {}) => ({ verdict: 'request_changes', summary: `Gap.\n\n${VERDICT_LINE.request_changes}`, comments, ...extra });
  const gap = { path: 'src/notify-pass.ts', line: 106, severity: 'major', confidence: 95, body: 'REQ-9033: no business window', deferred: 'plans/notify.md § C4' };
  const bug = { path: 'src/a.ts', line: 3, severity: 'major', confidence: 95, body: 'race' };
  const a = applyDeferred(RC([gap]));
  ok(a.verdict === 'approve' && a.comments[0].severity === 'minor' && a.comments[0].body.includes('plans/notify.md § C4') && a.comments[0].body.includes('REQ-9033') && a.deferred === 1,
    'applyDeferred: only deferred gaps → approve, the gap stays as a note naming the plan');
  ok(a.summary.endsWith(VERDICT_LINE.approve) && a.summary.includes('🗓️'), 'applyDeferred: verdict line rewritten, the lift is said');
  const b = applyDeferred(RC([gap, bug]));
  ok(b.verdict === 'request_changes' && b.comments[1].severity === 'major', 'applyDeferred: a real finding still blocks');
  const h = applyDeferred(RC([gap], { needs_human_reason: 'Which window?' }));
  ok(h.verdict === 'comment' && h.ambiguous === true, 'applyDeferred: a human question left → comment');
  ok(applyDeferred(RC([{ ...gap, deferred: '  ' }])).verdict === 'request_changes', 'applyDeferred: an empty deferred is no deferral');
  const plain = RC([bug]);
  ok(applyDeferred(plain) === plain && applyDeferred(RC([gap]), { isPlan: true }).verdict === 'request_changes', 'applyDeferred: nothing deferred / plan review → untouched');
  const sec = renderRequirementsSection({ source: 'x', items: [{ id: 'REQ-1', title: 'T', body: 'MUST' }] });
  ok(sec.includes(DEFERRED_RULE.trim().slice(0, 40)) && DEFERRED_RULE.includes('"deferred"'), 'the requirements section tells the reviewer how to mark a deferred gap');
}

// (2) Finding ⇒ request_changes (deterministic)
{
  const base = (comments, extra = {}) => ({ verdict: 'comment', ambiguous: true, summary: `Analysis.\n\n${HUMAN}`, needs_human_reason: 'Keep X or switch to Y?', comments, ...extra });
  const major = { path: 'src/a.ts', line: 10, severity: 'major', confidence: 90, body: 'race' };
  const e = escalateFindings(base([major]), { minConfidence: 80 });
  ok(e.verdict === 'request_changes' && e.ambiguous === false && e.escalated === true, 'escalate: comment + major ≥ threshold → request_changes, ambiguous cleared');
  ok(e.summary.endsWith(RC_LINE) && !e.summary.includes(HUMAN), 'escalate: verdict line replaced with "changes required"');
  ok(e.summary.includes('A question for a human remains after the fixes: Keep X or switch to Y?\n' + RC_LINE), 'escalate: needs_human_reason kept as a line right before the verdict');
  const e2 = escalateFindings(base([major], { needs_human_reason: null }), { minConfidence: 80 });
  ok(e2.verdict === 'request_changes' && !e2.summary.includes('remains after the fixes'), 'escalate: no reason → no "question remains" line');
  const m = escalateFindings(base([{ ...major, severity: 'minor' }]), { minConfidence: 80 });
  ok(m.verdict === 'comment' && m.ambiguous === true && m.summary.endsWith(HUMAN), 'escalate: comment + minor only → stays comment');
  ok(escalateFindings(base([{ ...major, confidence: 60 }]), { minConfidence: 80 }).verdict === 'comment', 'escalate: major below minConfidence → stays comment');
  const plan = escalateFindings(base([{ path: 'plans/x.md', line: 7, confidence: 85, body: 'reinvents Y' }]), { minConfidence: 80, isPlan: true });
  ok(plan.verdict === 'request_changes' && plan.summary.endsWith(RC_LINE), 'escalate: plan comment + inline finding (no severity) → request_changes');
  ok(escalateFindings(base([{ path: 'plans/x.md', line: 7, confidence: 85, body: 'x' }]), { minConfidence: 80 }).verdict === 'comment', 'escalate: same severity-less comment in CODE mode is not a finding');
  const ap = { verdict: 'approve', comments: [major] };
  ok(escalateFindings(ap, { minConfidence: 80 }) === ap, 'escalate: approve untouched');
  const rc = { verdict: 'request_changes', comments: [major] };
  ok(escalateFindings(rc, { minConfidence: 80 }) === rc, 'escalate: request_changes untouched');
}

// (3) Human-call check — stubbed LLM
{
  ok(parseHumanVerifyJson('{"genuine":false,"why":"x"}')?.genuine === false, 'parseHumanVerifyJson: valid');
  ok(parseHumanVerifyJson('```json\n{"genuine":true,"why":"x"}\n```')?.genuine === true, 'parseHumanVerifyJson: strips fence');
  ok(parseHumanVerifyJson('{"genuine":"no"}') === null && parseHumanVerifyJson('nope') === null && parseHumanVerifyJson('') === null, 'parseHumanVerifyJson: non-boolean / garbage / empty → null');

  const cmt = (comments = []) => ({ verdict: 'comment', ambiguous: true, summary: `Analysis.\n\n${HUMAN}`, needs_human_reason: 'Auth is touched.', comments });
  const vcfg = { review: {} };
  const stub = (reply) => { const s = async (sys, user) => { s.calls.push({ sys, user }); if (reply instanceof Error) throw reply; return reply; }; s.calls = []; return s; };

  const l1 = stub('{"genuine":false,"why":"only touches auth, no concrete risk"}');
  const r1 = await verifyHumanCall({ llm: l1, cfg: vcfg, parsed: cmt(), material: 'MATERIAL', prDescription: 'PR-BODY', minConfidence: 80 });
  ok(r1.verdict === 'approve' && r1.ambiguous === false && r1.humanCall === 'dismissed', 'verifyHumanCall: genuine=false, no findings → approve');
  ok(r1.summary.endsWith(`The call for a human was withdrawn by the check: only touches auth, no concrete risk\n${APPROVE_LINE}`), 'verifyHumanCall: "withdrawn by the check" line + approve verdict');
  ok(mapVerdictToGithub(r1, rcMap).event === 'APPROVE', 'verifyHumanCall: dismissed call maps to an APPROVE review');
  const u = l1.calls[0]?.user || '';
  ok(l1.calls.length === 1 && /genuine/.test(l1.calls[0].sys) && u.includes('MATERIAL') && u.includes('PR-BODY') && u.includes('Auth is touched.') && u.includes('Analysis.'), 'verifyHumanCall: material + PR description + summary + needs_human_reason sent to the checker');

  const finding = { path: 'src/a.ts', line: 5, severity: 'major', confidence: 90, body: 'x' };
  const r2 = await verifyHumanCall({ llm: stub('{"genuine":false,"why":"a fixable finding"}'), cfg: vcfg, parsed: cmt([finding]), material: 'M', minConfidence: 80 });
  ok(r2.verdict === 'request_changes' && r2.ambiguous === false && r2.summary.endsWith(`The call for a human was withdrawn by the check: a fixable finding\n${RC_LINE}`), 'verifyHumanCall: genuine=false with findings → request_changes');

  const r3 = await verifyHumanCall({ llm: stub('{"genuine":true,"why":"tariffs"}'), cfg: vcfg, parsed: cmt(), material: 'M' });
  ok(r3.verdict === 'comment' && r3.ambiguous === true && r3.summary.endsWith(HUMAN) && r3.humanCall === 'genuine', 'verifyHumanCall: genuine=true → stays comment');

  const r4 = await verifyHumanCall({ llm: stub('garbage instead of JSON'), cfg: vcfg, parsed: cmt(), material: 'M' });
  ok(r4.verdict === 'comment' && r4.summary.endsWith(HUMAN), 'verifyHumanCall: garbage answer → stays comment (fail-open)');
  const r5 = await verifyHumanCall({ llm: stub(new Error('LiteLLM 502')), cfg: vcfg, parsed: cmt(), material: 'M' });
  ok(r5.verdict === 'comment', 'verifyHumanCall: LLM error → stays comment (fail-open, no throw)');

  const l6 = stub('{"genuine":false,"why":"x"}');
  ok((await verifyHumanCall({ llm: l6, cfg: { review: { verifyHuman: false } }, parsed: cmt(), material: 'M' })).verdict === 'comment' && l6.calls.length === 0, 'verifyHumanCall: review.verifyHuman=false → no call');
  ok((await verifyHumanCall({ llm: l6, cfg: { review: { verify: false } }, parsed: cmt(), material: 'M' })).verdict === 'comment' && l6.calls.length === 0, 'verifyHumanCall: review.verify=false → no call either');
  ok((await verifyHumanCall({ llm: l6, cfg: vcfg, parsed: { verdict: 'request_changes', comments: [finding] }, material: 'M' })).verdict === 'request_changes' && l6.calls.length === 0, 'verifyHumanCall: request_changes → no call');
  ok(applyHumanVerifyResult(cmt(), null).verdict === 'comment', 'applyHumanVerifyResult: null result → unchanged');
}

// (1) Thread formatting + the thread is gathered on EVERY review (not only /docs-review)
{
  const bot = { type: 'Bot', login: 'docs-bot[bot]' };
  const t = formatPriorThread({
    botLogin: 'docs-bot[bot]',
    reviews: [{ user: bot, state: 'COMMENTED', commit_id: 'aaaaaaaaaa', body: 'R1 review', submitted_at: '2026-11-01T10:00:00Z' }],
    inline: [
      { user: bot, path: 'plans/x.md', line: 7, body: 'F1 finding', created_at: '2026-11-01T10:00:01Z' },
      { user: { type: 'User', login: 'owner' }, path: 'plans/x.md', line: 7, in_reply_to_id: 1, body: 'H1 reply: decided in the plan', created_at: '2026-11-01T11:00:00Z' },
    ],
    comments: [
      { user: { type: 'User', login: 'dev' }, body: '/docs-review again', created_at: '2026-11-01T09:00:00Z' },
      { user: { type: 'User', login: 'dev' }, body: 'C1 comment', created_at: '2026-11-01T12:00:00Z' },
    ],
  });
  ok(t.indexOf('R1') < t.indexOf('F1') && t.indexOf('F1') < t.indexOf('H1') && t.indexOf('H1') < t.indexOf('C1'), 'formatPriorThread: chronological, reviews + inline + conversation');
  ok(t.includes('[bot-review · COMMENTED · commit aaaaaaa]') && t.includes('[bot-finding · plans/x.md:7]') && t.includes('[@owner · plans/x.md:7 · reply]'), 'formatPriorThread: author, state, commit, file:line, reply marker');
  ok(!t.includes('/docs-review'), 'formatPriorThread: the command comment itself is skipped');
  const capped = formatPriorThread({ comments: [{ user: { login: 'a' }, body: 'OLD'.repeat(20), created_at: '2026-01-01' }, { user: { login: 'b' }, body: 'NEW', created_at: '2026-01-02' }], cap: 12 });
  ok(capped.length === 12 && capped.endsWith('NEW') && !capped.includes('OLDOLDOLD'), 'formatPriorThread: cap keeps the most recent');
  const sec = priorThreadSection('THREAD');
  ok(sec.includes('PRIOR REVIEW & DISCUSSION') && /do NOT raise again/.test(sec) && /DELTA/.test(sec) && sec.endsWith('THREAD'), 'priorThreadSection: header carries the do-not-repeat + delta rules');

  // End to end: a plan PR, ordinary `synchronize` (NOT /docs-review) — GitHub stubbed, clone off.
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const appKey = privateKey.export({ type: 'pkcs1', format: 'pem' });
  const realFetch = globalThis.fetch;
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
  const runPlan = async ({ llmReply, verifyReply, meta = {}, planReview = {}, files = null, headRef = 'plan/x', contents = {}, command = false }) => {
    const posted = [];
    const seen = { llm: [], verify: [], urls: [], issueComments: [] };
    const llm = async (sys, user) => { seen.llm.push(user); return llmReply; };
    const verifyLlm = async (sys, user) => { seen.verify.push({ sys, user }); return verifyReply(sys); };
    globalThis.fetch = async (url, init = {}) => {
      const uu = String(url);
      const m = init.method || 'GET';
      seen.urls.push(uu);
      if (uu.endsWith('/installation')) return uu.includes('/repos/locked/') ? reply(404, { message: 'Not Found' }) : reply(200, { id: 1 });
      if (uu.includes('/access_tokens')) return reply(201, { token: 'tok' });
      if (/\/repos\/(beta|cfg)\/comp$/.test(uu)) return reply(200, { default_branch: 'main' });
      const comp = /\/repos\/(beta|cfg)\/comp\/contents\/components\.md\?ref=main$/.exec(uu);
      if (comp) return reply(200, { sha: 'k', content: Buffer.from(`COMPONENTS-OF-${comp[1]}`).toString('base64') });
      if (uu.includes('/contents/') && m === 'PUT') return reply(201, {});
      const cm = /\/repos\/acme\/on-repo\/contents\/(.+)\?ref=(.+)$/.exec(uu);
      const ck = cm && `${decodeURI(cm[1])}@${decodeURIComponent(cm[2])}`;
      if (ck && ck in contents) {
        const v = contents[ck];
        return reply(200, Array.isArray(v) ? v : { sha: 'c', content: Buffer.from(v).toString('base64') });
      }
      if (uu.includes('/contents/')) return reply(404, { message: 'Not Found' });
      if (uu.includes('/issues/5/comments') && m === 'POST') { seen.issueComments.push(JSON.parse(init.body).body); return reply(201, { id: 77 }); }
      if (uu.includes('/issues/comments/') && uu.endsWith('/reactions')) return reply(201, {});
      if (uu.includes('/pulls/5/reviews') && m === 'POST') { posted.push(JSON.parse(init.body)); return reply(200, { id: 9 }); }
      if (uu.includes('/pulls/5/reviews')) return reply(200, [{ user: bot, state: 'COMMENTED', commit_id: 'old1234567', body: `Previous review.\n\n${HUMAN}`, submitted_at: '2026-11-01T10:00:00Z' }]);
      if (uu.includes('/pulls/5/comments')) return reply(200, [{ user: { type: 'User', login: 'owner' }, path: 'plans/x.md', line: 2, in_reply_to_id: 3, body: 'Decided: keeping X (owner)', created_at: '2026-11-01T11:00:00Z' }]);
      if (uu.includes('/issues/5/comments')) return reply(200, [{ user: { type: 'User', login: 'dev' }, body: 'Fixed section 2', created_at: '2026-11-01T12:00:00Z' }]);
      if (uu.includes('/pulls/5/files')) return reply(200, files || [{ filename: 'plans/x.md', status: 'modified', patch: '@@ -1,1 +1,3 @@\n a\n+b\n+c' }]);
      if (uu.includes('/pulls/5/requested_reviewers')) return reply(201, {});
      if (uu.endsWith('/repos/acme/on-repo/pulls/5')) {
        return reply(200, { number: 5, state: 'open', draft: false, title: 'plan: x', body: 'Owner decision: tariffs stay as they are.', user: { type: 'User', login: 'dev' }, head: { sha: 'h1', ref: headRef }, base: { ref: 'main' } });
      }
      return reply(404, { message: `unexpected ${m} ${uu}` });
    };
    const pcfg = { ...cfg, stateRepo: 'acme/docs', stateBranch: 'doc-bot/state', clone: { enabled: false }, planReview, repos: { 'on-repo': { ...meta, review: { enabled: true, mode: 'plan', ...meta.review } } } };
    try {
      const out = command
        ? await handleReviewCommand({ payload: { action: 'created', issue: { number: 5, pull_request: {} }, repository: { name: 'on-repo', owner: { login: 'acme' } }, comment: { id: 1, user: { type: 'User', login: 'dev' }, author_association: 'MEMBER', body: '/docs-review' } }, llm, verifyLlm, cfg: pcfg, appId: 1, appKey })
        : await handleReviewGate({ event: 'pull_request', payload: prEv({ headRef }), llm, verifyLlm, cfg: pcfg, appId: 1, appKey });
      return { out, posted, seen };
    } finally {
      globalThis.fetch = realFetch;
    }
  };

  const esc = await runPlan({
    llmReply: JSON.stringify({ verdict: 'comment', ambiguous: true, needs_human_reason: 'Is a cache needed?', summary: `The plan is fine, but there is a gap.\n\n${HUMAN}`, comments: [{ path: 'plans/x.md', line: 2, side: 'RIGHT', confidence: 90, body: 'no rollback' }] }),
    verifyReply: (sys) => (/genuine/.test(sys) ? '{"genuine":true,"why":"x"}' : '{"keep":[0],"drop":[]}'),
  });
  const userMsg = esc.seen.llm[0] || '';
  ok(userMsg.includes('PRIOR REVIEW & DISCUSSION') && userMsg.includes('Previous review.') && userMsg.includes('Decided: keeping X (owner)') && userMsg.includes('Fixed section 2'), 'thread: gathered on an ordinary synchronize review (no /docs-review force)');
  ok(esc.out.results[0].thread === true && esc.out.results[0].reReview === false, 'thread: result marks thread present, not a re-review');
  const rv = esc.posted[0];
  ok(rv?.event === 'REQUEST_CHANGES' && rv.comments?.length === 1 && rv.body.endsWith(RC_LINE) && rv.body.includes('A question for a human remains after the fixes: Is a cache needed?'), 'e2e: plan comment + inline finding → REQUEST_CHANGES with rewritten verdict');
  ok(esc.seen.verify.length === 1 && !/genuine/.test(esc.seen.verify[0].sys), 'e2e: escalated findings went through the blocking verify pass; no human-call check on request_changes');
  ok(esc.out.results[0].escalated === true && esc.out.results[0].llmVerdict === 'comment', 'e2e: result records the escalation');

  const dis = await runPlan({
    llmReply: JSON.stringify({ verdict: 'comment', ambiguous: true, needs_human_reason: 'Are tariffs affected?', summary: `The plan is fine.\n\n${HUMAN}`, comments: [] }),
    verifyReply: (sys) => (/genuine/.test(sys) ? '{"genuine":false,"why":"the decision is recorded in the PR description"}' : '{"keep":[],"drop":[]}'),
  });
  const rv2 = dis.posted[0];
  ok(rv2?.event === 'APPROVE' && rv2.body.endsWith(`The call for a human was withdrawn by the check: the decision is recorded in the PR description\n${APPROVE_LINE}`), 'e2e: comment without findings, call not genuine → APPROVE');
  ok(dis.seen.verify.length === 1 && dis.seen.verify[0].user.includes('Owner decision: tariffs stay as they are.') && dis.seen.verify[0].user.includes('PRIOR REVIEW & DISCUSSION'), 'e2e: the human-call check sees the PR description and the thread');
  ok(dis.out.results[0].humanCall === 'dismissed', 'e2e: result records the dismissed human call');

  // components.md comes from the docs repo's own <prefix>COMPONENTS_REPO (rc.componentsRepo), over the instance value.
  const approveOnly = { llmReply: JSON.stringify({ verdict: 'approve', summary: `OK.\n\n${APPROVE_LINE}`, comments: [] }), verifyReply: () => '{"keep":[],"drop":[]}' };
  const perRepo = await runPlan({ ...approveOnly, planReview: { componentsRepo: 'cfg/comp' }, meta: { planReview: { componentsRepo: 'beta/comp' } } });
  ok(perRepo.seen.llm[0]?.includes('COMPONENTS-OF-beta') && !perRepo.seen.urls.some((u) => u.includes('/repos/cfg/comp')), 'e2e plan: components.md fetched from the per-repo COMPONENTS_REPO, not the instance one');
  const inst = await runPlan({ ...approveOnly, planReview: { componentsRepo: 'cfg/comp' } });
  ok(inst.seen.llm[0]?.includes('COMPONENTS-OF-cfg'), 'e2e plan: no per-repo value → the instance componentsRepo');
  const warns = [];
  const realWarn = console.warn;
  console.warn = (...a) => warns.push(a.join(' '));
  const locked = await runPlan({ ...approveOnly, meta: { planReview: { componentsRepo: 'locked/comp' } } });
  console.warn = realWarn;
  ok(locked.posted[0]?.event === 'APPROVE' && !locked.seen.llm[0]?.includes('components.md (the map'), 'e2e plan: unreachable components repo → review still posted, no components section');
  ok(warns.some((w) => w.includes('locked/comp/components.md')), 'e2e plan: the unreachable components repo is logged');

  // A spec PR in a plan-mode repo is reviewed (it used to be skipped as «not a docs PR»), with the spec material.
  const recBase = '- id: amount\n  definition: >-\n    Old text.\n  basis:\n    - req: REQ-1\n  status: active\n';
  const recHead = '- id: amount\n  definition: >-\n    New text.\n  basis:\n    - req: REQ-1\n    - req: REQ-9\n  status: active\n';
  const specRun = await runPlan({
    ...approveOnly, headRef: 'feat/norm',
    files: [{ filename: 'spec/alpha/calc/quantities.yaml', status: 'modified', patch: '@@ -1,3 +1,3 @@\n - id: amount\n-    Old text.\n+    New text.' }],
    contents: {
      'spec/alpha/calc/quantities.yaml@h1': recHead,
      'spec/alpha/calc/quantities.yaml@main': recBase,
      'spec/alpha/calc@h1': [{ type: 'file', name: 'quantities.yaml', path: 'spec/alpha/calc/quantities.yaml' }, { type: 'file', name: 'principles.yaml', path: 'spec/alpha/calc/principles.yaml' }, { type: 'file', name: 'MAP.svc.md', path: 'spec/alpha/calc/MAP.svc.md' }],
      'spec/alpha/calc/principles.yaml@h1': '- id: P1\n  statement: PRINCIPLE-TEXT\n  basis:\n    - req: REQ-1\n  status: active\n',
      'requirements@h1': [{ type: 'dir', name: 'alpha' }],
      'requirements/alpha@h1': [{ type: 'file', name: 'REQ-1.md', path: 'requirements/alpha/REQ-1.md' }],
      'requirements/alpha/REQ-1.md@h1': '---\nid: REQ-1\ntitle: One\nstatus: active\ndomain: calc\n---\nMUST one',
    },
  });
  const specMsg = specRun.seen.llm[0] || '';
  ok(specRun.posted[0]?.event === 'APPROVE' && specRun.out.results[0].docKinds?.join() === 'spec', 'e2e spec: a plan-mode repo reviews a spec-only PR');
  ok(specMsg.includes('DOC KINDS CHANGED: spec') && specMsg.includes('New text.') && specMsg.includes('Old text.') && specMsg.includes('PRINCIPLE-TEXT') && !specMsg.includes('MAP.svc.md'),
    'e2e spec: head text, base text and the other record files of the domain (not the generated MAP) reach the prompt');
  ok(specMsg.includes('alpha/calc/amount (active) cites REQ-9 — missing in on-repo/requirements@h1') && !specMsg.includes('cites REQ-1 '), 'e2e spec: the basis check against the mirror at head flags only the missing REQ');

  // A review command on a PR the plan-mode repo does not review gets an answer, not a log line only.
  const botOnly = await runPlan({ ...approveOnly, headRef: 'feat/bot', files: [{ filename: 'bot/core.mjs', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' }], command: true });
  ok(botOnly.out.result?.skipped === 'plan-mode repo, not a docs PR' && botOnly.seen.issueComments.length === 1 && botOnly.seen.issueComments[0].includes('spec/') && !botOnly.posted.length && !botOnly.seen.llm.length,
    'e2e plan: the review command on a non-docs PR → a comment saying why, no review');
  const botAuto = await runPlan({ ...approveOnly, headRef: 'feat/bot', files: [{ filename: 'bot/core.mjs', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' }] });
  ok(botAuto.out.results[0].skipped === 'plan-mode repo, not a docs PR' && !botAuto.seen.issueComments.length, 'e2e plan: an automatic trigger on a non-docs PR stays quiet');
}

// --- Norm records in a docs PR: the basis check and the prompt parts ---
{
  const q = [
    '# Quantities.', '', '- id: a', '  definition: x', '  basis:', '    - req: REQ-1', '    - plan: p#3', '  status: active', '',
    '- id: b', '  definition: y', '  basis:', '    - req: "REQ-2"', '  status: proposed', '',
    '- id: c', '  definition: z', '  basis:', '    - req: REQ-3', '  status: superseded', '',
  ].join('\n');
  const recs = specRecordsOf([
    { path: 'spec/alpha/calc/quantities.yaml', text: q },
    { path: 'spec/alpha/calc/surfaces.yaml', text: '- id: screen\n  name: Screen\n' },
    { path: 'spec/README.md', text: '- id: nope\n  status: active\n' },
  ]);
  ok(JSON.stringify(recs.map((r) => [r.ref, r.status, r.reqs.join()])) === '[["alpha/calc/a","active","REQ-1"],["alpha/calc/b","proposed","REQ-2"],["alpha/calc/c","superseded","REQ-3"]]',
    'specRecordsOf: records with status and req refs; vocabulary entries and non-record files skipped');
  const reqs = [
    { id: 'REQ-1', status: 'proposed', path: 'requirements/alpha/REQ-1.md' },
    { id: 'REQ-2', status: 'proposed', path: 'requirements/all/REQ-2.md' },
    { id: 'REQ-3', status: 'deprecated', path: 'requirements/alpha/REQ-3.md' },
  ];
  const chk = specBasisCheck(recs, reqs);
  ok(chk.checked === 2 && chk.problems.length === 1 && chk.problems[0].record === 'alpha/calc/a' && chk.problems[0].state === 'proposed',
    'specBasisCheck: an active record citing a proposed REQ is flagged; a proposed one may cite it (all/ counts); superseded records are not checked');
  const other = specBasisCheck(recs, [{ id: 'REQ-1', status: 'active', path: 'requirements/beta/REQ-1.md' }, { id: 'REQ-2', status: 'active', path: 'requirements/alpha/REQ-2.md' }]);
  ok(other.problems.length === 1 && other.problems[0].req === 'REQ-1' && other.problems[0].state === 'missing', 'specBasisCheck: a REQ of another product is missing');
  const sec = specBasisSection({ ...chk, source: 'docs/requirements@h' });
  ok(sec.includes('SPEC BASIS') && sec.includes('- alpha/calc/a (active) cites REQ-1 — proposed in docs/requirements@h'), 'specBasisSection: one line per problem');
  ok(specBasisSection({ problems: [], checked: 4, source: 's' }).endsWith('all 4 req: references resolve (s)') && specBasisSection({ error: 'boom' }).endsWith('(unavailable: boom)') && specBasisSection(null) === '',
    'specBasisSection: clean, error and off');
  const nt = namedTexts([{ path: 'a', text: 'AAAA' }, { path: 'gone', text: null }, { path: 'b', text: 'BBBBBBBB' }, { path: 'c', text: 'C' }], { maxFileBytes: 6, maxTotalBytes: 10 });
  ok(nt.startsWith('### a\nAAAA') && !nt.includes('gone') && nt.includes('### b\nBBBBBB\n...[truncated]...') && nt.includes('total byte budget reached') && !nt.includes('### c'),
    'namedTexts: removed files skipped, per-file cap, total budget');
}

// --- Base-merge re-approval (base-merge.mjs) ---
// Fixtures: A = approved head, P = fresh main merged in, H = new head. «Update branch» / `git merge origin/main`
// makes H a merge commit with parents [A, P].
const BOT = { type: 'Bot', login: 'docs-bot[bot]' };
const isBotUser = (u) => u?.type === 'Bot';
const approvedAt = (sha, state = 'APPROVED', at = '2026-11-12T10:00:00Z') => ({ user: BOT, state, commit_id: sha, submitted_at: at });
const PATCH_A = '@@ -1,3 +1,4 @@\n ctx\n-old line\n+new line\n+second line\n ctx2';
// The same change, shifted by base commits: other @@ header and context — still only approved lines.
const PATCH_H = '@@ -10,3 +10,4 @@\n other ctx\n-old line\n+new line\n+second line\n more ctx';
const fixtureApi = ({ commits = {}, compares = {} } = {}) => {
  const calls = [];
  return {
    calls,
    getCommit: async (sha) => { calls.push(`commit ${sha}`); return commits[sha] ?? null; },
    compare: async (b, h) => { calls.push(`compare ${b}...${h}`); return compares[`${b}...${h}`] ?? null; },
  };
};
const cleanMerge = (over = {}) => ({
  commits: { h1: { sha: 'h1', parents: [{ sha: 'a1' }, { sha: 'p1' }] }, ...(over.commits || {}) },
  compares: {
    'main...p1': { status: 'identical' },
    'p1...a1': { files: [{ filename: 'src/x.js', patch: PATCH_A }] },
    'p1...h1': { files: [{ filename: 'src/x.js', patch: PATCH_H }] },
    ...(over.compares || {}),
  },
});
{
  // approvedAnchor
  ok(approvedAnchor([approvedAt('a1')], isBotUser).sha === 'a1', 'base-merge: last bot review APPROVED → anchor A');
  ok(!approvedAnchor([approvedAt('a1'), approvedAt('a2', 'CHANGES_REQUESTED', '2026-11-12T11:00:00Z')], isBotUser).ok, 'base-merge: last bot review REQUEST_CHANGES → no anchor');
  ok(!approvedAnchor([approvedAt('a1'), approvedAt('a2', 'COMMENTED', '2026-11-12T11:00:00Z')], isBotUser).ok, 'base-merge: last bot review COMMENT → no anchor');
  ok(approvedAnchor([approvedAt('a1'), { user: { type: 'User', login: 'dev' }, state: 'COMMENTED', commit_id: 'x', submitted_at: '2026-11-12T12:00:00Z' }], isBotUser).sha === 'a1', 'base-merge: a human review after the approval does not reset the anchor');
  ok(!approvedAnchor([], isBotUser).ok, 'base-merge: no bot review → no anchor');
  ok(!approvedAnchor(Array.from({ length: 100 }, () => approvedAt('a1')), isBotUser).ok, 'base-merge: a full page of 100 reviews → no anchor (the last may be on page 2)');

  // changedLines / onlyApprovedLines
  const cl = changedLines(PATCH_A);
  ok(cl.get('+new line') === 1 && cl.get('-old line') === 1 && !cl.has(' ctx') && ![...cl.keys()].some((k) => k.startsWith('@@')), 'base-merge: changedLines keeps only +/- lines, no context or @@');
  ok(onlyApprovedLines([{ filename: 'a', patch: PATCH_A }], [{ filename: 'a', patch: PATCH_H }]).ok, 'base-merge: same lines under other context → only approved');
  ok(onlyApprovedLines([{ filename: 'a', patch: PATCH_A }], []).ok, 'base-merge: nothing left over the base (PR already in main) → only approved');
  ok(!onlyApprovedLines([{ filename: 'a', patch: '+x' }], [{ filename: 'a', patch: '+x\n+x' }]).ok, 'base-merge: a line repeated more times than approved → new code');
  ok(!onlyApprovedLines([{ filename: 'a', patch: PATCH_A }], [{ filename: 'b', patch: '+new line' }]).ok, 'base-merge: a line in a file the approved diff did not touch → new code');
  ok(/no textual patch/.test(onlyApprovedLines([{ filename: 'img.png' }], [{ filename: 'img.png', status: 'modified' }]).reason), 'base-merge: file without patch (binary) → full review');
  ok(!onlyApprovedLines(Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}`, patch: '+a' })), []).ok, 'base-merge: ≥300 files → full review (compare may be truncated)');
  ok(!onlyApprovedLines(undefined, []).ok, 'base-merge: compare without files (404) → full review');

  // walkBaseMerges / baseMergeDecision on REST fixtures
  const dec = (fx, reviews = [approvedAt('a1')], headSha = 'h1') => baseMergeDecision({ reviews, isBotUser, headSha, baseRef: 'main', api: fixtureApi(fx) });
  const clean = await dec(cleanMerge());
  ok(clean.ok && clean.approved === 'a1' && clean.base === 'p1', 'base-merge: clean base merge → approve (A=a1, base p1)');
  const twice = await dec(cleanMerge({
    commits: { h2: { sha: 'h2', parents: [{ sha: 'h1' }, { sha: 'p2' }] } },
    compares: { 'main...p2': { status: 'identical' }, 'main...p1': { status: 'behind' }, 'p2...a1': { files: [{ filename: 'src/x.js', patch: PATCH_A }] }, 'p2...h2': { files: [{ filename: 'src/x.js', patch: PATCH_H }] } },
  }), [approvedAt('a1')], 'h2');
  ok(twice.ok && twice.base === 'p2', 'base-merge: two base merges in a row → approve, diffs from the freshest base');
  const conflictFix = await dec(cleanMerge({ compares: { 'p1...h1': { files: [{ filename: 'src/x.js', patch: `${PATCH_H}\n+fixed in the conflict resolution` }] } } }));
  ok(!conflictFix.ok && /not in the approved diff/.test(conflictFix.reason), 'base-merge: an edit in the conflict resolution → full review');
  const plainCommit = await dec(cleanMerge({ commits: { h1: { sha: 'h1', parents: [{ sha: 'a1' }] } } }));
  ok(!plainCommit.ok && /not a two-parent merge/.test(plainCommit.reason), 'base-merge: an ordinary commit after the approval → full review');
  const commitThenMerge = await dec(cleanMerge({ commits: { h1: { sha: 'h1', parents: [{ sha: 'c1' }, { sha: 'p1' }] }, c1: { sha: 'c1', parents: [{ sha: 'a1' }] } } }));
  ok(!commitThenMerge.ok, 'base-merge: a code commit hidden under the merge → full review');
  const foreignMerge = await dec(cleanMerge({ compares: { 'main...p1': { status: 'diverged' } } }));
  ok(!foreignMerge.ok && /not in main/.test(foreignMerge.reason), 'base-merge: merged a branch that is not the base → full review');
  const rc0 = await dec(cleanMerge(), [approvedAt('a1'), approvedAt('a1', 'CHANGES_REQUESTED', '2026-11-12T11:00:00Z')]);
  ok(!rc0.ok && /CHANGES_REQUESTED/.test(rc0.reason), 'base-merge: last bot review REQUEST_CHANGES → full review');
  const bin = await dec(cleanMerge({ compares: { 'p1...a1': { files: [{ filename: 'logo.png', status: 'added' }] }, 'p1...h1': { files: [{ filename: 'logo.png', status: 'added' }] } } }));
  ok(!bin.ok && /no textual patch/.test(bin.reason), 'base-merge: binary file (no patch) → full review');
  const far = fixtureApi({
    commits: Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`m${i}`, { sha: `m${i}`, parents: [{ sha: `m${i + 1}` }, { sha: 'p1' }] }])),
    compares: { 'main...p1': { status: 'identical' } },
  });
  const tooLong = await walkBaseMerges(far, { headSha: 'm0', approvedSha: 'zzz', baseRef: 'main' });
  ok(!tooLong.ok && far.calls.filter((c) => c.startsWith('commit')).length === 5, 'base-merge: stops after 5 merges without reaching A → full review');
  ok(!(await dec(cleanMerge(), [approvedAt('h1')])).ok, 'base-merge: head is the approved commit → nothing to do');

  const body = baseMergeApproveBody('p1abcdef0', 'a1abcdef0');
  ok(body.includes('`p1abcde`') && body.includes('`a1abcde`') && body.split('\n').at(-1) === 'Verdict: no changes required.', 'base-merge: approval body names base + approved, ends with the verdict line');
}

// --- LLM errors: classification + the PR comment (plan §3.2) ---
{
  ok([401, 402, 403, 413].every(isTerminalLlmStatus) && ![408, 429, 500, 502, 503, 504].some(isTerminalLlmStatus), 'llm: 401/402/403/413 terminal, 408/429/5xx transient');
  const nginx413 = '<html>\r\n<head><title>413 Request Entity Too Large</title></head>\r\n<body>\r\n<center><h1>413 Request Entity Too Large</h1></center>';
  ok(llmErrorReason(413, nginx413) === '413 Request Entity Too Large', `llm: nginx HTML error page → its <title> (got ${llmErrorReason(413, nginx413)})`);
  const litellm402 = JSON.stringify({ error: { message: 'litellm.APIError: APIError: DeepseekException - Insufficient Balance. Received Model Group=deepseek-v4-pro\nAvailable Model Group Fallbacks=None', type: null, param: null, code: '402' } });
  ok(llmErrorReason(402, litellm402) === '402 Insufficient Balance', `llm: LiteLLM 402 body → «402 Insufficient Balance» (got ${llmErrorReason(402, litellm402)})`);
  ok(!llmErrorReason(401, '{"error":{"message":"Authentication Error, Invalid proxy server token passed. key=sk-abcdef123456"}}').includes('abcdef123456'), 'llm: a key in the error body is masked');
  ok(llmErrorReason(503, 'x'.repeat(500)).length < 120, 'llm: reason is capped');

  const body = llmUnavailableBody({ reason: '402 Insufficient Balance', headSha: 'h1' });
  ok(body.startsWith(LLM_UNAVAILABLE_MARKER) && body.includes('Review not done: the LLM is unavailable (`402 Insufficient Balance`). Retry: `/docs-review`'), 'llm: comment = marker + the plan text');
  const mine = [{ user: BOT, body }];
  ok(llmUnavailableNoted(mine, 'h1', null) && !llmUnavailableNoted(mine, 'h2', null), 'llm: comment dedup is per head');
  ok(!llmUnavailableNoted([{ user: { type: 'User', login: 'dev' }, body }], 'h1', null), 'llm: a human quoting the marker does not count');
  const e402 = new LlmError('LLM -> 402', { status: 402, terminal: true });
  const e503 = new LlmError('LLM -> 503', { status: 503 });
  ok(llmFailureIsFinal(e402, false) && llmFailureIsFinal(e503, true) && !llmFailureIsFinal(e503, false) && !llmFailureIsFinal(new Error('GH 502'), true), 'llm: final = terminal, or a transient LLM error on the last attempt; GitHub errors never');
}

// --- End to end through handleReviewGate / handleReviewCommand: code repo, GitHub stubbed, clone off ---
{
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const appKey = privateKey.export({ type: 'pkcs1', format: 'pem' });
  const realFetch = globalThis.fetch;
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
  const contract = Buffer.from('rules\n## Output\n{"verdict": "approve"}').toString('base64');
  const APPROVE_JSON = JSON.stringify({ verdict: 'approve', summary: 'OK.\n\nVerdict: no changes required.', comments: [] });
  const run = async ({ fx = cleanMerge(), reviews = [approvedAt('a1')], comments = [], repo = {}, llm: llmImpl, chat = null, command = false, lastAttempt = false, requirements, noContract = false, prFiles = null, top = {}, reviewCfg = {}, durable = null, durableJob = null } = {}) => {
    const posted = [];
    const prompts = [];
    let llmCalls = 0;
    const llm = async (system, user) => { llmCalls += 1; prompts.push(user); return llmImpl ? llmImpl(user) : APPROVE_JSON; };
    if (chat) llm.chat = async (messages, opts) => { llmCalls += 1; prompts.push(messages.map((m) => m.content).join('\n')); return chat(messages, opts); };
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      const m = init.method || 'GET';
      if (u.endsWith('/installation')) return reply(200, { id: 1 });
      if (u.includes('/access_tokens')) return reply(201, { token: 'tok' });
      if (u.includes('/repos/acme/dev-kit/contents/')) return reply(200, { sha: 'c1', content: contract });
      if (u.includes('/repos/beta/kit/contents/')) return reply(200, { sha: 'c2', content: contract });
      if (u.includes('/contents/') && m === 'PUT') return reply(201, {});
      if (u.includes('/contents/')) return reply(404, { message: 'Not Found' });
      if (u.includes('/pulls/5/reviews') && m === 'POST') { posted.push({ kind: 'review', ...JSON.parse(init.body) }); return reply(200, { id: 9 }); }
      if (u.includes('/pulls/5/reviews')) return reply(200, reviews);
      if (u.includes('/issues/5/comments') && m === 'POST') { posted.push({ kind: 'comment', ...JSON.parse(init.body) }); return reply(201, { id: 10 }); }
      const commandId = /\/issues\/comments\/(\d+)$/.exec(u)?.[1];
      if (commandId && m === 'GET') return reply(200, { id: Number(commandId), user: { type: 'User', login: 'other-reviewer' }, author_association: 'MEMBER', body: '/docs-review' });
      if (u.includes('/issues/comments/1/reactions') && m === 'POST') { posted.push({ kind: 'reaction', ...JSON.parse(init.body) }); return reply(201, {}); }
      if (u.includes('/issues/5/comments')) return reply(200, comments);
      if (u.includes('/pulls/5/comments')) return reply(200, []);
      if (u.includes('/pulls/5/files')) return reply(200, prFiles || [{ filename: 'src/x.js', status: 'modified', patch: PATCH_H }]);
      const gc = /\/git\/commits\/(\w+)$/.exec(u);
      if (gc) return fx.commits[gc[1]] ? reply(200, fx.commits[gc[1]]) : reply(404, {});
      const cmp = /\/compare\/(.+)$/.exec(u);
      if (cmp) return fx.compares[cmp[1]] ? reply(200, fx.compares[cmp[1]]) : reply(404, {});
      if (u.endsWith('/repos/acme/on-repo/pulls/5')) {
        return reply(200, { number: 5, state: 'open', draft: false, title: 't', body: '', user: { type: 'User', login: 'dev' }, head: { sha: 'h1', ref: 'feat/x' }, base: { ref: 'main' } });
      }
      return reply(404, { message: `unexpected ${m} ${u}` });
    };
    const ccfg = {
      ...cfg, stateRepo: 'acme/docs', stateBranch: 'doc-bot/state', clone: { enabled: false }, ...top,
      review: { ...cfg.review, contractSource: noContract ? null : { repo: 'acme/dev-kit', path: 'c.md', ref: 'main' }, requirements, ...reviewCfg },
      repos: { 'on-repo': { review: { enabled: true, ...repo } } },
    };
    try {
      const out = durable
        ? await runQueuedReview({
          forge: createGithubForge({ appId: 1, appKey }), cfg: ccfg, queue: durable,
          job: durableJob ?? { id: 'test-review-operation', full: 'acme/on-repo', prNumber: 5, headSha: 'h1', commentId: 1 },
          llm: withLlmBalanceRetry(llm, durable, 'test-model'), verifyLlm: llm, lastAttempt,
        })
        : command ? await handleReviewCommand({ payload: { action: 'created', issue: { number: 5, pull_request: {} }, repository: { name: 'on-repo', owner: { login: 'acme' } }, comment: { id: 1, user: { type: 'User', login: 'dev' }, author_association: 'MEMBER', body: '/docs-review' } }, llm, verifyLlm: llm, cfg: ccfg, appId: 1, appKey, lastAttempt })
        : await handleReviewGate({ event: 'pull_request', payload: prEv(), llm, verifyLlm: llm, cfg: ccfg, appId: 1, appKey, lastAttempt });
      return { out, posted, llmCalls, prompts, threw: null };
    } catch (e) {
      return { out: null, posted, llmCalls, prompts, threw: e };
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  const review = (r) => r.posted.find((p) => p.kind === 'review');

  const a = await run();
  ok(a.llmCalls === 0 && review(a)?.event === 'APPROVE' && review(a).commit_id === 'h1', 'e2e base-merge: clean merge of the base → APPROVE on H without the LLM');
  ok(review(a)?.body.startsWith('Only a merge of base `p1`') && review(a).body.endsWith('Verdict: no changes required.'), 'e2e base-merge: approval body from the plan');
  ok(a.out.results[0].mode === 'base-merge' && a.out.results[0].verdict === 'approve', 'e2e base-merge: result mode base-merge');

  const b = await run({ fx: cleanMerge({ compares: { 'p1...h1': { files: [{ filename: 'src/x.js', patch: `${PATCH_H}\n+conflict fix` }] } } }) });
  ok(b.llmCalls === 1 && b.out.results[0].mode === 'code', 'e2e base-merge: edit in the conflict resolution → full LLM review');
  const c = await run({ fx: cleanMerge({ commits: { h1: { sha: 'h1', parents: [{ sha: 'a1' }] } } }) });
  ok(c.llmCalls === 1 && c.out.results[0].mode === 'code', 'e2e base-merge: ordinary commit → full LLM review');
  const d = await run({ reviews: [approvedAt('a1'), approvedAt('a1', 'CHANGES_REQUESTED', '2026-11-12T11:00:00Z')] });
  ok(d.llmCalls === 1, 'e2e base-merge: last bot review REQUEST_CHANGES → full LLM review');
  const e = await run({ fx: cleanMerge({ compares: { 'p1...h1': { files: [{ filename: 'logo.png', status: 'modified' }] } } }) });
  ok(e.llmCalls === 1, 'e2e base-merge: binary file without patch → full LLM review');
  const f = await run({ command: true });
  ok(f.llmCalls === 1 && f.out.result.mode === 'code', 'e2e base-merge: /docs-review → full LLM review even for a clean base merge');
  const g = await run({ repo: { baseMergeApprove: false } });
  ok(g.llmCalls === 1, 'e2e base-merge: DOCS_BOT_REVIEW_BASE_MERGE_APPROVE=false → full LLM review');
  const h = await run({ fx: { commits: {}, compares: {} } });
  ok(h.llmCalls === 1 && !h.threw, 'e2e base-merge: GitHub 404s inside the check → full review, not a retry');
  const rq = await run({ command: true, requirements: { enabled: true, repo: 'acme/docs', path: 'requirements', maxBytes: 24000 } });
  ok(!rq.threw && rq.llmCalls >= 1 && review(rq) && !rq.prompts[0].includes('PRODUCT REQUIREMENTS'), 'e2e requirements: docs repo unreadable → review still posted, no requirements section');
  ok(f.prompts.every((p) => !p.includes('PRODUCT REQUIREMENTS')), 'e2e requirements: flag off (default) → no section in the prompt');
  // review.contractSource null (the template default): code review is skipped, nothing posted, no LLM call.
  const nc = await run({ command: true, noContract: true });
  ok(!nc.threw && nc.llmCalls === 0 && !nc.posted.some((p) => p.kind !== 'reaction') && nc.out.result.skipped === 'review.contractSource not configured',
    'e2e contract: contractSource not set → code review skipped with a reason');

  let stored;
  const durable = {
    publication: () => stored,
    beginPublication: (_id, data) => { stored = { followups: JSON.stringify(data) }; },
    published: () => { stored.review_key = 'review-9'; },
    pause: () => null,
    defer: () => 12345,
  };
  const applied = await run({ reviews: [], durable });
  ok(review(applied)?.event === 'APPROVE' && JSON.parse(stored?.followups).author === 'dev',
    'durable command: attributes published review to the PR author instead of the command author');
  stored = undefined;
  const waiting = await run({ reviews: [], durable, lastAttempt: true, llm: () => {
    throw new LlmError('LLM -> 402 Insufficient Balance', { status: 402, terminal: true, reason: '402 Insufficient Balance' });
  } });
  ok(waiting.threw?.deferReason === 'llm_balance' && waiting.threw.until === 12345 &&
    waiting.posted.every((entry) => entry.kind === 'reaction'), 'durable command: balance error defers without a terminal comment');

  // Per-repo contract repo (<prefix>CONTRACT_REPO): the code review reads the contract from it.
  const pc = await run({ command: true, repo: { contractRepo: 'beta/kit' } });
  ok(!pc.threw && pc.out.result.contract === 'beta/kit@main blob=c2', 'e2e contract: per-repo CONTRACT_REPO → contract read from that repo');
  const pn = await run({ command: true, noContract: true, repo: { contractRepo: 'beta/kit' } });
  ok(pn.threw && /need repo \+ path; repo beta\/kit/.test(pn.threw.message) && pn.llmCalls === 0,
    'e2e contract: per-repo repo with no instance path → half-configured → throws naming the repo (as a half-configured config does)');

  // Review in parts: a diff over maxDiffChars is split; each part is reviewed, then a synthesis pass.
  const bigPatch = (n) => `@@ -1,1 +1,${n} @@\n${Array.from({ length: n }, (_, i) => `+line ${i}`).join('\n')}`;
  const bigFiles = ['src/a.js', 'src/b.js', 'src/c.js'].map((filename) => ({ filename, status: 'modified', additions: 60, deletions: 0, patch: bigPatch(60) }));
  const bigPr = { reviews: [], fx: { commits: {}, compares: {} }, prFiles: bigFiles, top: { maxDiffChars: 900 } };
  const parts = await run({ ...bigPr, command: true });
  const partPrompts = parts.prompts.filter((p) => p.includes('REVIEW IN PARTS: this is part'));
  ok(!parts.threw && parts.out.result.parts === 3 && partPrompts.length === 3, 'e2e parts: 3 files over maxDiffChars → 3 part requests');
  ok(parts.prompts.some((p) => p.includes('FINAL PASS OF A REVIEW IN PARTS')) && parts.llmCalls === 4, 'e2e parts: + one synthesis request');
  ok(review(parts)?.event === 'APPROVE' && !parts.out.result.coverage.unseen.length, 'e2e parts: every file seen → the approve stands');
  ok(partPrompts.every((p) => (p.match(/^### src\//gm) || []).length === 1), 'e2e parts: each part carries only its own file');
  // ac: docs-bot-latest-head#AC-6
  const inboxAttempts = [];
  const scheduledRetries = [];
  const partCalls = [];
  let finishJob;
  const finishedJob = new Promise((resolve) => { finishJob = resolve; });
  const inbox = createInbox({
    run: async (_job, attempt) => {
      inboxAttempts.push(attempt);
      const result = await run({ ...bigPr, llm: (prompt) => {
        const file = /\[this part\] (src\/[^\s]+)/.exec(prompt)?.[1];
        if (!file) return APPROVE_JSON;
        partCalls.push(file);
        if (file === 'src/b.js' && partCalls.filter((name) => name === file).length === 1) return '';
        return APPROVE_JSON;
      } });
      finishJob(result);
      return Boolean(result.threw);
    },
    setTimer: (_callback, delay) => scheduledRetries.push(delay),
    clearTimer: () => {},
    log: () => {},
  });
  inbox.push({ delivery: 'multipart-review' });
  const recovered = await finishedJob;
  await new Promise(setImmediate); // Let the inbox settle the job before checking its timers.
  await inbox.drain();
  ok(inboxAttempts.join(',') === '1' && !scheduledRetries.length && !recovered.threw,
    'e2e malformed review: recovery stays within the first inbox attempt and schedules no delayed retry');
  ok(partCalls.sort().join(',') === 'src/a.js,src/b.js,src/b.js,src/c.js',
    'e2e malformed review: only the failed part calls the model again');
  ok(recovered.llmCalls === 5 && recovered.posted.filter((p) => p.kind === 'review').length === 1 && review(recovered)?.event === 'APPROVE',
    'e2e malformed review: recovery still synthesizes and publishes the review once');

  const repairableDraft = '{"verdict":"approve","summary":"OK","comments":[],}';
  const repair = await run({ ...bigPr, llm: (prompt) => {
    if (prompt === repairableDraft) return APPROVE_JSON;
    if (prompt.includes('[this part] src/b.js')) return repairableDraft;
    return APPROVE_JSON;
  } });
  ok(!repair.threw && review(repair)?.event === 'APPROVE' && repair.llmCalls === 5
    && repair.prompts.filter((p) => p === repairableDraft).length === 1
    && repair.prompts.filter((p) => p.includes('[this part] src/b.js')).length === 1,
    'e2e malformed review: a repairable response is reformatted without sending the diff again');

  const changesDraft = repairableDraft.replace('approve', 'request_changes');
  const untrustedRepair = await run({ ...bigPr, llm: (prompt) => {
    if (prompt === changesDraft) return APPROVE_JSON;
    if (!prompt.includes('[this part] src/b.js')) return APPROVE_JSON;
    return changesDraft;
  } });
  ok(!untrustedRepair.threw && untrustedRepair.out.results[0].outcome === 'review_incomplete' && !review(untrustedRepair)
    && untrustedRepair.prompts.filter((p) => p.includes('[this part] src/b.js')).length === 2,
    'e2e malformed review: a repair cannot turn a request for changes into an approval');

  const exhausted = await run({ ...bigPr, llm: (prompt) => prompt.includes('[this part] src/b.js') ? '{}' : APPROVE_JSON });
  ok(!exhausted.threw && exhausted.out.results[0].outcome === 'review_incomplete'
    && exhausted.out.results[0].failedParts.join(',') === '2' && !review(exhausted),
    'e2e malformed review: exhausted part recovery acknowledges an incomplete review without publishing a verdict');
  ok(exhausted.llmCalls === 5 && exhausted.prompts.filter((p) => p.includes('[this part] src/b.js')).length === 3
    && exhausted.prompts.filter((p) => /\[this part\] src\/[ac]\.js/.test(p)).length === 2
    && exhausted.posted.some((p) => p.kind === 'comment' && p.body.includes('Review incomplete:')),
    'e2e malformed review: bounded local recovery lets the other parts finish and reports the failed part');

  // ac: docs-bot-latest-head#AC-12
  const queueDir = mkdtempSync(join(tmpdir(), 'docs-bot-part-test-'));
  const queuePath = join(queueDir, 'queue.sqlite3');
  let queue = await openReviewQueue(queuePath);
  try {
    const intent = { full: 'acme/on-repo', repo: 'acme/on-repo', prNumber: 5, prs: [5], headSha: 'h1' };
    queue.replace(null, [{ ...intent, commentId: 1 }]);
    const first = queue.claim().job;
    const missing = await run({ ...bigPr, durable: queue, durableJob: first,
      llm: (prompt) => prompt.includes('[this part] src/b.js') ? '{}' : APPROVE_JSON });
    ok(missing.out?.outcome === 'review_incomplete' && !review(missing),
      'durable multipart review: the first attempt records the incomplete result');
    queue.finish(first.id);
    queue.close();
    queue = await openReviewQueue(queuePath);
    queue.replace(null, [{ ...intent, commentId: 2 }]);
    const next = queue.claim().job;
    const resumed = await run({ ...bigPr, durable: queue, durableJob: next,
      comments: missing.posted.filter((p) => p.kind === 'comment').map((p) => ({ user: BOT, body: p.body })) });
    ok(resumed.llmCalls === 2 && resumed.prompts[0].includes('[this part] src/b.js') && review(resumed)?.event === 'APPROVE',
      'durable multipart review: after reopening SQLite only the failed part and synthesis call the model');
    queue.finish(next.id);
  } finally {
    queue.close();
    rmSync(queueDir, { recursive: true, force: true });
  }

  const finding = JSON.stringify({ verdict: 'request_changes', summary: 'Bug.\n\nVerdict: changes required.', comments: [{ path: 'src/b.js', line: 3, body: 'bug', severity: 'major', confidence: 95 }] });
  const keepAll = JSON.stringify({ keep: [0], drop: [] });
  const oneBad = await run({ ...bigPr, command: true, llm: (u) => (u.includes('FINDINGS TO VERIFY') ? keepAll : u.includes('[this part] src/b.js') ? finding : APPROVE_JSON) });
  ok(review(oneBad)?.event === 'REQUEST_CHANGES' && review(oneBad).comments.some((c) => c.path === 'src/b.js'), 'e2e parts: a finding in one part → request_changes with its comment');
  const capped = await run({ ...bigPr, command: true, reviewCfg: { parts: { max: 1 } } });
  ok(review(capped)?.event === 'REQUEST_CHANGES' && capped.out.result.coverage.unseen.join(',') === 'src/b.js,src/c.js' && capped.llmCalls === 1,
    'e2e parts: over review.parts.max → the rest is unseen → fail closed');
  const off = await run({ ...bigPr, command: true, reviewCfg: { coverage: { failClosed: false }, parts: { max: 1 } } });
  ok(review(off)?.event === 'APPROVE', 'e2e parts: coverage.failClosed=false → the note only');

  // Reviewer tools: the code reviewer calls a tool; the skeptic (verify) sees what it fetched.
  const toolTurns = [
    { tool_calls: [{ id: 't1', type: 'function', function: { name: 'search_requirements', arguments: '{"query":"anything"}' } }] },
    { content: JSON.stringify({ verdict: 'request_changes', summary: 'Bug.\n\nVerdict: changes required.', comments: [{ path: 'src/x.js', line: 1, body: 'bug', severity: 'major', confidence: 95 }] }) },
  ];
  const tl = await run({ reviews: [], fx: { commits: {}, compares: {} }, command: true, chat: async () => toolTurns.shift(), llm: (u) => (u.includes('FINDINGS TO VERIFY') ? JSON.stringify({ keep: [0], drop: [] }) : APPROVE_JSON) });
  ok(!tl.threw && tl.out.result.toolCalls === 1 && review(tl)?.event === 'REQUEST_CHANGES', 'e2e tools: a tool round, then the verdict');
  ok(tl.prompts.some((p) => p.includes('--- TOOLS ---')) && tl.prompts.some((p) => p.includes('FINDINGS TO VERIFY') && p.includes('MATERIAL THE REVIEWER FETCHED WITH TOOLS')),
    'e2e tools: the prompt offers the tools; verify gets the fetched material');
  const nt = await run({ reviews: [], fx: { commits: {}, compares: {} }, command: true, reviewCfg: { tools: { enabled: false } }, chat: async () => { throw new Error('chat must not be called'); } });
  ok(!nt.threw && review(nt)?.event === 'APPROVE' && nt.prompts.every((p) => !p.includes('--- TOOLS ---')), 'e2e tools: review.tools.enabled=false → one plain call');

  // LLM unavailable. A fresh PR (no approval yet) → the full review runs and hits the LLM error.
  const fresh = { reviews: [], fx: { commits: {}, compares: {} } };
  const t402 = await run({ ...fresh, llm: () => { throw new LlmError('LLM -> 402 x', { status: 402, terminal: true, reason: '402 Insufficient Balance' }); } });
  const cm = t402.posted.filter((p) => p.kind === 'comment');
  ok(!t402.threw && t402.out.results[0].outcome === 'llm_unavailable', 'e2e llm: 402 → terminal: no throw (message acknowledged, no retry)');
  ok(t402.llmCalls === 1 && cm.length === 1 && cm[0].body.includes(LLM_UNAVAILABLE_MARKER) && cm[0].body.includes('`402 Insufficient Balance`'), 'e2e llm: 402 → exactly one comment with the marker and reason');
  ok(!review(t402), 'e2e llm: 402 → no review posted');
  const again = await run({ ...fresh, comments: cm.map((x) => ({ user: BOT, body: x.body })), llm: () => { throw new LlmError('LLM -> 402 x', { status: 402, terminal: true, reason: '402 Insufficient Balance' }); } });
  ok(!again.threw && !again.posted.some((p) => p.kind === 'comment') && again.out.results[0].commented === false, 'e2e llm: 402 again on the same head → no second comment');
  // ac: docs-bot-latest-head#AC-13
  const e503 = () => { throw new LlmError('LLM -> 503 overloaded', { status: 503, reason: '503 overloaded' }); };
  const last = await run({ ...fresh, llm: e503, lastAttempt: true });
  ok(!last.threw && last.posted.filter((p) => p.kind === 'comment').length === 1 && last.out.results[0].outcome === 'llm_unavailable', 'e2e llm: 503 on the last attempt → comment, acknowledged');
  const mid = await run({ ...fresh, llm: e503, lastAttempt: false });
  ok(mid.threw instanceof LlmError && !mid.posted.length, 'e2e llm: 503 not on the last attempt → throw (queue retries), no comment');
  const cmd402 = await run({ ...bigPr, command: true, llm: () => { throw new LlmError('LLM -> 402', { status: 402, terminal: true, reason: '402 Insufficient Balance' }); } });
  ok(!cmd402.threw && cmd402.out.result.outcome === 'llm_unavailable' && cmd402.posted.filter((p) => p.kind === 'comment').length === 1, 'e2e llm: /docs-review hitting 402 → the same comment');
  ok(cmd402.posted.some((p) => p.kind === 'reaction' && p.content === 'eyes'), 'e2e command: 👀 reaction on the command comment');
  const e413 = () => { throw new LlmError('LLM -> 413 <html>', { status: 413, terminal: true, reason: '413 Request Entity Too Large' }); };
  const g413 = await run({ ...fresh, llm: e413 });
  const c413 = g413.posted.filter((p) => p.kind === 'comment');
  ok(!g413.threw && c413.length === 1 && c413[0].body.includes('413 Request Entity Too Large'), 'e2e llm: 413 → terminal at once (no retry delays), one comment');
  const cmdAfter = await run({ ...bigPr, command: true, comments: c413.map((x) => ({ user: BOT, body: x.body })), llm: e413 });
  ok(!cmdAfter.threw && cmdAfter.posted.filter((p) => p.kind === 'comment').length === 1, 'e2e command: after an «LLM unavailable» note on this head the command STILL gets a reply (was silent for hours)');
  const big = await run({ ...bigPr, command: true, repo: { maxPromptBytes: 10 } });
  ok(!big.threw && big.llmCalls === 0 && big.posted.filter((p) => p.kind === 'comment').some((p) => p.body.includes(PROMPT_TOO_LARGE_MARKER)), 'e2e budget: prompt over review.maxPromptBytes → no LLM call, explicit comment asking a human');
}

// --- product requirements (docs/requirements/<product>/REQ-n.md) ---
{
  const reqText = (id, status = 'active', extra = '') =>
    `---\nid: ${id}\ntitle: Title ${id}\nstatus: ${status}            # proposed | active | superseded | deprecated\ndomain: Billing & limits\nproducts: [all, alpha]\nowner: alice\nsuperseded_by:            # filled when a newer version lands\n${extra}---\n\n**MUST:** rule of ${id}\n\n**Why:** because\n`;
  const r = parseRequirementFile(reqText('REQ-12'), 'requirements/all/REQ-12.md');
  ok(r.id === 'REQ-12' && r.title === 'Title REQ-12' && r.status === 'active' && r.domain === 'Billing & limits', 'parseRequirementFile: id/title/status/domain, inline # comment stripped');
  ok(JSON.stringify(r.products) === '["all","alpha"]' && r.meta.superseded_by === '' && r.meta.owner === 'alice', 'parseRequirementFile: [a, b] list, empty value with only a comment → empty');
  ok(r.body.startsWith('**MUST:** rule of REQ-12') && r.body.endsWith('because'), 'parseRequirementFile: body = MUST + Why, front matter dropped');
  const listed = parseRequirementFile(reqText('REQ-3', 'active', 'verified_by:\n  - x/e2e/cases/a.yaml\n  - "x/e2e/cases/b.yaml"\n'), 'p');
  ok(JSON.stringify(listed.meta.verified_by) === '["x/e2e/cases/a.yaml","x/e2e/cases/b.yaml"]', 'parseRequirementFile: block "- item" list');
  ok(parseRequirementFile('no front matter', 'x') === null && parseRequirementFile('---\ntitle: t\n---\nbody', 'x') === null, 'parseRequirementFile: no front matter / no id → null');

  const items = [
    parseRequirementFile(reqText('REQ-10'), 'requirements/all/REQ-10.md'),
    parseRequirementFile(reqText('REQ-2'), 'requirements/all/REQ-2.md'),
    parseRequirementFile(reqText('REQ-7', 'superseded'), 'requirements/all/REQ-7.md'),
    parseRequirementFile(reqText('REQ-5', 'proposed'), 'requirements/alpha/REQ-5.md'),
    parseRequirementFile(reqText('REQ-30'), 'requirements/alpha/REQ-30.md'),
    parseRequirementFile(reqText('REQ-4', 'deprecated'), 'requirements/alpha/REQ-4.md'),
  ];
  const sel = selectActiveRequirements(items, { product: 'alpha' });
  ok(sel.map((x) => x.id).join(',') === 'REQ-30,REQ-2,REQ-10', 'selectActiveRequirements: only active; product first, then all/, by REQ number');
  ok(selectActiveRequirements(items).map((x) => x.id).join(',') === 'REQ-2,REQ-10,REQ-30', 'selectActiveRequirements: no product → plain REQ order');

  const src = { items: sel, source: 'docs/requirements@main', maxBytes: 24000 };
  const sec = renderRequirementsSection(src);
  ok(sec.includes('--- PRODUCT REQUIREMENTS (active; source docs/requirements@main) ---') && sec.includes('### REQ-30 — Title REQ-30 (Billing & limits)') && sec.includes('**MUST:** rule of REQ-2'), 'renderRequirementsSection: header with source + one block per requirement');
  ok(sec.indexOf('REQ-30') < sec.indexOf('REQ-2 ') && !sec.includes('truncated'), 'renderRequirementsSection: keeps the selected order, nothing cut within budget');
  ok(renderRequirementsSection({ items: [], source: 'docs/requirements@main' }).endsWith('---\n(none for this repo)'), 'renderRequirementsSection: empty list → «(none for this repo)»');
  ok(renderRequirementsSection(null) === '' && renderRequirementsSection({ error: 'boom' }) === '', 'renderRequirementsSection: off / load error → no section');
  const one = Buffer.byteLength(`### REQ-30 — Title REQ-30 (Billing & limits)\n${sel[0].body}\n`);
  const cut = renderRequirementsSection({ ...src, maxBytes: one + 10 });
  ok(cut.includes('REQ-30') && !cut.includes('REQ-10') && cut.includes('[truncated: 2 requirements omitted]') && cut.endsWith(DEFERRED_RULE), 'renderRequirementsSection: cut at maxBytes on a whole requirement + omitted count');
  ok(requirementsAttr(null) === undefined && requirementsAttr({ error: 'x' }) === 'error' && requirementsAttr({ items: [] }) === 'none' && requirementsAttr(src) === '3', 'requirementsAttr: off / error / none / count');

  const base = { full: 'acme/x', prNumber: 7, baseRef: 'main', headSha: 'h', reviewMd: 'RULES', diffText: 'DIFF' };
  const cm = buildReviewUserMessage({ ...base, requirements: src, prDescription: 'PR text' });
  ok(cm.indexOf('REPO REVIEW.md (overlay') < cm.indexOf('PRODUCT REQUIREMENTS') && cm.indexOf('PRODUCT REQUIREMENTS') < cm.indexOf('CODE DIFF'), 'buildReviewUserMessage: requirements right after the REVIEW.md overlay');
  ok(buildReviewUserMessage(base) === buildReviewUserMessage({ ...base, requirements: null }) && !buildReviewUserMessage(base).includes('PRODUCT REQUIREMENTS'), 'buildReviewUserMessage: no requirements (flag off) → message unchanged');
  const pmr = buildPlanReviewUserMessage({ full: 'acme/docs', prNumber: 9, baseRef: 'main', headSha: 'h', planText: 'PLAN', ecoText: 'ECO', components: null, requirements: { items: [], source: 'docs/requirements@main' }, diffText: 'DIFF' });
  ok(pmr.includes('PRODUCT REQUIREMENTS') && pmr.includes('(none for this repo)') && pmr.indexOf('PRODUCT REQUIREMENTS') < pmr.indexOf('THE PLAN'), 'buildPlanReviewUserMessage: requirements section, empty → «(none for this repo)»');

  // loadRequirements over a stubbed GitHub: product dir + all/, 404 dir = none, flag off = null.
  const realFetch = globalThis.fetch;
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
  const tree = {
    'requirements/alpha': [{ type: 'file', name: 'REQ-30.md', path: 'requirements/alpha/REQ-30.md' }],
    'requirements/all': [
      { type: 'file', name: 'REQ-2.md', path: 'requirements/all/REQ-2.md' },
      { type: 'file', name: 'REQ-7.md', path: 'requirements/all/REQ-7.md' },
      { type: 'dir', name: 'old', path: 'requirements/all/old' },
    ],
  };
  const bodies = { 'requirements/alpha/REQ-30.md': reqText('REQ-30'), 'requirements/all/REQ-2.md': reqText('REQ-2'), 'requirements/all/REQ-7.md': reqText('REQ-7', 'superseded') };
  const seen = [];
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url));
    seen.push({ path: u.pathname, auth: init?.headers?.Authorization });
    if (u.pathname === '/repos/acme/docs') return reply(200, { default_branch: 'main' });
    const p = decodeURI(u.pathname.replace('/repos/acme/docs/contents/', ''));
    if (tree[p]) return reply(200, tree[p]);
    if (bodies[p]) return reply(200, { content: Buffer.from(bodies[p]).toString('base64') });
    return reply(404, { message: 'Not Found' });
  };
  const tokenFor = async (repo) => `tok:${repo}`;
  const qcfg = { review: { requirements: { enabled: true, repo: 'acme/docs', path: 'requirements', maxBytes: 24000 } } };
  const got = await loadRequirements({ cfg: qcfg, rc: { product: 'alpha' }, deps: { tokenFor } });
  ok(got.items.map((x) => x.id).join(',') === 'REQ-30,REQ-2' && got.source === 'docs/requirements@main' && got.maxBytes === 24000, 'loadRequirements: product + all/, active only, source = repo/path@default branch');
  ok(seen.every((x) => x.auth === 'Bearer tok:acme/docs'), 'loadRequirements: reads with the requirements repo token');
  const noProd = await loadRequirements({ cfg: qcfg, rc: { product: 'beta' }, deps: { tokenFor } });
  ok(noProd.items.map((x) => x.id).join(',') === 'REQ-2', 'loadRequirements: product dir missing (404) → all/ only');
  seen.length = 0;
  ok(await loadRequirements({ cfg: { review: { requirements: { ...qcfg.review.requirements, enabled: false } } }, rc: {}, deps: { tokenFor } }) === null && !seen.length, 'loadRequirements: flag off → null, no GitHub calls');
  // rc.requirementsRepo (<prefix>REQUIREMENTS_REPO) beats review.requirements.repo: the product's own docs repo.
  seen.length = 0;
  const other = await loadRequirements({ cfg: { review: { requirements: { ...qcfg.review.requirements, repo: 'acme/elsewhere' } } }, rc: { product: 'alpha', requirementsRepo: 'acme/docs' }, deps: { tokenFor } });
  ok(other.items.map((x) => x.id).join(',') === 'REQ-30,REQ-2' && seen.every((x) => x.path.startsWith('/repos/acme/docs') && x.auth === 'Bearer tok:acme/docs'), 'loadRequirements: rc.requirementsRepo overrides review.requirements.repo (reads and token)');
  seen.length = 0;
  ok(await loadRequirements({ cfg: { review: { requirements: { ...qcfg.review.requirements, enabled: false } } }, rc: { requirementsRepo: 'acme/docs' }, deps: { tokenFor } }) === null && !seen.length, 'loadRequirements: rc.requirementsRepo does not switch the flag on');
  globalThis.fetch = async () => reply(500, { message: 'boom' });
  ok(await loadRequirements({ cfg: qcfg, rc: {}, deps: { tokenFor } }).then(() => false, () => true), 'loadRequirements: GitHub 5xx → throws (the review turns it into review.requirements=error)');
  globalThis.fetch = realFetch;
}

// --- Surfaces: the PR's surfaces select the requirements ---
{
  const { parseSurfaceMap } = await import('./norm.mjs');
  const map = parseSurfaceMap([
    'docs:', '  repo: acme/docs', 'paths:', '  code: [src]', '  tests: [tests, e2e]',
    'surfaces:', '  chat: [src/chat/, src/agui/]', '  admin:', '    - src/admin/', '    - src/shared/admin-*.ts', '  widget: src/widget/',
  ].join('\n'));
  ok(JSON.stringify(map.surfaces) === JSON.stringify({ chat: ['src/chat/', 'src/agui/'], admin: ['src/admin/', 'src/shared/admin-*.ts'], widget: ['src/widget/'] }) && map.tests.join(',') === 'tests,e2e',
    'parseSurfaceMap: inline lists, "- path" lines, a scalar; paths.tests');
  ok(Object.keys(parseSurfaceMap('docs:\n  repo: a/b\n').surfaces).length === 0, 'parseSurfaceMap: no surfaces block → empty');
  const f = (...names) => names.map((filename) => ({ filename }));
  const one = prSurfaces({ files: f('src/chat/x.ts', 'tests/chat.test.ts', 'package-lock.json'), map });
  ok(one.filter && one.surfaces.join(',') === 'chat' && !one.unmapped.length, 'prSurfaces: mapped file → its surface; tests and lockfiles are neutral');
  const two = prSurfaces({ files: f('src/agui/a.ts', 'src/shared/admin-x.ts'), map });
  ok(two.filter && two.surfaces.join(',') === 'admin,chat', 'prSurfaces: globs and several surfaces');
  const open = prSurfaces({ files: f('src/chat/x.ts', 'src/billing/y.ts'), map });
  ok(!open.filter && open.unmapped.join(',') === 'src/billing/y.ts', 'prSurfaces: an unmapped file → no selection (every requirement)');
  ok(!prSurfaces({ files: f('src/x.ts'), map: null }).filter, 'prSurfaces: no map → no selection');
  ok(prSurfaces({ files: f('src/chat/x.ts'), map, declared: ['widget'] }).surfaces.join(',') === 'chat,widget', 'prSurfaces: declared surfaces only add');
  ok(declaredSurfaces('Fix.\nSurfaces: chat, Widget  admin\nsurfaces: bad!x').join(',') === 'chat,widget,admin', 'declaredSurfaces: the body line(s), lower-cased, junk dropped');
  ok(surfacesAttr(open) === 'all (unmapped 1)' && surfacesAttr(one) === 'chat' && surfacesAttr({ error: 'x' }) === 'error', 'surfacesAttr');
  const req = (id, surfaces) => ({ id, status: 'active', path: `requirements/p/${id}.md`, meta: surfaces === undefined ? {} : { surfaces } });
  const reqs = [req('REQ-1', ['chat']), req('REQ-2', ['admin']), req('REQ-3'), req('REQ-4', 'widget')];
  ok(selectActiveRequirements(reqs, { product: 'p', surfaces: ['chat'] }).map((r) => r.id).join(',') === 'REQ-1,REQ-3', 'selectActiveRequirements: by surface + those naming none');
  ok(selectActiveRequirements(reqs, { product: 'p' }).length === 4, 'selectActiveRequirements: no surfaces → every active one');
  ok(requirementSurfaces(req('REQ-4', 'widget')).join(',') === 'widget', 'requirementSurfaces: a scalar is one surface');
  const sec = renderRequirementsSection({ items: [req('REQ-1', ['chat'])].map((r) => ({ ...r, title: 't', body: 'b' })), source: 's', surfaces: ['chat'] });
  ok(sec.includes('selected for surfaces chat'), 'renderRequirementsSection: the header names the selection');
}

// --- Coverage: fail closed when the bot did not see the whole PR ---
{
  const f = (filename, patch, additions = 1, deletions = 0) => ({ filename, status: 'modified', additions, deletions, patch });
  const files = [f('src/a.ts', 'x'.repeat(50)), f('src/b.ts', 'y'.repeat(5000)), f('src/huge.ts', undefined, 900, 10), f('package-lock.json', undefined, 4000, 3000), f('img/logo.png', undefined, 0, 0), f('src/moved.ts', undefined, 0, 0)];
  const g = coverageGaps(files, { maxChars: 200 });
  ok(g.unseen.join(',') === 'src/b.ts,src/huge.ts', 'coverageGaps: cut patch + no patch with changes are unseen; lockfile, binary and a pure rename are not');
  ok(coverageGaps(files, { maxChars: Infinity }).unseen.join(',') === 'src/huge.ts', 'coverageGaps: no cut → only the patch-less changed file');
  ok(coverageGaps(files, { maxChars: Infinity, ignore: ['src/huge.ts'] }).unseen.length === 0, 'coverageGaps: review.coverage.ignore excludes a path');
  const blocked = coverageFindings(g);
  ok(blocked.block.length === 1 && blocked.block[0].includes('src/huge.ts') && !blocked.notes.length, 'coverageFindings: unseen files → one blocking line (fail closed by default)');
  ok(!coverageFindings(g, { failClosed: false }).block.length, 'coverageFindings: failClosed=false → no block');
  ok(!coverageFindings({ unseen: [] }).block.length, 'coverageFindings: full coverage → nothing');
  const n = coverageFindings({ unseen: [] }, { requirementsOmitted: 3 });
  ok(!n.block.length && n.notes.length === 1, 'coverageFindings: omitted requirements → a note, not a block');
  const approve = { verdict: 'approve', summary: 'ok\n\nVerdict: approve', comments: [] };
  const out = applyDeterministic(approve, mergeFindings({ block: [], notes: [] }, blocked));
  ok(out.verdict === 'request_changes' && out.deterministic, 'coverage block turns an approve into request_changes');
  const reqs = { items: Array.from({ length: 5 }, (_, i) => ({ id: `REQ-${i}`, title: 't', body: 'b'.repeat(100) })), source: 's', maxBytes: 300 };
  ok(requirementsOmitted(reqs) === 3 && requirementsOmitted(null) === 0 && requirementsOmitted({ error: 'x' }) === 0, 'requirementsOmitted: counts the cut of renderRequirementsSection');
}

// --- Prompt budget: reuse-index hard cap, fit, coverage note (infra#205: 1.2 MB single-line JSON hit → 413) ---
{
  const dir = mkdtempSync(join(tmpdir(), 'grep-'));
  spawnSyncT('git', ['init', '-q', dir]);
  writeFileSyncT(join(dir, 'big.json'), `{"x":"${'a'.repeat(200000)} fooHelper ${'b'.repeat(200000)}"}`);
  writeFileSyncT(join(dir, 'small.js'), 'export const fooHelper = 1;\n');
  spawnSyncT('git', ['-C', dir, 'add', '.']);
  const idx = grepRepo(dir, ['fooHelper'], { maxTotalBytes: 2000, maxLineChars: 300 });
  ok(idx.includes('small.js:1:') && idx.includes('big.json:1:') && idx.length < 1000, `grepRepo: a huge single-line hit is cut at maxLineChars (got ${idx.length} chars)`);
  const many = grepRepo(dir, ['fooHelper', 'x'], { maxTotalBytes: 200, maxLineChars: 300 });
  ok(many.length <= 200 + 40, `grepRepo: the total is a hard cap, not checked only before a block (got ${many.length})`);

  const build = ({ checkoutFiles, reuseIndex }) => `diff\n${checkoutFiles}\n${reuseIndex}`;
  const fits = fitReviewPrompt({ system: 's', maxBytes: 10000, build, checkoutFiles: 'f'.repeat(100), reuseIndex: 'r'.repeat(100) });
  ok(fits.dropped.length === 0 && fits.user.includes('fff') && fits.user.includes('rrr'), 'fitReviewPrompt: within budget → nothing dropped');
  const noReuse = fitReviewPrompt({ system: 's', maxBytes: 300, build, checkoutFiles: 'f'.repeat(100), reuseIndex: 'r'.repeat(5000) });
  ok(noReuse.dropped.join() === 'reuse' && noReuse.user.includes('fff') && !noReuse.user.includes('rrr'), 'fitReviewPrompt: drops the reuse index first');
  const noFiles = fitReviewPrompt({ system: 's', maxBytes: 300, build, checkoutFiles: 'ф'.repeat(200), reuseIndex: '' });
  ok(noFiles.dropped.join() === 'reuse,files' && !noFiles.user.includes('ф'), 'fitReviewPrompt: then whole files (bytes, Cyrillic = 2 bytes/char)');
  const over = fitReviewPrompt({ system: 's'.repeat(1000), maxBytes: 300, build, checkoutFiles: 'f', reuseIndex: 'r' });
  ok(promptBytes('s'.repeat(1000), over.user) > 300, 'fitReviewPrompt: still over → caller sees it by promptBytes (promptTooLarge path)');

  const files = [{ filename: 'a', status: 'modified', additions: 1, deletions: 0, patch: 'x'.repeat(50) }, { filename: 'b', status: 'added', additions: 1, deletions: 0, patch: 'y'.repeat(500) }, { filename: 'c', status: 'added', additions: 1, deletions: 0, patch: 'z' }];
  const cut = 120;
  const omitted = diffOmittedFiles(files, cut);
  ok(omitted.join() === 'b,c' && buildDiffText(files, cut).includes('xxxxx') && !buildDiffText(files, cut).includes('### c'), `diffOmittedFiles: files not fully in the truncated diff (got ${omitted})`);
  ok(diffOmittedFiles(files, 1e6).length === 0 && diffOmittedFiles(files, undefined).length === 0, 'diffOmittedFiles: nothing cut → []');
  ok(coverageNote({}) === '' && coverageNote({ omitted: ['b'] }).includes('`b`') && coverageNote({ dropped: ['reuse'] }).includes('reuse'), 'coverageNote: empty when complete, names omitted files / dropped context');
  const tl = promptTooLargeBody({ bytes: 900 * 1024, maxBytes: 600 * 1024, headSha: 'h1' });
  ok(tl.startsWith(PROMPT_TOO_LARGE_MARKER) && tl.includes('900 KB') && tl.includes('/docs-review'), 'promptTooLargeBody: marker + sizes + retry command');
}

// --- Deterministic checks: plan merge gate (G) and AC coverage, as the review applies them ---
{
  const reqText = (id, status = 'active') => `---\nid: ${id}\ntitle: T\nstatus: ${status}\ndomain: D\n---\n\n**MUST:** x\n`;
  // loadRequirements with allProducts and no product: every product dir of the mirror, `all` keeps every status.
  const realFetch = globalThis.fetch;
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
  const tree = {
    requirements: [{ type: 'dir', name: 'alpha' }, { type: 'dir', name: 'all' }, { type: 'file', name: 'README.md' }],
    'requirements/alpha': [{ type: 'file', name: 'REQ-30.md', path: 'requirements/alpha/REQ-30.md' }],
    'requirements/all': [{ type: 'file', name: 'REQ-7.md', path: 'requirements/all/REQ-7.md' }],
  };
  const bodies = { 'requirements/alpha/REQ-30.md': reqText('REQ-30'), 'requirements/all/REQ-7.md': reqText('REQ-7', 'proposed') };
  globalThis.fetch = async (url) => {
    const p = decodeURI(new URL(String(url)).pathname.replace('/repos/acme/docs/contents/', ''));
    if (tree[p]) return reply(200, tree[p]);
    if (bodies[p]) return reply(200, { content: Buffer.from(bodies[p]).toString('base64') });
    return reply(404, { message: 'Not Found' });
  };
  const gcfg = { review: { requirements: { enabled: true, repo: 'acme/docs', ref: 'main', path: 'requirements', allProducts: true } } };
  const mirror = await loadRequirements({ cfg: gcfg, rc: { product: null }, deps: { tokenFor: async () => 't' } });
  globalThis.fetch = realFetch;
  ok(mirror.all.map((r) => `${r.id}:${r.status}`).sort().join(',') === 'REQ-30:active,REQ-7:proposed' && mirror.items.length === 1,
    'loadRequirements allProducts: every product dir, `all` keeps every status, `items` only active');

  const plan = (reqs, extra = '') => `# Plan: x\n- **Slug:** x\n- **Requirements:** ${reqs}\n${extra}\n## 1. Goal & scope\n`;
  const g1 = planGate({ path: 'plans/x.md', text: plan('REQ-30, REQ-7, REQ-99'), reqs: mirror.all });
  ok(g1.blocked && g1.missing.map((m) => `${m.id}:${m.status}`).join(',') === 'REQ-7:proposed,REQ-99:null', 'planGate: proposed and missing REQs block; active passes');
  const f1 = planGateFindings([g1], 'docs/requirements@main');
  ok(f1.block.length === 1 && f1.block[0].includes('REQ-7 (proposed)') && f1.block[0].includes('REQ-99 (not in the mirror)') && f1.block[0].includes('docs/requirements@main') && !f1.notes.length,
    'planGateFindings: one fixed blocking line naming each REQ and the mirror source');
  const g2 = planGate({ path: 'plans/fix-y.md', text: plan('REQ-99', '- **Kind:** hotfix-followup'), reqs: mirror.all });
  const f2 = planGateFindings([g2], 's');
  ok(!g2.blocked && !f2.block.length && f2.notes[0].includes('Kind: hotfix-followup'), 'planGateFindings: hotfix-followup → a note, not a block');
  const g3 = planGate({ path: 'plans/fix-z.md', text: plan('REQ-99', '- **Behaviour:** undefined — question to owner https://tracker.example.com/q/1'), reqs: mirror.all });
  ok(!g3.blocked && planGateFindings([g3], 's').notes[0].includes('https://tracker.example.com/q/1'), 'planGateFindings: undefined behaviour with a link → a note');
  const g4 = planGate({ path: 'plans/w.md', text: plan('REQ-99', '- **Behaviour:** undefined'), reqs: mirror.all });
  ok(g4.blocked, 'planGate: a Behaviour line without the owner question link is no exception');
  const g5 = planGate({ path: 'plans/v.md', text: plan('—'), reqs: mirror.all });
  ok(!g5.blocked && !planGateFindings([g5], 's').block.length, 'planGate: no requirements in the header → passes, no lines');
  const sec = planGateSection([g1, g2, g5], 'docs/requirements@main');
  ok(sec.includes('PLAN MERGE GATE') && sec.includes('plans/x.md') && sec.includes('BLOCKED') && sec.includes('EXCEPTION (Kind: hotfix-followup)') && sec.includes('PASS'),
    'planGateSection: per plan PASS / BLOCKED / EXCEPTION for the prompt');
  ok(planGateSection(null, 's') === '', 'planGateSection: gate off → no section');

  // applyDeterministic: a block overrides approve and comment, keeps the verdict line last; notes do not change the verdict.
  const approved = { verdict: 'approve', summary: `Fine.\n\n${VERDICT_LINE.approve}`, comments: [] };
  const a1 = applyDeterministic(approved, f1);
  ok(a1.verdict === 'request_changes' && a1.summary.startsWith('Plan merge gate') && a1.summary.endsWith(VERDICT_LINE.request_changes) && !a1.summary.includes(VERDICT_LINE.approve),
    'applyDeterministic: block → request_changes, the fixed line first, verdict line rewritten');
  const asked = { verdict: 'comment', ambiguous: true, needs_human_reason: 'A or B', summary: `Q.\n${VERDICT_LINE.comment}` };
  const a2 = applyDeterministic(asked, f1);
  ok(a2.verdict === 'request_changes' && a2.ambiguous === false && a2.needs_human_reason === 'A or B', 'applyDeterministic: block wins over comment, the human question is kept');
  const a3 = applyDeterministic(approved, f2);
  ok(a3.verdict === 'approve' && a3.summary.startsWith('Plan merge gate') && a3.summary.endsWith(VERDICT_LINE.approve), 'applyDeterministic: notes only → verdict unchanged, verdict line stays last');
  ok(applyDeterministic(approved, { block: [], notes: [] }) === approved, 'applyDeterministic: nothing → the same object');

  // AC coverage findings and the prompt section.
  const rows = [
    { ac: 'AC-1', basis: 'REQ-30', gwt: 'G/W/T', verifiedBy: [{ kind: 'test', repo: 'svc', test: 't1', raw: 'svc: t1' }] },
    { ac: 'AC-2', basis: '§3', gwt: 'G/W/T', verifiedBy: [{ kind: 'test', repo: 'other', test: 't2', raw: 'other: t2' }] },
  ];
  const acMiss = { slug: 'x', rows, missing: [{ ac: 'AC-1', verifier: 'svc: t1', why: 'no test tag' }], unknown: [{ ref: 'x#AC-9', paths: ['tests/a.py'] }] };
  const fa = acFindings(acMiss);
  ok(fa.block.length === 2 && fa.block[0].includes('AC-1 (svc: t1: no test tag)') && fa.block[0].includes('ac: x#AC-n') && fa.block[1].includes('x#AC-9 (tests/a.py)'),
    'acFindings: missing tag and unknown AC → two blocking lines');
  ok(!acFindings({ slug: 'x', skipped: 'no table' }).block.length && !acFindings(null).block.length && !acFindings({ error: 'boom' }).block.length,
    'acFindings: skipped / no plan / error → nothing blocks');
  const as = acSection(acMiss, 'svc');
  ok(as.includes('ACCEPTANCE CRITERIA (plan x') && as.includes('AC-1 [REQ-30]') && !as.includes('AC-2') && as.includes('MISSING AC-1') && as.includes('UNKNOWN x#AC-9'),
    'acSection: only the rows that name this repo, plus the check result');
  ok(acSection({ slug: 'x', rows, missing: [], unknown: [] }, 'svc').includes('all rows for this repo are tagged'), 'acSection: clean → «all rows … tagged»');
  ok(acSection(null, 'svc') === '' && acSection({ slug: 'x', skipped: 'no table' }, 'svc').includes('not checked: no table'), 'acSection: no plan → none; skipped → the reason');

  const um = buildReviewUserMessage({ full: 'acme/svc', prNumber: 1, baseRef: 'main', headSha: 'h', reviewMd: '', acCheck: as, diffText: 'DIFF' });
  ok(um.includes('ACCEPTANCE CRITERIA') && um.indexOf('ACCEPTANCE CRITERIA') < um.indexOf('CODE DIFF'), 'buildReviewUserMessage: the AC section before the diff');
  const pm = buildPlanReviewUserMessage({ full: 'acme/docs', prNumber: 9, baseRef: 'main', headSha: 'h', planText: 'PLAN', planGate: sec, diffText: 'DIFF' });
  ok(pm.includes('PLAN MERGE GATE') && pm.indexOf('PLAN MERGE GATE') < pm.indexOf('THE PLAN'), 'buildPlanReviewUserMessage: the gate section before the plan');
}

console.log(`\n${failures ? `FAIL (${failures} failed)` : 'PASS — review logic'}`);
process.exit(failures ? 1 : 0);
