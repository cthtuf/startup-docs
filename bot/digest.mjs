// docs-bot — digest of merged PRs (GitHub Actions, digest.yml). A daily (--period=day) and a weekly
// (--period=week) report in slices: ecosystem / tasks / marketing, plus testing for the daily one. Collection is stateless: GitHub is the source
// of truth, the bot keeps only a timestamp and the report archive in the doc-bot/state branch. Sending to Telegram is done by
// a separate job on a GitHub-hosted runner (digest-notify.mjs).
//
// env: GH_TOKEN, LLM_BASE_URL, LLM_API_KEY, LLM_MODEL (or DIGEST_LLM_MODEL),
//      DIGEST_SINCE / DIGEST_UNTIL (ISO, a manual window), DIGEST_SEND=false — a preview without writing.

import { readFileSync, appendFileSync } from 'node:fs';
import { CONFIG } from './config.mjs';
import { t, fillPrompt } from './i18n.mjs';
import { makeLlm } from './core.mjs';
import { createForge } from './forge/index.mjs';
import { enrichPull, mapPool, fetchPlanTitles } from './digest-collect.mjs';
import {
  SLICES, slicesFor, sliceLimits, computeWindow, mskDate, mskHourMinute, mskDatesBetween, isoWeekKey, classifyPull, collapseItems,
  buildDigestInput, allowedRefs, parseDigestJson, renderReportMarkdown, renderSliceMarkdown, normalizeState,
  advanceState, reportDay, windowDay, statsLine, sliceBlocks, telegramPreviewText,
} from './digest-core.mjs';

const cfg = CONFIG; // config.json + config.local.json (config.mjs)
const dc = cfg.digest;
const period = (process.argv.find((a) => a.startsWith('--period=')) || '--period=day').split('=')[1];
const preview = process.env.DIGEST_SEND === 'false';
const since = process.env.DIGEST_SINCE || null;
const until = process.env.DIGEST_UNTIL || null;
// The digest is GitHub only: the Forgejo provider's listMergedPulls throws «not supported».
const forge = createForge();
const token = await forge.tokenFor(cfg.stateRepo);
// A digest is not analytics, it needs no reasoning. Some providers (e.g. DeepSeek via LiteLLM) reason at "high"
// unless explicitly told not to and do not fit into a 60 s gateway timeout (a run failed with 408
// "Timeout passed=60.0"). llmParams turns thinking off in both envelopes (the top-level field and
// extra_body). stream:true — as in the review: tokens flow at once, the overall limit is llmTimeoutMs.
const llm = makeLlm({
  base: process.env.LLM_BASE_URL,
  key: process.env.LLM_API_KEY,
  model: process.env.DIGEST_LLM_MODEL || process.env.LLM_MODEL,
  extraBody: dc.llmParams,
  stream: true,
  timeoutMs: dc.llmTimeoutMs,
});
// The answer language in the slice prompts ({{OUTPUT_LANGUAGE}}) is the bot language, PLATFORM_LOCALE.
const prompts = Object.fromEntries(
  SLICES.map((s) => [s, fillPrompt(readFileSync(new URL(`./digest-${s}-prompt.md`, import.meta.url), 'utf8'))]),
);

if (!['day', 'week'].includes(period)) throw new Error(`digest: unknown period ${period}`);

async function readJson(path) {
  const raw = await forge.fileContent(token, cfg.stateRepo, path, cfg.stateBranch);
  return raw ? JSON.parse(raw) : null;
}

// The basis of the "Ecosystem" slice: files from the docs checkout (the workflow runs from it).
function ecosystemContext() {
  const parts = [];
  for (const p of dc.ecosystemContext || []) {
    try {
      parts.push(`### ${p}\n${readFileSync(new URL(`../${p}`, import.meta.url), 'utf8').slice(0, dc.ecosystemContextBytes)}`);
    } catch {
      /* no such file — the slice does without it */
    }
  }
  return parts.length ? `## Current state of the ecosystem documentation\n${parts.join('\n\n')}` : '';
}

