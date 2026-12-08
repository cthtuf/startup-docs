// Offline digest tests (digest-core.mjs + sendMessage from digest-notify.mjs) — no network, token or LLM. Default locale (en).
//
//   node bot/digest.test.mjs

import './test-env.mjs'; // template defaults, not the fork's config.local.json
import {
  mskDate, mskShort, isoWeekKey, mskDatesBetween, computeWindow, splitWindow, searchQuery, extractPlanRefs,
  productOf, classifyPull, collapseItems, cleanBody, buildDigestInput, allowedRefs, parseDigestJson, refLabel,
  escapeHtml, htmlRefs, renderReportMarkdown, sliceBlocks, chunkBlocks, normalizeState, advanceState, markSent,
  resolveTelegram, reportDay, windowDay, slicesFor, sliceLimits, sliceStatsLine, pluralRu, statsLine, capSlice, telegramPreviewText,
  renderSliceMarkdown, tgText,
} from './digest-core.mjs';
import { sendMessage } from './digest-notify.mjs';
import { mapPool, searchMerged } from './digest-collect.mjs';

let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? '✓' : '✗'} ${msg}`); if (!cond) failures++; };

const products = {
  prefixes: [
    { prefix: 'alpha-', product: 'Alpha' }, { prefix: 'beta', product: 'Beta' },
    { prefix: 'gamma-', product: 'Gamma' },
  ],
  overrides: { legacy: 'Gamma' },
  fallback: 'Platform',
};

const PLAN_REPO = 'acme/docs'; // digest.planRepo

let seq = 0;
const pr = (o = {}) => {
  seq++;
  return {
    id: o.id ?? seq, repo: o.repo ?? 'gamma-ui', number: o.number ?? seq, url: `https://github.com/acme/${o.repo ?? 'gamma-ui'}/pull/${o.number ?? seq}`,
    title: o.title ?? `feat: thing ${seq}`, body: o.body ?? '', author: 'dev', authorType: o.authorType ?? 'User',
    headRef: o.headRef ?? `feat/x-${seq}`, baseRef: o.baseRef ?? 'main', defaultBranch: o.defaultBranch ?? 'main',
    additions: 10, deletions: 2, changedFiles: 3, files: o.files ?? ['a.ts'], plans: extractPlanRefs(`${o.title ?? ''}\n${o.body ?? ''}`, PLAN_REPO),
  };
};

// --- Time ---
const t = new Date('2026-11-02T16:00:00Z');
ok(mskDate(t) === '2026-11-02' && mskShort(t) === '02.11', 'mskDate/mskShort: 16:00Z = 19:00 Moscow time, same day');
ok(mskDate(new Date('2026-11-02T21:30:00Z')) === '2026-11-03', 'mskDate: 21:30Z is already the next day in Moscow');
ok(isoWeekKey(t) === '2026-W45', 'isoWeekKey: 02.11.2026 — week 45');
ok(isoWeekKey(new Date('2027-01-01T10:00:00Z')) === '2026-W53', 'isoWeekKey: 01.01.2027 belongs to the last week of 2026');
const days = mskDatesBetween(new Date('2026-10-30T10:00:00Z'), new Date('2026-11-02T10:00:00Z'));
ok(JSON.stringify(days) === '["2026-10-30","2026-10-31","2026-11-01","2026-11-02"]', 'mskDatesBetween: dates inclusive');

