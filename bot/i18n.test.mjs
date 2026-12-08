// Offline tests of the bot language: PLATFORM_LOCALE → en|ru (en by default), the dictionary,
// the language placeholder in prompts, and that the Russian (ru locale) review verdict lines did not change.
// Run: node bot/i18n.test.mjs
import './test-env.mjs'; // template defaults, not the fork's config.local.json
import { readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import {
  resolveLanguage, PLATFORM_LOCALE, t, verdictLines, VERDICT_PREFIX, fillPrompt, outputLanguageName, cardTemplateFile, LANGUAGES,
} from './i18n.mjs';
import { MESSAGES } from './messages.mjs';

let failed = 0;
function ok(cond, name) {
  console.log(`${cond ? '✓' : '✗'} ${name}`);
  if (!cond) failed++;
}
const CYRILLIC = /[А-Яа-яЁё]/;
const here = (f) => new URL(`./${f}`, import.meta.url);

// --- Language choice ---
ok(resolveLanguage(undefined) === 'en', 'resolveLanguage: no value → en');
ok(resolveLanguage('') === 'en', 'resolveLanguage: empty string → en');
ok(resolveLanguage('de') === 'en' && resolveLanguage('english') === 'en', 'resolveLanguage: garbage → en');
ok(resolveLanguage(' EN ') === 'en' && resolveLanguage(' RU ') === 'ru', 'resolveLanguage: en/ru, case and spaces do not matter');
ok(process.env.PLATFORM_LOCALE !== undefined || PLATFORM_LOCALE === 'en', 'PLATFORM_LOCALE: no env — en');

// --- Dictionary: key and type parity, English without Cyrillic ---
const keys = (lang) => Object.keys(MESSAGES[lang]).sort();
ok(JSON.stringify(keys('ru')) === JSON.stringify(keys('en')), 'dictionary: en and ru have the same keys');
ok(keys('en').every((k) => typeof MESSAGES.ru[k] === typeof MESSAGES.en[k]), 'dictionary: en and ru values have the same type');
const anyParams = new Proxy({}, { get: () => 2 });
const render = (lang, k) => {
  const v = t(k, anyParams, lang);
  return typeof v === 'object' ? JSON.stringify(Object.values(v)) : v;
};
const cyrEn = keys('en').filter((k) => CYRILLIC.test(render('en', k)));
ok(cyrEn.length === 0, `dictionary: no Cyrillic in the English texts${cyrEn.length ? ` (${cyrEn.join(', ')})` : ''}`);
ok(keys('ru').every((k) => render('ru', k) !== undefined), 'dictionary (ru locale): every ru string renders');
let unknownThrows = false;
try { t('no.such.key'); } catch { unknownThrows = true; }
ok(unknownThrows, 't: an unknown key is an error, not an empty string');

// --- Review verdict lines: the ru locale ones byte for byte, the English ones parsed by the same prefix ---
const ru = verdictLines('ru');
ok(ru.approve === 'Итог: изменения не требуются.', 'verdict (ru locale): approve unchanged');
ok(ru.request_changes === 'Итог: нужны изменения — см. комментарии.', 'verdict (ru locale): request_changes unchanged');
ok(ru.comment === 'Итог: нужно решение человека.', 'verdict (ru locale): comment unchanged');
const en = verdictLines('en');
ok(en.approve === 'Verdict: no changes required.' && en.request_changes === 'Verdict: changes required — see comments.'
  && en.comment === 'Verdict: human decision required.', 'verdict en: the lines the dev-plugin parsers know');
ok([...Object.values(ru), ...Object.values(en)].every((l) => VERDICT_PREFIX.test(l)), 'VERDICT_PREFIX: recognizes a verdict line in both languages');
ok(!VERDICT_PREFIX.test('Итого по продуктам') && !VERDICT_PREFIX.test('Verdicts by product'), 'VERDICT_PREFIX: does not confuse it with an ordinary line (en and ru)');

// --- Prompts: the answer language is a placeholder, filled in for both languages ---
const prompts = readdirSync(new URL('.', import.meta.url)).filter((f) => /prompt\.md$/.test(f));
ok(prompts.length === 8, `prompts: all 8 found (${prompts.join(', ')})`);
const raw = Object.fromEntries(prompts.map((f) => [f, readFileSync(here(f), 'utf8')]));
const hardcoded = prompts.filter((f) => /IN RUSSIAN|in Russian|По-русски|на русском|written in Russian/.test(raw[f]));
ok(hardcoded.length === 0, `prompts: no hard-coded Russian answer language${hardcoded.length ? ` (${hardcoded.join(', ')})` : ''}`);
ok(prompts.every((f) => raw[f].includes('{{OUTPUT_LANGUAGE}}')), 'prompts: each has {{OUTPUT_LANGUAGE}}');
ok(prompts.every((f) => !CYRILLIC.test(raw[f])), 'prompts: written in English (no Cyrillic)');
for (const lang of LANGUAGES) {
  const filled = prompts.map((f) => fillPrompt(raw[f], lang));
  ok(filled.every((p) => !/\{\{[A-Z_]+\}\}/.test(p)), `fillPrompt ${lang}: no placeholders left`);
  ok(filled.every((p) => p.includes(outputLanguageName(lang))), `fillPrompt ${lang}: answer language — ${outputLanguageName(lang)}`);
}
const planRu = fillPrompt(raw['plan-review-prompt.md'], 'ru');
const planEn = fillPrompt(raw['plan-review-prompt.md'], 'en');
ok(Object.values(ru).every((l) => planRu.includes(`\`${l}\``)), 'plan-review (ru locale): verdict lines are Russian');
ok(Object.values(en).every((l) => planEn.includes(`\`${l}\``)) && !planEn.includes(ru.approve), 'plan-review en: verdict lines are English');
ok(fillPrompt('{{OUTPUT_LANGUAGE}} / {{OUTPUT_LANGUAGE}}', 'en') === 'English / English', 'fillPrompt: replaces every occurrence');

// --- Card template: the same sections in every language ---
const headings = (f) => readFileSync(here(f.slice(2)), 'utf8').split('\n').filter((l) => l.startsWith('#'));
ok(cardTemplateFile('en') === './template.md' && cardTemplateFile('ru') === './template.ru.md', 'cardTemplateFile: template by language');
ok(headings(cardTemplateFile('en')).length === headings(cardTemplateFile('ru')).length, 'template.ru.md: as many sections as template.md');
ok(!CYRILLIC.test(readFileSync(here('template.md'), 'utf8')), 'template.md: no Cyrillic');

// --- Instance brand values in texts (config.mjs → brand) ---
{
  const full = t('card.claudePointer', { cardBlock: 'acme:card', docsRepo: 'acme/docs', skillsPlugin: '/acme' }, 'ru');
  ok(full === 'Полный, всегда-актуальный контекст этого репозитория — в **README.md**:\n' +
    'блок `acme:card` ведёт docs-bot из кода; ниже блока — человеческие заметки\n' +
    '(замысел, инварианты, грабли). **Прочитай README.md перед работой.**\n\n' +
    'Архитектура всей экосистемы — репозиторий acme/docs (`ecosystem/…`).\n' +
    'Процедуры и стандарты — скиллы плагина `/acme`.', 'claudePointer (ru locale): with docsRepo and skillsPlugin — the original wording');
  const bare = t('card.claudePointer', {}, 'en');
  ok(bare.endsWith('**Read README.md before you start.**') && bare.includes('`docs-bot:card`'),
    'claudePointer: docsRepo / skillsPlugin unset — no lines, default block docs-bot:card');
ok(t('card.prBody', { full: 'o/r', merger: 'm', flags: '' }, 'ru').startsWith('# doc-bot\n'), 'card.prBody (ru locale): bot signature from brand.name');
}

// --- PLATFORM_LOCALE in a separate process: bot modules take the language from env on import ---
const PROBE = `
const review = await import('./review.mjs');
const base = await import('./base-merge.mjs');
const core = await import('./core.mjs');
const dc = await import('./digest-core.mjs');
const report = { period: 'day', window: { from: '2026-11-17T14:00:00Z', to: '2026-11-18T14:00:00Z' }, stats: { items: 2, prs: 1 },
  slices: { ecosystem: { empty: false, summary: 'Main', sections: [{ title: 'A', items: [{ text: 'x', refs: [] }, { text: 'y', refs: [] }] }] },
    tasks: { empty: true, sections: [] }, marketing: { empty: true, sections: [] }, qa: { empty: true, sections: [] } },
  items: [{ product: 'Gamma', title: 'T', prs: [{ repo: 'a', number: 1, url: 'https://github.com/acme/a/pull/1' }] }] };
const products = { prefixes: [{ prefix: 'beta', product: 'Beta' }], fallback: 'Platform', names: { ru: { Beta: 'Бета' } } };
const legacy = { prefixes: [], fallback: 'Платформа' };
console.log(JSON.stringify({
  verdict: review.VERDICT_LINE,
  sync: review.syncApproveBody('sync/upstream-1'),
  base: base.baseMergeApproveBody('abcdef1234', '1234567abc'),
  llm: review.llmUnavailableBody({ reason: '', headSha: 'h' }),
  rewritten: review.setVerdictLine('Text.\\n\\nИтог: нужно решение человека.', 'approve'),
  escalated: review.escalateFindings({ verdict: 'comment', summary: 's', needs_human_reason: 'q', comments: [{ path: 'a', line: 1, confidence: 90, severity: 'major' }] }).summary,
  pointer: core.CLAUDE_POINTER + core.CARD_GUARD_NOTE,
  digest: dc.sliceBlocks(report, 'ecosystem', { archiveUrl: 'u', maxItems: 1 }).join('\\n') + dc.sliceBlocks(report, 'qa').join('\\n')
    + dc.renderReportMarkdown(report) + dc.statsLine({ items: 1, prs: 2 }),
  products: [dc.productOf('beta-ui', products), dc.productOf('zzz', products), dc.productOf('zzz', legacy)],
}));`;
const probe = (value) => {
  const env = { ...process.env };
  if (value === undefined) delete env.PLATFORM_LOCALE; else env.PLATFORM_LOCALE = value;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', PROBE], { cwd: new URL('.', import.meta.url), env, encoding: 'utf8' });
  return JSON.parse(out);
};

const pEn = probe(undefined);
ok(JSON.stringify(pEn.verdict) === JSON.stringify(en), 'process without PLATFORM_LOCALE: verdict lines are English');
ok(pEn.sync.endsWith(`\n\n${en.approve}`) && pEn.sync.startsWith('Upstream sync into a fork'), 'process without PLATFORM_LOCALE: sync approval in English');
ok(probe('de').verdict.approve === en.approve, 'process with PLATFORM_LOCALE=de: falls back to en');

const pRu = probe('ru');
ok(JSON.stringify(pRu.verdict) === JSON.stringify(ru), 'PLATFORM_LOCALE=ru: verdict lines are Russian');
ok(pRu.sync.endsWith(`\n\n${ru.approve}`) && pRu.sync.startsWith('Синк апстрима в форк'), 'PLATFORM_LOCALE=ru: sync approval in Russian, as before');
ok(pEn.base.endsWith(`\n\n${en.approve}`) && !CYRILLIC.test(pEn.base), 'default (en): base-merge approval in English');
ok(pEn.llm.startsWith('<!-- docs-bot:llm-unavailable -->\n') && pEn.llm.includes('the LLM is unavailable (`no response`)'),
  'default (en): "LLM unavailable" in English, same marker');
ok(pEn.rewritten === `Text.\n\n${en.approve}`, 'default (en): setVerdictLine also replaces a Russian verdict line');
ok(pEn.escalated.endsWith(en.request_changes) && !CYRILLIC.test(pEn.escalated), 'default (en): finding escalation in English');
ok(!CYRILLIC.test(pEn.pointer), 'default (en): the CLAUDE.md pointer and the note under the card are in English');
ok(!CYRILLIC.test(pEn.digest) && pEn.digest.includes('Ecosystem') && pEn.digest.includes('No changes for this slice.'),
  'default (en): digest (Telegram and archive) without Cyrillic');
ok(CYRILLIC.test(pRu.digest) && CYRILLIC.test(pRu.pointer), 'PLATFORM_LOCALE=ru: digest and CLAUDE.md pointer in Russian');
ok(JSON.stringify(pEn.products) === '["Beta","Platform","Platform"]', 'default (en): digest products — Beta, Platform (a Russian fallback name is translated)');
ok(JSON.stringify(pRu.products) === '["Бета","Платформа","Платформа"]', 'PLATFORM_LOCALE=ru: digest products — Russian names from config + dictionary');

console.log(failed ? `\nFAIL — ${failed} check(s)` : '\nPASS — bot language');
process.exit(failed ? 1 : 0);