// PRs of the window → report items + card bodies. ids — all PRs found: the next run cuts the overlap by them.
async function collect(win, skipIds = []) {
  const skip = new Set(skipIds);
  const hits = (await forge.listMergedPulls(token, cfg.org, win)).filter((h) => !skip.has(h.id));
  const pulls = await mapPool(hits, 8, (h) => enrichPull(token, h, dc.planRepo));
  // The working branch (<prefix>BRANCH) — only for repos from the window: there is no repo list any more, we read their variables.
  const repoNames = [...new Set(pulls.map((p) => p.repo))];
  const metas = await mapPool(repoNames, 8, async (r) => [r, (await forge.loadRepoMeta(token, cfg, r)).meta]);
  const workBranches = Object.fromEntries(metas.filter(([, m]) => m.branch).map(([r, m]) => [r, m.branch]));
  const opts = { cardBranch: cfg.prBranch, workBranches };
  const prs = pulls.filter((p) => classifyPull(p, opts) === 'item');
  const cards = pulls.filter((p) => classifyPull(p, opts) === 'card');
  const items = collapseItems(prs, { products: dc.products, minRepos: dc.minRolloutRepos });
  const nums = [...new Set(items.flatMap((it) => it.plans))].slice(0, dc.maxPlanTitles);
  const planTitles = await fetchPlanTitles(token, dc.planRepo, nums);
  console.log(JSON.stringify({ at: 'collect', from: win.from, to: win.to, found: hits.length, prs: prs.length, cards: cards.length, items: items.length }));
  return { ids: hits.map((h) => h.id), prs, cards, items, planTitles };
}

// One slice: its own prompt, the same input. Broken JSON — one retry, then the run fails
// (the mark does not move, the next run collects the window again).
async function runSlice(slice, userMsg, allowed) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const parsed = parseDigestJson(await llm(prompts[slice], userMsg), allowed);
    if (parsed) return parsed;
    console.warn(`digest: slice ${slice} returned unparseable JSON, attempt ${attempt}`);
  }
  throw new Error(`digest: slice ${slice} did not return valid JSON`);
}

async function runSlices(input, allowed) {
  const eco = ecosystemContext();
  const slices = slicesFor(period);
  const results = await Promise.all(
    slices.map((s) => runSlice(s, s === 'ecosystem' && eco ? `${input}\n\n${eco}` : input, allowed)),
  );
  return Object.fromEntries(slices.map((s, i) => [s, results[i]]));
}

const slimItem = (it) => ({
  kind: it.kind, title: it.title, product: it.product, repos: it.repos, plans: it.plans,
  prs: it.prs.map((p) => ({ repo: p.repo, number: p.number, url: p.url, title: p.title })),
});

async function reportPath(dir, key, to) {
  const base = `${dc.archiveDir}/${dir}/${key}`;
  const taken = await forge.fileContent(token, cfg.stateRepo, `${base}.json`, cfg.stateBranch);
  return taken ? `${base}-${mskHourMinute(to)}` : base;
}

async function dailyRun(state, now) {
  const win = computeWindow({ prevTo: state.daily.to, now, overlapMin: dc.overlapMin, since, until });
  const got = await collect(win, since ? [] : state.daily.ids);
  if (!got.items.length) return { win, ids: got.ids, report: null };
  const header = `Mode: day. Window: ${win.from.toISOString()} — ${win.to.toISOString()}. PRs: ${got.prs.length}.`;
  const input = buildDigestInput({ ...got, header, maxChars: dc.maxInputChars, planRepo: dc.planRepo });
  const slices = await runSlices(input, allowedRefs(got.items, got.cards));
  const key = mskDate(windowDay(win));
  const report = {
    period: 'day', key, window: { from: win.from.toISOString(), to: win.to.toISOString() },
    stats: { prs: got.prs.length, items: got.items.length }, items: got.items.map(slimItem), slices,
  };
  return { win, ids: got.ids, report };
}

// Daily reports for the window dates, including repeated ones for the same day (suffix -HHMM for a manual rerun).
async function dailyPaths(dates) {
  const dir = `${dc.archiveDir}/daily`;
  const list = (await forge.getContents(token, cfg.stateRepo, dir, cfg.stateBranch)) || [];
  return list
    .map((f) => f.name)
    .filter((n) => n.endsWith('.json') && dates.some((d) => n.startsWith(d)))
    .map((n) => `${dir}/${n}`);
}