ok(mskDate(reportDay('2026-10-31T21:00:00Z')) === '2026-10-31', 'reportDay: a window until midnight 31.10 — the report for 31.10');
ok(mskDate(reportDay('2026-11-02T16:00:00Z')) === '2026-11-02', 'reportDay: the scheduled run at 19:00 — the same day');
ok(mskDate(windowDay({ from: '2026-11-03T01:50:00Z', to: '2026-11-04T02:00:00Z' })) === '2026-11-03', 'windowDay: the scheduled run at 05:00 on 04.11 — the report for 03.11');
ok(mskDate(windowDay({ from: '2026-10-30T21:00:00Z', to: '2026-10-31T21:00:00Z' })) === '2026-10-31', 'windowDay: window 00:00–24:00 31.10 — the report for 31.10');
ok(mskDate(windowDay({ from: '2026-11-01T16:00:00Z', to: '2026-11-02T16:00:00Z' })) === '2026-11-02', 'windowDay: window 19:00–19:00 — the day the window ends');
ok(['1 пункт', '2 пункта', '5 пунктов', '11 пунктов', '12 пунктов', '21 пункт', '52 пункта', '114 пунктов']
  .every((x) => { const n = Number(x.split(' ')[0]); return `${n} ${pluralRu(n, ['пункт', 'пункта', 'пунктов'])}` === x; }), 'pluralRu (ru locale): 1, 2–4, 5–20, 11–14, 21, 52, 114');
ok(statsLine({ items: 52, prs: 150 }) === '52 items from 150 PRs' && statsLine({ items: 1, prs: 1 }) === '1 item from 1 PR', 'statsLine');

// --- Window ---
const now = new Date('2026-11-02T16:00:00Z');
const w0 = computeWindow({ prevTo: null, now });
ok(now - w0.from === 86400000 && w0.to === now, 'window: no state — the last 24 hours');
const w7 = computeWindow({ prevTo: null, now, defaultDays: 7 });
ok(now - w7.from === 7 * 86400000, 'window: weekly without state — 7 days');
const w1 = computeWindow({ prevTo: '2026-11-01T16:00:00Z', now, overlapMin: 10 });
ok(w1.from.toISOString() === '2026-11-01T15:50:00.000Z', 'window: from the previous mark minus the overlap');
const w2 = computeWindow({ prevTo: '2026-11-01T16:00:00Z', now, since: '2026-10-31T00:00:00Z', until: '2026-11-01T00:00:00Z' });
ok(w2.from.toISOString() === '2026-10-31T00:00:00.000Z' && w2.to.toISOString() === '2026-11-01T00:00:00.000Z', 'window: manual since/until beat the state');
const halves = splitWindow({ from: new Date(0), to: new Date(3600000) });
ok(halves.length === 2 && halves[0].to.getTime() === 1800000 && halves[1].from.getTime() === 1800000, 'splitWindow: in half with no gaps');
ok(splitWindow({ from: new Date(0), to: new Date(60000) }) === null, 'splitWindow: a too narrow window is not split');
ok(searchQuery('acme', { from: new Date('2026-11-01T00:00:00Z'), to: new Date('2026-11-02T00:00:00Z') })
  === 'org:acme is:pr is:merged merged:2026-11-01T00:00:00Z..2026-11-02T00:00:00Z', 'searchQuery: ISO without milliseconds');

// --- Plan links and product ---
const refs = extractPlanRefs('Implements docs#556 and https://github.com/acme/docs/pull/538, plan docs/plans/bot-daily-digest.md; DOCS#556 again', PLAN_REPO);
ok(JSON.stringify(refs.nums) === '[538,556]' && JSON.stringify(refs.files) === '["bot-daily-digest"]', 'extractPlanRefs: all forms, no duplicates');
ok(extractPlanRefs('no links', PLAN_REPO).nums.length === 0, 'extractPlanRefs: empty without links');
ok(extractPlanRefs('docs#556', null).nums.length === 0 && extractPlanRefs('docs#556').files.length === 0, 'extractPlanRefs: digest.planRepo unset — no plans');
ok(JSON.stringify(extractPlanRefs('plans-x#7 and docs#8, https://github.com/acme/plans-x/pull/9', 'acme/plans-x').nums) === '[7,9]', 'extractPlanRefs: plans repo name from the config');
ok(productOf('alpha-ui', products) === 'Alpha' && productOf('beta-search-agent', products) === 'Beta', 'productOf: prefixes');
ok(productOf('legacy', products) === 'Gamma', 'productOf: explicit override');
ok(productOf('document-service', products) === 'Platform', 'productOf: everything else — Platform');

