// The language of everything the bot writes to people: reviews and PR comments, README cards, the Telegram digest.
// The only place PLATFORM_LOCALE is read: the infra puts the environment's platform locale there.
// No value or garbage → en (the default). Forks that want Russian output set PLATFORM_LOCALE=ru.
//
// The Russian verdict lines (`verdict.*` in messages.mjs) and the llm-unavailable marker must not change: shipit.sh and the
// dev-plugin skills parse them. The English ones are parsed too (VERDICT_PREFIX matches every language).
import { MESSAGES, pluralRu, pluralEn } from './messages.mjs';
import { CONFIG, brand, fillPlaceholders } from './config.mjs';

export { pluralRu, pluralEn };

export const LANGUAGES = ['ru', 'en'];
export const DEFAULT_LANGUAGE = 'en';

export function resolveLanguage(value) {
  const v = String(value ?? '').trim().toLowerCase();
  return LANGUAGES.includes(v) ? v : DEFAULT_LANGUAGE;
}

export const PLATFORM_LOCALE = resolveLanguage(process.env.PLATFORM_LOCALE);

// Language name for prompts: the model instructions stay as they are, only the answer language changes.
const LANGUAGE_NAMES = { ru: 'Russian', en: 'English' };

export function outputLanguageName(lang = PLATFORM_LOCALE) {
  return LANGUAGE_NAMES[lang];
}

// Instance brand values for texts (messages.mjs): call parameters override them.
function brandParams(cfg = CONFIG) {
  return { ...brand(cfg), productNames: cfg.digest?.products?.names || {} };
}

export function t(key, params = {}, lang = PLATFORM_LOCALE) {
  const entry = MESSAGES[lang][key] ?? MESSAGES[DEFAULT_LANGUAGE][key];
  if (entry === undefined) throw new Error(`i18n: unknown message key ${key}`);
  return typeof entry === 'function' ? entry({ ...brandParams(), ...params }) : entry;
}

// Review verdict lines in the bot language: approve / request_changes / comment.
export function verdictLines(lang = PLATFORM_LOCALE) {
  return {
    approve: t('verdict.approve', {}, lang),
    request_changes: t('verdict.request_changes', {}, lang),
    comment: t('verdict.comment', {}, lang),
  };
}

// The start of a verdict line in any language — so the bot rewrites the line even if the model used the wrong language.
export const VERDICT_PREFIX = new RegExp(`^\\s*(${LANGUAGES.map((l) => t('verdict.prefix', {}, l)).join('|')})`);

// Prompt placeholders: {{OUTPUT_LANGUAGE}} and the verdict lines {{VERDICT_APPROVE}} / {{VERDICT_REQUEST_CHANGES}}
// / {{VERDICT_COMMENT}}, plus instance values from the config ({{ECOSYSTEM}}, {{ORG}}, {{PRODUCT_ITEMS}}… —
// config.mjs → promptPlaceholders). Filled in when a prompt is loaded, including the shared review contract.
export function fillPrompt(text, lang = PLATFORM_LOCALE, cfg = CONFIG) {
  const v = verdictLines(lang);
  return fillPlaceholders(text, cfg, lang)
    .replaceAll('{{OUTPUT_LANGUAGE}}', outputLanguageName(lang))
    .replaceAll('{{VERDICT_APPROVE}}', v.approve)
    .replaceAll('{{VERDICT_REQUEST_CHANGES}}', v.request_changes)
    .replaceAll('{{VERDICT_COMMENT}}', v.comment);
}

// README card structure template: section headings in the card language. en → template.md, others → template.<lang>.md.
export function cardTemplateFile(lang = PLATFORM_LOCALE) {
  return lang === 'en' ? './template.md' : `./template.${lang}.md`;
}
