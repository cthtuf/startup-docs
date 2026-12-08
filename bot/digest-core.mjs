// Digest of merged PRs — the pure core (no network, token or LLM; tests — digest.test.mjs).
// Decides everything deterministic: the collection window, PR selection, collapsing rollouts and fork syncs, plan links,
// the product by repo name, the compact LLM input, parsing the model JSON, rendering to Markdown and Telegram HTML,
// splitting into messages and the state transition.

import { t, pluralRu, PLATFORM_LOCALE } from './i18n.mjs';

export { pluralRu };

export const SLICES = ['ecosystem', 'tasks', 'marketing', 'qa'];
// Slice titles are in the bot language (PLATFORM_LOCALE, i18n.mjs), like all the render texts below.
export const SLICE_TITLES = Object.fromEntries(SLICES.map((s) => [s, t(`digest.slice.${s}`)]));
// "Testing" is the to-do list of checks for the day; the weekly summary does not have it.
const DAILY_ONLY = new Set(['qa']);

export function slicesFor(period) {
  return SLICES.filter((s) => period !== 'week' || !DAILY_ONLY.has(s));
}
const TZ = process.env.DIGEST_TZ || 'UTC'; // IANA zone for digest dates; a fork sets DIGEST_TZ (e.g. Europe/Berlin)
const DAY_MS = 86400000;

// --- Time --------------------------------------------------------------------------------------------

function mskParts(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(date);
  return Object.fromEntries(parts.map((p) => [p.type, p.value]));
}

// '2026-11-02' in Moscow time — the daily report file key.
export function mskDate(date) {
  const p = mskParts(date);
  return `${p.year}-${p.month}-${p.day}`;
}

// '02.11' — for the message header.
export function mskShort(date) {
  const p = mskParts(date);
  return `${p.day}.${p.month}`;
}

export function mskHourMinute(date) {
  const p = mskParts(date);
  return `${p.hour === '24' ? '00' : p.hour}${p.minute}`;
}

// The day the window covers: by its last millisecond, not by the very end — a window "until midnight 31.10"
// is the report for 31.10, not for 01.11.
export function reportDay(to) {
  return new Date(new Date(to).getTime() - 1);
}

// The day of a daily report is by the middle of the window, i.e. the day most of the window falls on: a run
// at 17:00 is labelled with today, a morning one (05:00) with yesterday, a manual window "00:00–24:00 31.10" with 31.10.
export function windowDay({ from, to }) {
  return new Date((new Date(from).getTime() + new Date(to).getTime()) / 2);
}

export function statsLine(stats) {
  return t('digest.stats', { items: stats.items, prs: stats.prs });
}

// The count in the slice header. For "Testing" it is the number of checks in the slice itself: the checker needs how
// many tasks there are, not how many input items. The code counts, not the model — the model got it wrong in the key point (12 instead of 22).
export function sliceStatsLine(report, key) {
  if (key !== 'qa') return statsLine(report.stats);
  const n = report.slices[key].sections.reduce((sum, s) => sum + s.items.length, 0);
  return t('digest.qaStats', { checks: n, prs: report.stats.prs });
}