// --- Selection ---
const opts = { cardBranch: 'doc-bot/card', workBranches: { 'document-service': 'dev' } };
ok(classifyPull(pr(), opts) === 'item', 'classify: a regular PR into the default branch — an item');
ok(classifyPull(pr({ authorType: 'Bot', headRef: 'doc-bot/card' }), opts) === 'card', 'classify: a doc-bot/card PR — into the "Ecosystem" input');
ok(classifyPull(pr({ authorType: 'Bot', headRef: 'dependabot/npm/x' }), opts) === 'drop', 'classify: dependabot and other bots dropped');
ok(classifyPull(pr({ baseRef: 'feat/parent' }), opts) === 'drop', 'classify: a stacked PR into an intermediate branch does not count');
ok(classifyPull(pr({ repo: 'document-service', baseRef: 'dev', defaultBranch: 'dev' }), opts) === 'item', 'classify: working branch dev');
ok(classifyPull(pr({ repo: 'document-service', baseRef: 'dev', defaultBranch: 'main' }), opts) === 'item', 'classify: working branch from doc-bot-repos.json');

// --- Collapsing ---
const node24 = Array.from({ length: 32 }, (_, i) => pr({ repo: `repo-${i}`, title: 'ci: actions on Node 24, npm cache on hosted only', headRef: `ci/node24-${i}` }));
const syncs = [
  pr({ repo: 'alpha-ui', title: 'sync: upstream 2026-10-31 (project base, docs#556)' }),
  pr({ repo: 'alpha-chat-backend', title: 'sync: upstream 31.10 (project base, docs#556)', body: 'and docs#554' }),
  pr({ repo: 'beta-ui', title: 'sync: upstream 2026-10-31 (project base, docs#556)' }),
];
const sameRef = ['gamma-ui', 'billing-microservice', 'search-agent'].map((r, i) => pr({ repo: r, title: `ci: timeouts ${i}`, headRef: 'ci/timeouts' }));
const single = pr({ repo: 'gamma-ui', title: 'feat: search over attachments', body: 'Implements docs#554' });
const twoRepos = ['gamma-ui', 'alpha-ui'].map((r) => pr({ repo: r, title: 'fix: typo' }));
const items = collapseItems([...node24, ...syncs, ...sameRef, single, ...twoRepos], { products, minRepos: 3 });
const rollouts = items.filter((i) => i.kind === 'rollout');
const syncItems = items.filter((i) => i.kind === 'sync');
ok(rollouts.some((r) => r.prs.length === 32 && r.product === 'Platform'), 'collapse: 32 "Node 24" PRs → one rollout');
ok(rollouts.some((r) => r.prs.length === 3 && r.repos.includes('search-agent')), 'collapse: one head branch in 3 repos → a rollout');
ok(syncItems.length === 2 && syncItems.find((s) => s.product === 'Alpha').prs.length === 2, 'collapse: fork syncs — one item per product, even with different titles');
ok(JSON.stringify(syncItems.find((s) => s.product === 'Alpha').plans) === '[554,556]', 'collapse: a sync merges the plan links');
ok(items.filter((i) => i.kind === 'pr').length === 3, 'collapse: single PRs and "in two repos" stay one by one');
ok(items.find((i) => i.prs[0] === single).plans[0] === 554, 'collapse: the plan of a single PR is kept');

