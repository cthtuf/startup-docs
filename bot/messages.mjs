// Bot text dictionary: en is the default language, ru a supported locale (forks pick it with PLATFORM_LOCALE=ru).
// Both languages have the same keys — i18n.test.mjs checks it. A string with parameters is a function of an object.
// Besides the call parameters, t() passes the instance brand values (config.mjs → brand()): cardBlock
// (card block name), name (bot signature), docsRepo, skillsPlugin, productNames — from config(.local).json.
// Logs and error texts do not belong here: operators read them in the log store, and they are always in English.

// Russian plural forms: one (1, 21), few (2–4, 22–24), many (5–20, 25…).
export function pluralRu(n, [one, few, many]) {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

export function pluralEn(n, [one, many]) {
  return n === 1 ? one : many;
}

// Optional trailing lines: empty ones drop out, the rest form a separate paragraph.
const tail = (lines) => {
  const kept = lines.filter(Boolean);
  return kept.length ? `\n\n${kept.join('\n')}` : '';
};

const itemsRu = (n) => `${n} ${pluralRu(n, ['пункт', 'пункта', 'пунктов'])}`;
const itemsEn = (n) => `${n} ${pluralEn(n, ['item', 'items'])}`;

const ru = {
  // Review verdict lines. shipit.sh (dev-implement) and dev-respond-review look for them — do not change.
  'verdict.prefix': 'Итог:',
  'verdict.approve': 'Итог: изменения не требуются.',
  'verdict.request_changes': 'Итог: нужны изменения — см. комментарии.',
  'verdict.comment': 'Итог: нужно решение человека.',

  'review.humanQuestionAfterFixes': ({ reason }) => `После правок остаётся вопрос к человеку: ${reason}`,
  'review.allFindingsRefuted': 'Все блокирующие находки не подтвердились при адверсариальной перепроверке.',
  'review.noExplanation': 'без пояснения',
  'review.humanCallDismissed': ({ why }) => `Вопрос к человеку снят проверкой: ${why}`,
  'review.humanLookNeeded': ({ mentions, why }) => `cc ${mentions} — нужен человеческий взгляд${why}.`,
  'review.coverageBlock': ({ count, list }) => `⛔ Ревью неполное: бот не видел изменения в ${count} файл(ах) — ${list}. Одобрить то, что не прочитано, бот не может. Разбейте PR на части поменьше (или вынесите сгенерированные файлы); если файл сгенерирован, добавьте его маску в \`review.coverage.ignore\`.`,
  'review.requirementsOmitted': ({ count }) => `ℹ️ Не все требования продукта поместились в контекст ревью: ${count} не проверялись.`,
  'review.deferredByPlan': ({ ref }) => `🗓️ Отложено планом (${ref}) — не блокирует этот PR.`,
  'review.deferredLifted': ({ count }) => `🗓️ Замечания по требованиям, отложенным планом на следующий срез (${count}), оставлены комментариями и PR не блокируют.`,
  'review.partialDiff': ({ count, list }) => `⚠️ Дифф слишком большой: бот не видел патч целиком в ${count} файл(ах) — ${list}. Эту часть нужно посмотреть человеку (или разбейте PR).`,
  'review.contextDropped': ({ what }) => `ℹ️ Ради лимита запроса к LLM из контекста ревью убрано: ${what} (reuse — индекс переиспользования, files — целые тела изменённых файлов); ревью шло по диффу.`,
  'review.promptTooLarge': ({ kb, maxKb, command }) => `Ревью не выполнено: материал PR не помещается в запрос к LLM (${kb} KB при лимите ${maxKb} KB) даже без вспомогательного контекста. Нужен человек-ревьюер — или разбейте PR на части. Повторить: \`${command}\``,
  'review.syncApprove': ({ headRef }) =>
    `Синк апстрима в форк (ветка \`${headRef}\`): код уже прошёл ревью в апстриме, бот аппрувит без ревью. ` +
    'Разрешение конфликтов проверяет самопроверка скилла dev-sync-forks.',
  'review.syncApproveSummary': 'Синк апстрима в форк — аппрув без ревью.',
  'review.baseMerge': ({ base, approved }) =>
    `Только слияние базы \`${base}\` в одобренный \`${approved}\`, кода сверх одобренного нет.`,
  'review.baseMergeSummary': 'Только слияние базы в одобренный коммит.',
  'review.notDocsPr': ({ kinds }) => `Ревью не выполнено: этот репозиторий ревьюит только документы (${kinds}), а PR не меняет ни одного из них. Нужен человек-ревьюер.`,
  'review.llmUnavailable': ({ reason, command }) => `Ревью не выполнено: LLM недоступна (\`${reason}\`). Повторить: \`${command}\``,
  'review.llmNoResponse': 'нет ответа',
  'review.incomplete': ({ parts, command }) => `Ревью не завершено: модель не вернула корректный результат для частей ${parts}. Повторить ревью: \`${command}\``,
  // The plan merge gate and AC coverage (ac.mjs) — deterministic findings, the bot enforces them.
  'review.planGateNotInMirror': 'нет в зеркале',
  'review.planGateBlock': ({ path, items, source }) =>
    `Гейт слияния плана: в шапке \`${path}\` требования, не действующие в зеркале (${source}): ${items}. ` +
    'Требование вступает в силу слиянием его PR `req:` (requirements/README.md, «Change rule»): сначала влейте его, ' +
    'затем повторите ревью — или уберите REQ из шапки.',
  'review.planGateException': ({ path, items, source, marker, link }) =>
    `Гейт слияния плана: в шапке \`${path}\` требования, не действующие в зеркале (${source}): ${items}. ` +
    `Не блокирует: план помечен \`${marker}\`${link ? ` (${link})` : ''} — plans/README.md, «Merge gate».`,
  'review.acMissing': ({ plan, items }) =>
    `Критерии приёмки плана \`${plan}\` без метки в этом репозитории: ${items}. Пометьте проверяющий тест ` +
    `\`ac: ${plan}#AC-n\` или добавьте AC в \`covers\` e2e-кейса (plans/README.md, «Acceptance criteria»).`,
  'review.acUnknown': ({ plan, items }) => `Метки ссылаются на критерии, которых нет в плане \`${plan}\`: ${items}.`,

  // LLM failure reason — goes into the "LLM unavailable" comment.
  'llm.timeout': ({ seconds }) => `таймаут ${seconds} с`,
  'llm.network': ({ cause }) => `сеть: ${cause}`,
  'llm.networkUnknown': 'ошибка',

  // README and CLAUDE.md cards in the organization's repositories.
  'card.claudePointer': ({ cardBlock, docsRepo, skillsPlugin }) =>
    'Полный, всегда-актуальный контекст этого репозитория — в **README.md**:\n' +
    `блок \`${cardBlock}\` ведёт docs-bot из кода; ниже блока — человеческие заметки\n` +
    '(замысел, инварианты, грабли). **Прочитай README.md перед работой.**' +
    tail([
      docsRepo && `Архитектура всей экосистемы — репозиторий ${docsRepo} (\`ecosystem/…\`).`,
      skillsPlugin && `Процедуры и стандарты — скиллы плагина \`${skillsPlugin}\`.`,
    ]),
  'card.guardNote':
    '<!-- Ниже — только уникальный человеческий контекст (замысел, инварианты, грабли).\n' +
    '     Не дублируйте сюда «что/как» из карточки выше — её ведёт docs-bot из кода. -->',
  'card.cloneSkipped': ({ kb, maxKB }) =>
    `Клон пропущен: репозиторий ${kb} KB > порога ${maxKB} KB — карточка собрана из GitHub API (без полного чтения файлов с диска).`,
  'card.tooLarge': ({ files, lines, maxFiles, maxLines, cardBlock }) =>
    '🤖 **docs-bot: изменение слишком большое для авто-документации** ' +
    `(${files} файлов / ${lines} строк, порог ${maxFiles}/${maxLines}).\n\n` +
    `Обновите блок \`${cardBlock}\` в README вручную (или разбейте на меньшие PR).`,
  'card.prBody': ({ full, merger, flags, name, cardBlock }) =>
    `# ${name}\n\nОбновлена карточка **${full}** (блок \`${cardBlock}\` в README), merged by @${merger}.\n` +
    'Человеческие заметки ниже блока и `ecosystem/v*` не трогались.\n\n' +
    `## Флаги — проверить вручную\n${flags || '_нет_'}\n`,
  'card.reconcileTooLarge': ({ full, files, lines, cardBlock }) =>
    `- **${full}**: слишком большое изменение (${files} файлов / ${lines} строк) — обновите ${cardBlock} вручную`,
  'card.reconcileBody': ({ full, name, cardBlock }) =>
    `# ${name} — reconcile\n\nОбновлена карточка **${full}** (блок \`${cardBlock}\` в README).\nЧеловеческие заметки ниже блока не трогались.\n`,

  // Digest: Telegram, the .md archive and the job summary.
  'digest.slice.ecosystem': 'Экосистема',
  'digest.slice.tasks': 'Задачи',
  'digest.slice.marketing': 'Маркетинг',
  'digest.slice.qa': 'Тестирование',
  'digest.platform': 'Платформа',
  // Products from config.json → digest.products are written as configured; the ru names come from here and digest.products.names.ru.
  'digest.productNames': ({ productNames }) => ({ Platform: 'Платформа', ...(productNames?.ru || {}) }),
  'digest.stats': ({ items, prs }) => `${itemsRu(items)} из ${prs} PR`,
  'digest.qaStats': ({ checks, prs }) => `${checks} ${pluralRu(checks, ['проверка', 'проверки', 'проверок'])} из ${prs} PR`,
  'digest.noChanges': 'Нет изменений для этого среза.',
  'digest.keyPoint': 'Главное',
  'digest.weekTitle': ({ from, to }) => `Неделя ${from}–${to}`,
  'digest.dayTitle': ({ day }) => `Дайджест ${day}`,
  'digest.window': ({ from, to }) => `окно ${from} — ${to}`,
  'digest.inputPrs': 'Входные PR',
  'digest.moreItems': ({ hidden }) => `ещё ${itemsRu(hidden)} и `,
  'digest.details': 'Подробно',
  'digest.archiveRefs': ({ more }) => `${more}ссылки на PR в архиве`,
  'digest.messagePart': ({ i, n }) => `[сообщение ${i}/${n}]`,
  'digest.previewArchive': 'архив',
  'digest.previewTelegram': 'Как будет в Telegram',
  'digest.previewFull': 'Полная версия (архив)',
  'digest.noChangesWindow': ({ from, to }) => `Изменений нет (окно ${from} — ${to}).`,
  'digest.queued': ({ path, stats }) => `Отчёт ${path}: ${stats} — в очереди на отправку.`,
  'digest.noReport': 'Изменений нет — отчёт не создан, отметка сдвинута.',
};

const en = {
  'verdict.prefix': 'Verdict:',
  'verdict.approve': 'Verdict: no changes required.',
  'verdict.request_changes': 'Verdict: changes required — see comments.',
  'verdict.comment': 'Verdict: human decision required.',

  'review.humanQuestionAfterFixes': ({ reason }) => `A question for a human remains after the fixes: ${reason}`,
  'review.allFindingsRefuted': 'None of the blocking findings held up under the adversarial re-check.',
  'review.noExplanation': 'no explanation given',
  'review.humanCallDismissed': ({ why }) => `The call for a human was withdrawn by the check: ${why}`,
  'review.humanLookNeeded': ({ mentions, why }) => `cc ${mentions} — a human look is needed${why}.`,
  'review.coverageBlock': ({ count, list }) => `⛔ Incomplete review: the bot did not see the changes in ${count} file(s) — ${list}. It does not approve what it has not read. Split the PR into smaller ones (or move generated files out); if a file is generated, add its glob to \`review.coverage.ignore\`.`,
  'review.requirementsOmitted': ({ count }) => `ℹ️ Not all product requirements fit the review context: ${count} were not checked.`,
  'review.deferredByPlan': ({ ref }) => `🗓️ Deferred by the plan (${ref}) — does not block this PR.`,
  'review.deferredLifted': ({ count }) => `🗓️ Notes on requirements the plan leaves to a later slice (${count}) are posted as comments and do not block the PR.`,
  'review.partialDiff': ({ count, list }) => `⚠️ The diff is too large: the bot did not see the whole patch of ${count} file(s) — ${list}. A human has to look at that part (or split the PR).`,
  'review.contextDropped': ({ what }) => `ℹ️ To fit the LLM request limit, dropped from the review context: ${what} (reuse — the reuse index, files — whole changed-file bodies); the review ran on the diff.`,
  'review.promptTooLarge': ({ kb, maxKb, command }) => `Review not done: the PR material does not fit the LLM request (${kb} KB, limit ${maxKb} KB) even without the auxiliary context. A human reviewer is needed — or split the PR. Retry: \`${command}\``,
  'review.syncApprove': ({ headRef }) =>
    `Upstream sync into a fork (branch \`${headRef}\`): the code was already reviewed upstream, the bot approves without a review. ` +
    'Conflict resolution is checked by the dev-sync-forks skill self-check.',
  'review.syncApproveSummary': 'Upstream sync into a fork — approved without a review.',
  'review.baseMerge': ({ base, approved }) =>
    `Only a merge of base \`${base}\` into the approved \`${approved}\`, no code beyond what was approved.`,
  'review.baseMergeSummary': 'Only a base merge into the approved commit.',
  'review.notDocsPr': ({ kinds }) => `Review not done: this repository reviews only documents (${kinds}), and this PR changes none of them. A human reviewer is needed.`,
  'review.llmUnavailable': ({ reason, command }) => `Review not done: the LLM is unavailable (\`${reason}\`). Retry: \`${command}\``,
  'review.llmNoResponse': 'no response',
  'review.incomplete': ({ parts, command }) => `Review incomplete: the model returned no valid result for parts ${parts}. Retry the review with \`${command}\`.`,
  // The plan merge gate and AC coverage (ac.mjs) — deterministic findings, the bot enforces them.
  'review.planGateNotInMirror': 'not in the mirror',
  'review.planGateBlock': ({ path, items, source }) =>
    `Plan merge gate: the header of \`${path}\` lists requirements that are not active in the mirror (${source}): ${items}. ` +
    'A requirement comes into force when its `req:` PR is merged (requirements/README.md, «Change rule»): merge that PR ' +
    'first, then re-run the review — or take the REQ out of the header.',
  'review.planGateException': ({ path, items, source, marker, link }) =>
    `Plan merge gate: the header of \`${path}\` lists requirements that are not active in the mirror (${source}): ${items}. ` +
    `Not blocking: the plan is marked \`${marker}\`${link ? ` (${link})` : ''} — plans/README.md, «Merge gate».`,
  'review.acMissing': ({ plan, items }) =>
    `Acceptance criteria of \`${plan}\` with no tag in this repository: ${items}. Tag the test that verifies each one ` +
    `with \`ac: ${plan}#AC-n\`, or add the AC to the e2e case's \`covers\` (plans/README.md, «Acceptance criteria»).`,
  'review.acUnknown': ({ plan, items }) => `Tags point to acceptance criteria that \`${plan}\` does not have: ${items}.`,

  'llm.timeout': ({ seconds }) => `timeout ${seconds} s`,
  'llm.network': ({ cause }) => `network: ${cause}`,
  'llm.networkUnknown': 'error',

  'card.claudePointer': ({ cardBlock, docsRepo, skillsPlugin }) =>
    'The full, always up-to-date context of this repository is in **README.md**:\n' +
    `the \`${cardBlock}\` block is kept by docs-bot from the code; below the block are human notes\n` +
    '(intent, invariants, pitfalls). **Read README.md before you start.**' +
    tail([
      docsRepo && `The architecture of the whole ecosystem lives in the ${docsRepo} repository (\`ecosystem/…\`).`,
      skillsPlugin && `Procedures and standards are the \`${skillsPlugin}\` plugin skills.`,
    ]),
  'card.guardNote':
    '<!-- Below: only unique human context (intent, invariants, pitfalls).\n' +
    '     Do not copy the "what/how" from the card above here — docs-bot keeps it from the code. -->',
  'card.cloneSkipped': ({ kb, maxKB }) =>
    `Clone skipped: the repository is ${kb} KB > the ${maxKB} KB threshold — the card was built from the GitHub API (without reading whole files from disk).`,
  'card.tooLarge': ({ files, lines, maxFiles, maxLines, cardBlock }) =>
    '🤖 **docs-bot: the change is too large for auto-documentation** ' +
    `(${files} files / ${lines} lines, threshold ${maxFiles}/${maxLines}).\n\n` +
    `Update the \`${cardBlock}\` block in README by hand (or split it into smaller PRs).`,
  'card.prBody': ({ full, merger, flags, name, cardBlock }) =>
    `# ${name}\n\nUpdated the **${full}** card (the \`${cardBlock}\` block in README), merged by @${merger}.\n` +
    'Human notes below the block and `ecosystem/v*` were not touched.\n\n' +
    `## Flags — check by hand\n${flags || '_none_'}\n`,
  'card.reconcileTooLarge': ({ full, files, lines, cardBlock }) =>
    `- **${full}**: the change is too large (${files} files / ${lines} lines) — update ${cardBlock} by hand`,
  'card.reconcileBody': ({ full, name, cardBlock }) =>
    `# ${name} — reconcile\n\nUpdated the **${full}** card (the \`${cardBlock}\` block in README).\nHuman notes below the block were not touched.\n`,

  'digest.slice.ecosystem': 'Ecosystem',
  'digest.slice.tasks': 'Tasks',
  'digest.slice.marketing': 'Marketing',
  'digest.slice.qa': 'Testing',
  'digest.platform': 'Platform',
  // Configs written for the ru locale name the fallback product in Russian: show it as Platform in English.
  'digest.productNames': ({ productNames }) => ({ Платформа: 'Platform', ...(productNames?.en || {}) }),
  'digest.stats': ({ items, prs }) => `${itemsEn(items)} from ${prs} ${pluralEn(prs, ['PR', 'PRs'])}`,
  'digest.qaStats': ({ checks, prs }) => `${checks} ${pluralEn(checks, ['check', 'checks'])} from ${prs} ${pluralEn(prs, ['PR', 'PRs'])}`,
  'digest.noChanges': 'No changes for this slice.',
  'digest.keyPoint': 'Key point',
  'digest.weekTitle': ({ from, to }) => `Week ${from}–${to}`,
  'digest.dayTitle': ({ day }) => `Digest ${day}`,
  'digest.window': ({ from, to }) => `window ${from} — ${to}`,
  'digest.inputPrs': 'Input PRs',
  'digest.moreItems': ({ hidden }) => `${itemsEn(hidden)} more and `,
  'digest.details': 'Details',
  'digest.archiveRefs': ({ more }) => `${more}PR links in the archive`,
  'digest.messagePart': ({ i, n }) => `[message ${i}/${n}]`,
  'digest.previewArchive': 'archive',
  'digest.previewTelegram': 'How it will look in Telegram',
  'digest.previewFull': 'Full version (archive)',
  'digest.noChangesWindow': ({ from, to }) => `No changes (window ${from} — ${to}).`,
  'digest.queued': ({ path, stats }) => `Report ${path}: ${stats} — queued for sending.`,
  'digest.noReport': 'No changes — no report created, the mark moved on.',
};

export const MESSAGES = { ru, en };