// ISO week of a Moscow date: '2026-W45' — the weekly report file key.
export function isoWeekKey(date) {
  const [y, m, d] = mskDate(date).split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  const dow = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - dow);
  const yearStart = Date.UTC(t.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((t - yearStart) / DAY_MS + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

// Moscow dates from `from` to `to` inclusive — daily reports for the weekly one are looked up by them.
export function mskDatesBetween(from, to) {
  const out = new Set();
  for (let t = from.getTime(); t < to.getTime(); t += DAY_MS) out.add(mskDate(new Date(t)));
  out.add(mskDate(to));
  return [...out];
}

// The collection window. A manual since/until beats the state; otherwise from the previous mark minus the overlap
// (GitHub's search index lags by minutes), and without state — the last 24 hours.
export function computeWindow({ prevTo, now, overlapMin = 10, since = null, until = null, defaultDays = 1 }) {
  const to = until ? new Date(until) : now;
  if (since) return { from: new Date(since), to };
  if (!prevTo) return { from: new Date(to.getTime() - defaultDays * DAY_MS), to };
  return { from: new Date(new Date(prevTo).getTime() - overlapMin * 60000), to };
}

// A window above the search ceiling (1000) is split in half; null — cannot split further.
export function splitWindow({ from, to }, minMs = 60000) {
  const span = to.getTime() - from.getTime();
  if (span < 2 * minMs) return null;
  const mid = new Date(from.getTime() + Math.floor(span / 2));
  return [{ from, to: mid }, { from: mid, to }];
}

export function searchQuery(org, { from, to }) {
  const iso = (d) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
  return `org:${org} is:pr is:merged merged:${iso(from)}..${iso(to)}`;
}

// --- Selection and grouping --------------------------------------------------------------------------

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

// The plans repository from config.json → digest.planRepo ("<org>/<name>"): links `<name>#NNN`,
// `<forge>/<org>/<name>/pull/NNN` (GitHub) or `…/pulls/NNN` (Forgejo) and files `<name>/plans/<slug>.md`. Not set — no plans. Pure.
export function planPatterns(planRepo) {
  const [org, name] = String(planRepo ?? '').split('/');
  if (!org || !name) return null;
  return {
    nums: [
      new RegExp(`\\b${escapeRe(name)}#(\\d+)\\b`, 'gi'),
      new RegExp(`\\/${escapeRe(org)}\\/${escapeRe(name)}\\/pulls?\\/(\\d+)`, 'gi'),
    ],
    file: new RegExp(`${escapeRe(name)}\\/plans\\/([\\w.-]+)\\.md`, 'gi'),
  };
}

export const planRepoName = (planRepo) => String(planRepo ?? '').split('/')[1] || 'plans';

// Plan PR numbers (<name>#NNN) and plan file names from the PR title and body.
export function extractPlanRefs(text, planRepo = null) {
  const s = String(text ?? '');
  const pat = planPatterns(planRepo);
  if (!pat) return { nums: [], files: [] };
  const nums = new Set();
  for (const re of pat.nums) for (const m of s.matchAll(re)) nums.add(Number(m[1]));
  const files = new Set([...s.matchAll(pat.file)].map((m) => m[1]));
  return { nums: [...nums].sort((a, b) => a - b), files: [...files].sort() };
}

// Product name from config.json → digest.products — in the bot language form (digest.products.names.<lang>).
// products.names (if passed) overrides the bot dictionary — that is how the instance config and tests set the translation.
const localProduct = (name, products = {}) =>
  products.names?.[PLATFORM_LOCALE]?.[name] ?? t('digest.productNames')[name] ?? name;
const fallbackProduct = (products) => localProduct(products.fallback || t('digest.platform'), products);

export function productOf(repo, products = {}) {
  const name = String(repo).toLowerCase();
  const exact = Object.entries(products.overrides || {}).find(([k]) => k.toLowerCase() === name);
  if (exact) return localProduct(exact[1], products);
  const rule = (products.prefixes || []).find((r) => name.startsWith(r.prefix.toLowerCase()));
  return rule ? localProduct(rule.product, products) : fallbackProduct(products);
}

// Decision per PR: 'item' (into the report), 'card' (a doc-bot/card PR body — into the "Ecosystem" input), 'drop'.
export function classifyPull(pr, { cardBranch = 'doc-bot/card', workBranches = {} } = {}) {
  if (pr.authorType === 'Bot') return pr.headRef === cardBranch ? 'card' : 'drop';
  const allowed = [pr.defaultBranch, workBranches[pr.repo]].filter(Boolean);
  return allowed.includes(pr.baseRef) ? 'item' : 'drop';
}

const isSync = (pr) => /^sync[:(\s]/i.test(pr.title) || /^sync\//i.test(pr.headRef || '');
export const normTitle = (title) => String(title ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

function groupBy(list, keyFn) {
  const m = new Map();
  for (const x of list) {
    const k = keyFn(x);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(x);
  }
  return m;
}

const distinctRepos = (prs) => [...new Set(prs.map((p) => p.repo))];
const unionPlans = (prs) => [...new Set(prs.flatMap((p) => p.plans.nums))].sort((a, b) => a - b);

function groupItem(kind, prs, products) {
  const repos = distinctRepos(prs);
  const prods = [...new Set(repos.map((r) => productOf(r, products)))];
  return {
    kind,
    title: prs[0].title,
    product: prods.length === 1 ? prods[0] : fallbackProduct(products),
    repos,
    plans: unionPlans(prs),
    prs,
  };
}

// Fork syncs (one item per product, plans merged) → rollouts (one head branch or one title
// in minRepos+ repos) → the rest one by one. Order matters: a sync with the same title in 10 forks is a sync,
// not a rollout.
export function collapseItems(prs, { products = {}, minRepos = 3 } = {}) {
  const out = [];
  const syncs = prs.filter(isSync);
  for (const group of groupBy(syncs, (p) => productOf(p.repo, products)).values()) {
    out.push(groupItem('sync', group, products));
  }
  let rest = prs.filter((p) => !isSync(p));
  for (const keyFn of [(p) => `ref:${p.headRef}`, (p) => `title:${normTitle(p.title)}`]) {
    const keep = [];
    for (const group of groupBy(rest, keyFn).values()) {
      if (distinctRepos(group).length >= minRepos) out.push(groupItem('rollout', group, products));
      else keep.push(...group);
    }
    rest = keep;
  }
  for (const p of rest) out.push(groupItem('pr', [p], products));
  return out;
}

// --- LLM input -----------------------------------------------------------------------------------------

// PR body without noise: HTML comments, checklists, generator signature, extra empty lines.
export function cleanBody(body, max = 600) {
  const s = String(body ?? '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^\s*[-*] \[[ xX]\].*$/gm, '')
    .replace(/^.*Generated with \[?Claude Code.*$/gim, '')
    .replace(/^Co-Authored-By:.*$/gim, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

const plansLabel = (nums, name = 'plans') => (nums.length ? ` plan=${nums.map((n) => `${name}#${n}`).join(',')}` : '');

function prLine(i, item, { bodyMax, filesMax, planName }) {
  const p = item.prs[0];
  const lines = [
    `[${i}] ${item.product} | ${p.repo}#${p.number}${plansLabel(item.plans, planName)} | "${p.title}" (+${p.additions}/−${p.deletions}, ${p.changedFiles} files) | ${p.author} | ${p.url}`,
  ];
  if (filesMax > 0 && p.files?.length) lines.push(`  files: ${p.files.slice(0, filesMax).join(', ')}`);
  const body = cleanBody(p.body, bodyMax);
  if (body) lines.push(`  body: ${body.replace(/\n+/g, ' ⏎ ')}`);
  return lines.join('\n');
}

function groupLine(i, item, { bodyMax, planName }) {
  const label = item.kind === 'sync' ? 'FORK SYNC' : 'ROLLOUT';
  const urls = item.prs.map((p) => p.url);
  const lines = [
    `[${i}] ${item.product} | ${label} in ${item.repos.length} repos${plansLabel(item.plans, planName)} | "${item.title}" | repos: ${item.repos.join(', ')}`,
    `  refs: ${urls.join(' ')}`,
  ];
  const titles = [...new Set(item.prs.map((p) => p.title))];
  if (titles.length > 1) lines.push(`  titles: ${titles.map((x) => `"${x}"`).join('; ')}`);
  const body = cleanBody(item.prs[0].body, bodyMax);
  if (body) lines.push(`  body: ${body.replace(/\n+/g, ' ⏎ ')}`);
  return lines.join('\n');
}

export function itemLine(i, item, opts) {
  return item.kind === 'pr' ? prLine(i, item, opts) : groupLine(i, item, opts);
}

// Compact input: plans, items, cards. If it does not fit into maxChars — first drop the files,
// then shrink the bodies, as a last resort cut the tail (the model sees a truncation note).
export function buildDigestInput({ items, cards = [], planTitles = {}, header = '', maxChars = 150000, planRepo = null }) {
  const planName = planRepoName(planRepo);
  const steps = [
    { bodyMax: 600, filesMax: 30, cardMax: 1500 },
    { bodyMax: 600, filesMax: 0, cardMax: 1000 },
    { bodyMax: 200, filesMax: 0, cardMax: 400 },
  ];
  let text = '';
  for (const opts of steps) {
    text = renderInput({ items, cards, planTitles, header, opts: { ...opts, planName }, planRepo });
    if (text.length <= maxChars) return text;
  }
  return `${text.slice(0, maxChars)}\n…[input truncated to ${maxChars} characters]`;
}

function renderInput({ items, cards, planTitles, header, opts, planRepo }) {
  const plans = Object.entries(planTitles).map(([n, t]) => `${opts.planName}#${n} — ${t}`);
  const parts = [header];
  if (plans.length) parts.push(`## Plans (plan PR titles in ${planRepo})\n${plans.join('\n')}`);
  parts.push(`## Items (${items.length})\n${items.map((it, i) => itemLine(i + 1, it, opts)).join('\n')}`);
  if (cards.length) {
    const cardText = cards.map((c) => `- ${c.repo}#${c.number} ${c.url}\n  ${cleanBody(c.body, opts.cardMax).replace(/\n+/g, ' ⏎ ')}`);
    parts.push(`## Component card updates (doc-bot/card PRs)\n${cardText.join('\n')}`);
  }
  return parts.filter(Boolean).join('\n\n');
}

// All links the model may put into the report.
export function allowedRefs(items, cards = []) {
  return new Set([...items.flatMap((it) => it.prs.map((p) => p.url)), ...cards.map((c) => c.url)]);
}

// --- Model answer --------------------------------------------------------------------------------------

// {"empty":bool,"summary":"…","sections":[{"title","items":[{"text","refs":[url]}]}]}. summary is the "key point" in 1–2
// sentences. Links outside the input are thrown away — the model cannot refer to what was not there. null — the answer
// did not parse (the caller throws and fails).
export function parseDigestJson(content, allowed) {
  const cleaned = String(content ?? '')
    .replace(/^\s*<think>[\s\S]*?<\/think>\s*/i, '')
    .replace(/^\s*```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/i, '')
    .trim();
  let p;
  try {
    p = JSON.parse(cleaned);
  } catch {
    return null;
  }
  if (!p || typeof p !== 'object' || !Array.isArray(p.sections)) return null;
  const sections = p.sections.map((s) => normalizeSection(s, allowed)).filter((s) => s.title && s.items.length);
  const summary = String(p.summary ?? '').trim();
  return { empty: Boolean(p.empty) || sections.length === 0, summary, sections };
}

const asArray = (x) => (Array.isArray(x) ? x : []);

function normalizeSection(s, allowed) {
  const items = asArray(s?.items)
    .map((it) => ({
      text: String(it?.text ?? '').trim(),
      refs: asArray(it?.refs).filter((u) => !allowed || allowed.has(u)),
    }))
    .filter((it) => it.text);
  return { title: String(s?.title ?? '').trim(), items };
}

// --- Render --------------------------------------------------------------------------------------------

export function refLabel(url) {
  const m = /\/\/[^/]+\/[^/]+\/([^/]+)\/pulls?\/(\d+)/.exec(url);
  return m ? `${m[1]}#${m[2]}` : url;
}

export function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Model text for Telegram: escaping + `code` → <code> (otherwise backticks show as is in HTML mode).
export function tgText(s) {
  return escapeHtml(s).replace(/`([^`\n]+)`/g, '<code>$1</code>');
}

export function renderSliceMarkdown(slice) {
  if (slice.empty) return `_${t('digest.noChanges')}_`;
  const head = slice.summary ? `**${t('digest.keyPoint')}:** ${slice.summary}\n\n` : '';
  return head + slice.sections
    .map((s) => {
      const items = s.items.map((it) => {
        const refs = it.refs.map((u) => `[${refLabel(u)}](${u})`).join(', ');
        return `- ${it.text}${refs ? ` (${refs})` : ''}`;
      });
      return `### ${s.title}\n\n${items.join('\n')}`;
    })
    .join('\n\n');
}

export function reportTitle(report) {
  if (report.period === 'week') {
    return t('digest.weekTitle', { from: mskShort(new Date(report.window.from)), to: mskShort(reportDay(report.window.to)) });
  }
  return t('digest.dayTitle', { day: mskShort(windowDay(report.window)) });
}

export function renderReportMarkdown(report) {
  const windowLine = t('digest.window', { from: report.window.from, to: report.window.to });
  const lines = [`# ${reportTitle(report)}`, '', `_${statsLine(report.stats)} · ${windowLine}_`];
  for (const key of SLICES.filter((k) => report.slices[k])) {
    lines.push('', `## ${SLICE_TITLES[key]}`, '', renderSliceMarkdown(report.slices[key]));
  }
  if (report.items?.length) {
    lines.push('', `## ${t('digest.inputPrs')}`, '');
    for (const it of report.items) lines.push(`- ${it.product}: ${it.prs.map((p) => `[${p.repo}#${p.number}](${p.url})`).join(', ')} — ${it.title}`);
  }
  return `${lines.join('\n')}\n`;
}

// Item links in Telegram: at most maxRefs, the rest as "+N". Default 0 — the group gets an overview without links,
// the links live in the archive .md (the message footer points to it).
export function htmlRefs(refs, maxRefs = 0) {
  if (!refs.length || maxRefs <= 0) return '';
  const shown = refs.slice(0, maxRefs).map((u) => `<a href="${escapeHtml(u)}">${escapeHtml(refLabel(u))}</a>`);
  const rest = refs.length - shown.length;
  return ` (${shown.join(', ')}${rest > 0 ? ` +${rest}` : ''})`;
}

// Trims a slice to maxItems items in the model's order (most important first); hidden — how many did not fit.
export function capSlice(slice, maxItems = Infinity) {
  let left = maxItems;
  let hidden = 0;
  const sections = [];
  for (const sec of slice.sections) {
    const items = sec.items.slice(0, Math.max(left, 0));
    hidden += sec.items.length - items.length;
    left -= items.length;
    if (items.length) sections.push({ ...sec, items });
  }
  return { slice: { ...slice, sections }, hidden };
}

// Telegram limits of a slice: links — maxRefsBySlice[slice], else the shared maxRefsPerItem; items — maxItems[period][slice].
export function sliceLimits(tg, period, slice) {
  return { maxRefs: tg.maxRefsBySlice?.[slice] ?? tg.maxRefsPerItem, maxItems: tg.maxItems?.[period]?.[slice] };
}

// Telegram HTML of a slice as a set of indivisible blocks (header, key point, items, footer) — chunkBlocks packs them.
// In the group — a one-screen overview: at most maxItems items, section headings only when there is more than
// one section, the full version with links — via the link in the footer.
export function sliceBlocks(report, key, { archiveUrl = null, maxRefs = 0, maxItems = Infinity } = {}) {
  const icon = report.period === 'week' ? '🗓' : '📅';
  const blocks = [`<b>${icon} ${escapeHtml(SLICE_TITLES[key])} · ${escapeHtml(reportTitle(report))}</b> · <i>${sliceStatsLine(report, key)}</i>`];
  if (report.slices[key].empty) return [...blocks, t('digest.noChanges')];
  const { slice, hidden } = capSlice(report.slices[key], maxItems);
  if (slice.summary) blocks.push(`<b>${t('digest.keyPoint')}:</b> ${tgText(slice.summary)}`);
  const titled = slice.sections.length > 1;
  for (const sec of slice.sections) {
    if (titled) blocks.push(`\n<b>${escapeHtml(sec.title)}</b>`);
    for (const it of sec.items) blocks.push(`• ${tgText(it.text)}${htmlRefs(it.refs, maxRefs)}`);
  }
  const more = hidden > 0 ? t('digest.moreItems', { hidden }) : '';
  if (archiveUrl) blocks.push(`\n<a href="${escapeHtml(archiveUrl)}">${t('digest.details')}</a> — ${t('digest.archiveRefs', { more })}`);
  return blocks;
}

// What the message looks like in Telegram, but as plain text — for the preview in the job summary.
export function telegramPreviewText(blocks, limit) {
  const plain = (h) => h.replace(/<a href="[^"]*">([^<]*)<\/a>/g, '[$1]').replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  return chunkBlocks(blocks, limit).map((m, i, all) => (all.length > 1 ? `${t('digest.messagePart', { i: i + 1, n: all.length })}\n` : '') + plain(m)).join('\n\n');
}

// Packs blocks into messages ≤ limit without breaking a block. A block longer than limit is cut hard — the last resort.
export function chunkBlocks(blocks, limit = 4000) {
  const out = [];
  let cur = '';
  for (const b of blocks.flatMap((x) => (x.length > limit ? hardSplit(x, limit) : [x]))) {
    const next = cur ? `${cur}\n${b}` : b;
    if (next.length > limit) {
      out.push(cur);
      cur = b;
    } else cur = next;
  }
  if (cur) out.push(cur);
  return out;
}

function hardSplit(s, limit) {
  const parts = [];
  for (let i = 0; i < s.length; i += limit) parts.push(s.slice(i, i + limit));
  return parts;
}

// --- Telegram settings -------------------------------------------------------------------------------

// The group and topics come from Actions variables (changed without a code edit), the limits from config.json.
// One topic may serve several slices. Returns { tg, missing }: missing — names of unset variables.
export const TG_ENV = {
  chatId: 'DIGEST_TG_CHAT_ID',
  ecosystem: 'DIGEST_TG_TOPIC_ECOSYSTEM',
  tasks: 'DIGEST_TG_TOPIC_TASKS',
  marketing: 'DIGEST_TG_TOPIC_MARKETING',
  qa: 'DIGEST_TG_TOPIC_QA',
};

export function resolveTelegram(env, base = {}) {
  const read = (name) => String(env[name] ?? '').trim();
  const missing = Object.values(TG_ENV).filter((name) => !read(name));
  const topics = Object.fromEntries(SLICES.map((s) => [s, Number(read(TG_ENV[s])) || null]));
  const tg = { ...base, chatId: read(TG_ENV.chatId) || null, topics };
  return { tg, missing };
}

// --- State ---------------------------------------------------------------------------------------------

export function emptyState() {
  return { daily: { to: null, ids: [] }, weekly: { to: null }, pending: [] };
}

export function normalizeState(raw) {
  const base = emptyState();
  if (!raw || typeof raw !== 'object') return base;
  return {
    daily: { to: raw.daily?.to ?? null, ids: Array.isArray(raw.daily?.ids) ? raw.daily.ids : [] },
    weekly: { to: raw.weekly?.to ?? null },
    pending: Array.isArray(raw.pending) ? raw.pending : [],
  };
}

// The mark always moves (on an empty day too), but only forward: a manual backfill of a past window must not
// roll it back and make the next scheduled run collect the same PRs again. The report joins the queue.
export function advanceState(state, { period, to, ids = [], report = null }) {
  const next = structuredClone(normalizeState(state));
  const forward = (prev) => !prev || new Date(to) > new Date(prev);
  if (period === 'week' && forward(next.weekly.to)) next.weekly.to = to;
  if (period !== 'week' && forward(next.daily.to)) next.daily = { to, ids };
  if (report) next.pending.push({ period, key: report.key, path: report.path, sent: [] });
  return next;
}

// Mark a topic as sent; a fully sent report leaves the queue.
export function markSent(state, entry, slice) {
  const next = structuredClone(normalizeState(state));
  const e = next.pending.find((p) => p.path === entry.path);
  if (!e) return next;
  if (!e.sent.includes(slice)) e.sent.push(slice);
  if (slicesFor(e.period).every((s) => e.sent.includes(s))) next.pending = next.pending.filter((p) => p !== e);
  return next;
}