// --- LLM input ---
const body = 'Description.\n<!-- hidden -->\n- [x] tests\n\n\n\nMore.\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\nCo-Authored-By: X <x@y>';
const cleaned = cleanBody(body);
ok(!/hidden|tests|Generated|Co-Authored/.test(cleaned) && cleaned.includes('More.'), 'cleanBody: comments, checklists and signatures removed');
ok(cleanBody('x'.repeat(1000), 600).length === 601, 'cleanBody: truncation with an ellipsis');
const input = buildDigestInput({ items, cards: [{ repo: 'gamma-ui', number: 9, url: 'https://github.com/acme/gamma-ui/pull/9', body: 'card' }], planTitles: { 554: 'plan: search over attachments' }, header: 'Mode: day.', planRepo: PLAN_REPO });
ok(input.includes('docs#554 — plan: search over attachments') && input.includes('ROLLOUT in 32 repos') && input.includes('FORK SYNC'), 'buildDigestInput: plans, rollouts, syncs');
ok(input.includes('titles: "sync: upstream 2026-10-31 (project base, docs#556)"; "sync: upstream 31.10'), 'buildDigestInput: a group lists all its distinct titles');
ok(input.includes('Component card updates') && input.includes('files: a.ts'), 'buildDigestInput: cards and files at the full level');
const full = buildDigestInput({ items, header: 'h' });
const tight = buildDigestInput({ items, header: 'h', maxChars: full.length - 1 });
ok(full.includes('files:') && !tight.includes('files:') && !tight.includes('input truncated'), 'buildDigestInput: when space runs out, files go first');
const cut = buildDigestInput({ items, header: 'h', maxChars: 500 });
ok(cut.endsWith('…[input truncated to 500 characters]'), 'buildDigestInput: last resort — a hard cut with a note');

// --- Model answer ---
const allowed = allowedRefs(items);
const good = parseDigestJson('<think>x</think>```json\n{"empty":false,"summary":"  Key point of the day  ","sections":[{"title":"Gamma","items":[{"text":"Search","refs":["' + single.url + '","https://evil.example/x"]},{"text":"","refs":[]}]},{"title":"Empty","items":[]}]}\n```', allowed);
ok(good && good.sections.length === 1 && good.sections[0].items.length === 1, 'parseDigestJson: think/fences stripped, empty dropped');
ok(good.sections[0].items[0].refs.length === 1 && good.sections[0].items[0].refs[0] === single.url, 'parseDigestJson: links outside the input dropped');
ok(parseDigestJson('{"empty":true,"sections":[]}', allowed).empty === true, 'parseDigestJson: an empty slice');
ok(good.summary === 'Key point of the day' && parseDigestJson('{"sections":[]}', allowed).summary === '', 'parseDigestJson: summary trimmed, without it — an empty string');
ok(parseDigestJson('{"sections":[{"title":"A","items":[]}]}', allowed).empty === true, 'parseDigestJson: no items — empty');
ok(parseDigestJson('not json', allowed) === null && parseDigestJson('{"x":1}', allowed) === null, 'parseDigestJson: garbage → null');