// Weekly: the daily reports of the window (already condensed) + PRs after the last daily one, collected anew.
async function weeklyRun(state, now) {
  const win = computeWindow({ prevTo: state.weekly.to, now, overlapMin: 0, since, until, defaultDays: 7 });
  const dailies = [];
  for (const path of await dailyPaths(mskDatesBetween(win.from, win.to))) {
    const r = await readJson(path);
    if (r && new Date(r.window.to) > win.from) dailies.push(r);
  }
  dailies.sort((a, b) => new Date(a.window.to) - new Date(b.window.to));
  const lastTo = dailies.length ? new Date(dailies.at(-1).window.to) : win.from;
  const freshFrom = new Date(Math.max(lastTo.getTime() - dc.overlapMin * 60000, win.from.getTime()));
  const fresh = await collect({ from: freshFrom, to: win.to }, state.daily.ids);
  const items = [...dailies.flatMap((r) => r.items), ...fresh.items];
  if (!items.length) return { win, report: null };
  const dailyText = dailies.map((r) => `## Daily report ${r.key}\n${slicesFor('week').map((s) => `### ${s}\n${renderSliceMarkdown(r.slices[s])}`).join('\n')}`);
  const header = `Mode: week. Window: ${win.from.toISOString()} — ${win.to.toISOString()}.\n\n${dailyText.join('\n\n')}\n\n## PRs after the last daily report`;
  const input = buildDigestInput({ items: fresh.items, cards: fresh.cards, planTitles: fresh.planTitles, header, maxChars: dc.maxInputChars, planRepo: dc.planRepo });
  const allowed = new Set([...allowedRefs(fresh.items, fresh.cards), ...items.flatMap((it) => it.prs.map((p) => p.url))]);
  const slices = await runSlices(input, allowed);
  const prsTotal = dailies.reduce((n, r) => n + r.stats.prs, 0) + fresh.prs.length;
  const report = {
    period: 'week', key: isoWeekKey(reportDay(win.to)), window: { from: win.from.toISOString(), to: win.to.toISOString() },
    stats: { prs: prsTotal, items: items.length }, items: items.map(slimItem), slices,
  };
  return { win, report };
}

function writeSummary(text) {
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

const statePath = `${dc.archiveDir}/state.json`;
const state = normalizeState(await readJson(statePath));
const now = new Date();
const res = period === 'week' ? await weeklyRun(state, now) : await dailyRun(state, now);

// The preview shows both what goes to the group (with the same limits as notify) and the full archive version.
function telegramPreview(report) {
  const tg = dc.telegram;
  const parts = slicesFor(report.period).map((s) => {
    const blocks = sliceBlocks(report, s, { archiveUrl: t('digest.previewArchive'), ...sliceLimits(tg, report.period, s) });
    return `\`\`\`\n${telegramPreviewText(blocks, tg.messageLimit)}\n\`\`\``;
  });
  return `# ${t('digest.previewTelegram')}\n\n${parts.join('\n\n')}\n\n---\n\n# ${t('digest.previewFull')}\n\n${renderReportMarkdown(report)}`;
}

if (preview) {
  writeSummary(res.report ? telegramPreview(res.report) : t('digest.noChangesWindow', { from: res.win.from.toISOString(), to: res.win.to.toISOString() }));
  process.exit(0);
}

await forge.ensureBranch(token, cfg.stateRepo, cfg.stateBranch, 'main');
if (res.report) {
  const base = await reportPath(period === 'week' ? 'weekly' : 'daily', res.report.key, res.win.to);
  res.report.path = `${base}.json`;
  const msg = `digest: ${period} ${res.report.key} [skip ci]`;
  await forge.putFile(token, cfg.stateRepo, cfg.stateBranch, res.report.path, `${JSON.stringify(res.report, null, 2)}\n`, msg);
  await forge.putFile(token, cfg.stateRepo, cfg.stateBranch, `${base}.md`, renderReportMarkdown(res.report), msg);
}
const next = advanceState(state, { period, to: res.win.to.toISOString(), ids: res.ids, report: res.report });
await forge.putFile(token, cfg.stateRepo, cfg.stateBranch, statePath, `${JSON.stringify(next, null, 2)}\n`, `digest: state ${period} [skip ci]`);
writeSummary(res.report ? t('digest.queued', { path: res.report.path, stats: statsLine(res.report.stats) }) : t('digest.noReport'));