// --- Render ---
ok(refLabel('https://github.com/acme/gamma-ui/pull/12') === 'gamma-ui#12', 'refLabel: repo#n');
ok(escapeHtml('<b>&"') === '&lt;b&gt;&amp;&quot;', 'escapeHtml');
ok(tgText('update `@acme/agent-host` to <0.5>') === 'update <code>@acme/agent-host</code> to &lt;0.5&gt;', 'tgText: `code` → <code>, the rest escaped');
ok(tgText('a single ` backtick') === 'a single ` backtick', 'tgText: an unpaired backtick stays text');
const urls = [1, 2, 3, 4, 5].map((n) => `https://github.com/acme/r/pull/${n}`);
ok(htmlRefs(urls, 3).endsWith(' +2)') && (htmlRefs(urls, 3).match(/<a /g) || []).length === 3, 'htmlRefs: at most three links, the rest as +N');
ok(htmlRefs([], 3) === '' && htmlRefs(urls) === '' && htmlRefs(urls, 0) === '', 'htmlRefs: by default and at 0 — no links and no "+N"');
const slice = { empty: false, summary: 'Search reads attachments', sections: [{ title: 'Gamma', items: [{ text: 'Search <over> attachments', refs: [single.url] }] }] };
const report = {
  period: 'day', key: '2026-11-02', window: { from: '2026-11-01T16:00:00.000Z', to: '2026-11-02T16:00:00.000Z' },
  stats: { prs: 40, items: 5 }, items: [{ kind: 'pr', title: 'feat', product: 'Gamma', prs: [{ repo: 'gamma-ui', number: 1, url: single.url }] }],
  slices: { ecosystem: { empty: true, sections: [] }, tasks: slice, marketing: slice },
};
const md = renderReportMarkdown(report);
ok(md.startsWith('# Digest 02.11') && md.includes('## Ecosystem') && md.includes('_No changes for this slice._') && md.includes('## Input PRs'), 'renderReportMarkdown: three slices + the PR list in the archive');
ok(!md.includes('## Testing'), 'renderReportMarkdown: a report without the "Testing" slice (built earlier) renders without it');
ok(renderReportMarkdown({ ...report, slices: { ...report.slices, qa: slice } }).includes('## Testing'), 'renderReportMarkdown: the "Testing" slice in the daily one');
ok(JSON.stringify(slicesFor('day')) === '["ecosystem","tasks","marketing","qa"]' && !slicesFor('week').includes('qa'), 'slicesFor: "Testing" only in the daily one');
const lim = { maxRefsPerItem: 0, maxRefsBySlice: { qa: 10 }, maxItems: { day: { tasks: 6 } } };
ok(sliceLimits(lim, 'day', 'qa').maxRefs === 10 && sliceLimits(lim, 'day', 'qa').maxItems === undefined, 'sliceLimits: "Testing" has its own links and no item limit');
ok(sliceLimits(lim, 'day', 'tasks').maxRefs === 0 && sliceLimits(lim, 'week', 'tasks').maxItems === undefined, 'sliceLimits: the others — the shared maxRefsPerItem');
const qaSlice = { empty: false, summary: 'Search first', sections: [
  { title: 'Gamma', items: Array.from({ length: 21 }, (_, k) => ({ text: `check ${k}`, refs: [single.url] })) },
  { title: 'Alpha', items: [{ text: 'one more', refs: [] }] },
] };
const qaReport = { ...report, slices: { ...report.slices, qa: qaSlice } };
ok(sliceStatsLine(qaReport, 'qa') === '22 checks from 40 PRs' && sliceStatsLine(qaReport, 'tasks') === '5 items from 40 PRs', 'sliceStatsLine: "Testing" counts checks, the others — input items');
const qaBlocks = sliceBlocks(qaReport, 'qa', { archiveUrl: 'https://github.com/acme/docs/blob/doc-bot/state/x.md', ...sliceLimits({ maxRefsPerItem: 0, maxRefsBySlice: { qa: 10 }, maxItems: { day: { tasks: 6 } } }, 'day', 'qa') });
ok(qaBlocks[0].includes('📅 Testing') && qaBlocks[0].includes('22 checks from 40 PRs'), 'sliceBlocks: the "Testing" header with the number of checks');
ok(qaBlocks.filter((b) => b.startsWith('• ')).length === 22 && !qaBlocks.at(-1).includes('more') && qaBlocks.some((b) => b.includes('<a href=')), 'sliceBlocks: "Testing" has no item limit and has links');
const arch = 'https://github.com/acme/docs/blob/doc-bot/state/x.md';
const blocks = sliceBlocks(report, 'tasks', { archiveUrl: arch });
ok(blocks[0].includes('📅 Tasks · Digest 02.11') && blocks[0].includes('5 items from 40 PRs') && sliceBlocks({ ...report, stats: { prs: 3, items: 2 } }, 'tasks')[0].includes('2 items from 3 PRs'), 'sliceBlocks: header — slice, date, count');
ok(blocks[1] === '<b>Key point:</b> Search reads attachments', 'sliceBlocks: the key point right after the header');
ok(blocks.some((b) => b === '• Search &lt;over&gt; attachments'), 'sliceBlocks: text escaped, the item has no links');
ok(!blocks.some((b) => b.includes('<b>Gamma</b>')), 'sliceBlocks: with one section the section heading is not shown');
ok(blocks.at(-1).includes(`<a href="${arch}">Details</a>`) && !blocks.at(-1).includes('more'), 'sliceBlocks: footer with the archive link, no "more" when nothing is hidden');
const many7 = { empty: false, summary: 's', sections: [
  { title: 'A', items: [1, 2, 3, 4].map((i) => ({ text: `a${i}`, refs: [] })) },
  { title: 'B', items: [1, 2, 3].map((i) => ({ text: `b${i}`, refs: [] })) },
] };
const capped = capSlice(many7, 5);
ok(capped.hidden === 2 && capped.slice.sections[0].items.length === 4 && capped.slice.sections[1].items.length === 1, 'capSlice: the limit follows the model order across sections');
ok(capSlice(many7, 3).slice.sections.length === 1 && capSlice(many7).hidden === 0, 'capSlice: an empty section drops out, no limit — everything');
const bigBlocks = sliceBlocks({ ...report, slices: { ...report.slices, tasks: many7 } }, 'tasks', { archiveUrl: arch, maxItems: 5 });
ok(bigBlocks.filter((b) => b.startsWith('• ')).length === 5 && bigBlocks.at(-1).includes('2 items more and PR links'), 'sliceBlocks: maxItems cuts items, the footer says how many are hidden');
ok(bigBlocks.includes('\n<b>A</b>') && bigBlocks.includes('\n<b>B</b>'), 'sliceBlocks: with two sections the headings are there');
const prev = telegramPreviewText(bigBlocks, 4000);
ok(prev.includes('Key point: s') && prev.includes('[Details]') && !/<[a-z/]/.test(prev), 'telegramPreviewText: plain text without tags, a link as [text]');
ok(telegramPreviewText(bigBlocks, 40).startsWith('[message 1/'), 'telegramPreviewText: shows how many messages it will be split into');
ok(renderSliceMarkdown(slice).startsWith('**Key point:** Search reads attachments') && renderSliceMarkdown(slice).includes('[gamma-ui#'), 'renderSliceMarkdown: in the archive — the key point and links');
ok(sliceBlocks(report, 'ecosystem').at(-1) === 'No changes for this slice.', 'sliceBlocks: an empty slice');
const week = { ...report, period: 'week', window: { from: '2026-10-27T10:00:00.000Z', to: '2026-10-31T10:00:00.000Z' } };
ok(sliceBlocks(week, 'tasks')[0].includes('🗓 Tasks · Week 27.10–31.10'), 'sliceBlocks: the week header');
const many = Array.from({ length: 50 }, (_, i) => `• item ${i} ${'x'.repeat(150)}`);
const msgs = chunkBlocks(many, 1000);
ok(msgs.length > 1 && msgs.every((m) => m.length <= 1000), 'chunkBlocks: messages no longer than the limit');
ok(msgs.join('\n') === many.join('\n'), 'chunkBlocks: blocks are neither lost nor broken');
ok(chunkBlocks(['y'.repeat(2500)], 1000).length === 3, 'chunkBlocks: a block longer than the limit is cut');

// --- State ---
const s0 = normalizeState(null);
ok(s0.daily.to === null && s0.pending.length === 0, 'normalizeState: empty state');
const s1 = advanceState(s0, { period: 'day', to: '2026-11-01T16:00:00Z', ids: [1, 2] });
ok(s1.daily.to === '2026-11-01T16:00:00Z' && s1.pending.length === 0 && s0.daily.to === null, 'advanceState: an empty day — the mark moved, the queue is empty, the input is not mutated');
const s2 = advanceState(s1, { period: 'day', to: '2026-11-02T16:00:00Z', ids: [3], report: { key: '2026-11-02', path: 'bot/digest/daily/2026-11-02.json' } });
ok(s2.pending.length === 1 && JSON.stringify(s2.daily.ids) === '[3]', 'advanceState: the report joined the queue');
const s3 = advanceState(s2, { period: 'week', to: '2026-11-06T10:00:00Z', report: { key: '2026-W45', path: 'bot/digest/weekly/2026-W45.json' } });
ok(s3.weekly.to === '2026-11-06T10:00:00Z' && s3.daily.to === '2026-11-02T16:00:00Z' && s3.pending.length === 2, 'advanceState: the weekly one does not touch the daily mark');
const sBack = advanceState(s2, { period: 'day', to: '2026-10-31T21:00:00Z', ids: [99], report: { key: '2026-10-31', path: 'bot/digest/daily/2026-10-31.json' } });
ok(sBack.daily.to === '2026-11-02T16:00:00Z' && JSON.stringify(sBack.daily.ids) === '[3]' && sBack.pending.length === 2, 'advanceState: a backfill of a past window does not roll the mark back, but queues the report');
const sNum = advanceState(normalizeState({ daily: { to: '2026-11-02T16:00:00Z', ids: [1] } }), { period: 'day', to: '2026-11-01T16:00:00Z', ids: [2] });
ok(sNum.daily.to === '2026-11-02T16:00:00Z', 'advanceState: the mark is compared as time, not as a string');
const entry = s3.pending[0];
let s4 = markSent(s3, entry, 'ecosystem');
ok(s4.pending.length === 2 && s4.pending[0].sent.includes('ecosystem'), 'markSent: a partial send is remembered');
s4 = markSent(markSent(s4, entry, 'tasks'), entry, 'marketing');
ok(s4.pending.length === 2, 'markSent: a daily one without "Testing" is still in the queue');
s4 = markSent(s4, entry, 'qa');
ok(s4.pending.length === 1 && s4.pending[0].period === 'week', 'markSent: a fully sent one leaves the queue');
const wEntry = s4.pending[0];
const s5 = ['ecosystem', 'tasks', 'marketing'].reduce((st, sl) => markSent(st, wEntry, sl), s4);
ok(s5.pending.length === 0, 'markSent: the weekly one does not need "Testing"');

// --- Telegram settings ---
const tgEnv = { DIGEST_TG_CHAT_ID: ' -1003830582426 ', DIGEST_TG_TOPIC_ECOSYSTEM: '5020', DIGEST_TG_TOPIC_TASKS: '5020', DIGEST_TG_TOPIC_MARKETING: '3051', DIGEST_TG_TOPIC_QA: '7001' };
const tgOk = resolveTelegram(tgEnv, { messageLimit: 4000, maxRefsPerItem: 3 });
ok(tgOk.missing.length === 0 && tgOk.tg.chatId === '-1003830582426', 'resolveTelegram: the group from a variable, spaces trimmed');
ok(tgOk.tg.topics.ecosystem === 5020 && tgOk.tg.topics.tasks === 5020 && tgOk.tg.topics.marketing === 3051 && tgOk.tg.topics.qa === 7001, 'resolveTelegram: one topic for two slices, marketing separate');
ok(tgOk.tg.messageLimit === 4000 && tgOk.tg.maxRefsPerItem === 3, 'resolveTelegram: the limits stay from config.json');
const tgMiss = resolveTelegram({ DIGEST_TG_CHAT_ID: '-100', DIGEST_TG_TOPIC_TASKS: '' }, {});
ok(JSON.stringify(tgMiss.missing) === '["DIGEST_TG_TOPIC_ECOSYSTEM","DIGEST_TG_TOPIC_TASKS","DIGEST_TG_TOPIC_MARKETING","DIGEST_TG_TOPIC_QA"]', 'resolveTelegram: unset and empty variables are named');

// --- Telegram ---
const calls = [];
const fakeFetch = (replies) => async (url, init) => {
  calls.push(JSON.parse(init.body));
  const r = replies.shift();
  return { status: r.status, json: async () => r.body };
};
await sendMessage({ chatId: -100, threadId: 5, html: '<b>x</b>' }, { fetchImpl: fakeFetch([{ status: 200, body: { ok: true } }]) });
ok(calls[0].message_thread_id === 5 && calls[0].parse_mode === 'HTML' && calls[0].link_preview_options.is_disabled, 'sendMessage: topic, HTML, no preview');
calls.length = 0;
await sendMessage({ chatId: -100, threadId: 5, html: 'x' }, { fetchImpl: fakeFetch([{ status: 429, body: { ok: false, parameters: { retry_after: 0.01 } } }, { status: 200, body: { ok: true } }]) });
ok(calls.length === 2, 'sendMessage: 429 → wait retry_after and retry');
const threw = await sendMessage({ chatId: -100, threadId: 5, html: 'x' }, { fetchImpl: fakeFetch([{ status: 400, body: { ok: false, description: 'Bad Request: message thread not found' } }]) })
  .then(() => null, (e) => e.message);
ok(threw && threw.includes('thread not found'), 'sendMessage: a Telegram error is rethrown with its description');

// --- Search (fetch stubbed) ---
const realFetch = globalThis.fetch;
const searchCalls = [];
// Search answer: in a window wider than 2 h — 1500 PRs (above the ceiling), otherwise 150 PRs on two pages.
globalThis.fetch = async (url) => {
  const q = decodeURIComponent(new URL(url).searchParams.get('q'));
  const page = Number(new URL(url).searchParams.get('page'));
  searchCalls.push({ q, page });
  const [, a, b] = /merged:(\S+)\.\.(\S+)/.exec(q);
  const span = new Date(b) - new Date(a);
  const total = span > 2 * 3600000 ? 1500 : 150;
  const n = total > 1000 ? 100 : page === 1 ? 100 : 50;
  const items = Array.from({ length: n }, (_, i) => ({ id: `${a}-${page}-${i}`, number: i, repository_url: 'https://api.github.com/repos/acme/gamma-ui' }));
  return { ok: true, status: 200, json: async () => ({ total_count: total, items }) };
};
const small = await searchMerged('t', 'acme', { from: new Date('2026-11-02T10:00:00Z'), to: new Date('2026-11-02T11:00:00Z') });
ok(small.length === 150 && searchCalls.length === 2 && small[0].repoFull === 'acme/gamma-ui', 'searchMerged: page by page up to total_count');
searchCalls.length = 0;
const big = await searchMerged('t', 'acme', { from: new Date('2026-11-02T10:00:00Z'), to: new Date('2026-11-02T14:00:00Z') });
ok(big.length === 300 && searchCalls.filter((c) => c.page === 1).length === 3, 'searchMerged: a window above 1000 is split in half and collected in parts');
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ total_count: 5000, items: [] }) });
const tooDense = await searchMerged('t', 'acme', { from: new Date('2026-11-02T10:00:00Z'), to: new Date('2026-11-02T10:01:00Z') }).then(() => null, (e) => e.message);
ok(tooDense && tooDense.includes('above the search ceiling'), 'searchMerged: an indivisible window above the ceiling — an explicit error, not a silent loss');
globalThis.fetch = realFetch;

// --- Pool ---
let inFlight = 0;
let peak = 0;
const pooled = await mapPool([1, 2, 3, 4, 5, 6, 7], 3, async (x) => {
  inFlight++; peak = Math.max(peak, inFlight);
  await new Promise((r) => setTimeout(r, 5));
  inFlight--;
  return x * 2;
});
ok(JSON.stringify(pooled) === '[2,4,6,8,10,12,14]' && peak <= 3, 'mapPool: order kept, at most size at once');

console.log(`\n${failures ? `FAIL (${failures} failed)` : 'PASS — digest logic'}`);
process.exit(failures ? 1 : 0);
