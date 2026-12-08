// docs-bot — sends the digest to Telegram (the notify job in digest.yml; the runner must reach
// api.telegram.org). Takes the pending queue from doc-bot/state, sends each slice to its own topic
// of the supergroup and marks what was sent. On failure the report stays in the queue, the next run sends it.
//
// env: GH_TOKEN, TELEGRAM_BOT_TOKEN, DIGEST_TG_CHAT_ID, DIGEST_TG_TOPIC_{ECOSYSTEM,TASKS,MARKETING,QA}
//      (Actions variables; one topic may take several slices).

import { CONFIG } from './config.mjs';
import { pathToFileURL } from 'node:url';
import { createForge } from './forge/index.mjs';
import { slicesFor, sliceLimits, normalizeState, markSent, sliceBlocks, chunkBlocks, resolveTelegram } from './digest-core.mjs';

const cfg = CONFIG; // config.json + config.local.json (config.mjs)
const dc = cfg.digest;
const { tg, missing } = resolveTelegram(process.env, dc.telegram);
const forge = createForge();
const token = process.env.GH_TOKEN;
const botToken = process.env.TELEGRAM_BOT_TOKEN;
const statePath = `${dc.archiveDir}/state.json`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// sendMessage that honours 429: Telegram says how long to wait (retry_after).
export async function sendMessage({ chatId, threadId, html }, { attempts = 3, fetchImpl = fetch } = {}) {
  for (let i = 1; i <= attempts; i++) {
    const r = await fetchImpl(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        text: html,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      }),
    });
    const body = await r.json().catch(() => ({}));
    if (body.ok) return;
    const wait = body.parameters?.retry_after;
    if (r.status === 429 && wait && i < attempts) {
      await sleep(Math.min(wait, 60) * 1000);
      continue;
    }
    throw new Error(`telegram sendMessage -> ${r.status} ${body.description || ''}`);
  }
}

const archiveUrl = (entry) => forge.webUrl('blob', cfg.stateRepo, cfg.stateBranch, entry.path.replace(/\.json$/, '.md'));

// progress.sent grows as topics are sent — after a failure midway we know what already went out.
// A slice missing from the report (built before the slice existed) counts as sent, otherwise the report never leaves the queue.
async function sendReport(progress, report) {
  for (const slice of slicesFor(report.period)) {
    if (progress.sent.includes(slice)) continue;
    if (!report.slices[slice]) {
      progress.sent.push(slice);
      continue;
    }
    const blocks = sliceBlocks(report, slice, { archiveUrl: archiveUrl(progress), ...sliceLimits(tg, report.period, slice) });
    for (const html of chunkBlocks(blocks, tg.messageLimit)) {
      await sendMessage({ chatId: tg.chatId, threadId: tg.topics[slice], html });
    }
    progress.sent.push(slice);
  }
}

// Reports go strictly in order: the next one is not sent until the current one has gone out.
async function sendPending(state) {
  let next = state;
  for (const entry of state.pending) {
    const raw = await forge.fileContent(token, cfg.stateRepo, entry.path, cfg.stateBranch);
    if (!raw) {
      // The report file is gone (deleted by hand) — otherwise the entry would lock the queue forever.
      console.warn(`digest-notify: no ${entry.path} — removed from the queue`);
      next = { ...next, pending: next.pending.filter((p) => p.path !== entry.path) };
      continue;
    }
    const report = JSON.parse(raw);
    const progress = { ...entry, sent: [...entry.sent] };
    let failure = null;
    try {
      await sendReport(progress, report);
      console.log(`digest-notify: sent ${entry.path}`);
    } catch (e) {
      failure = e;
    }
    for (const slice of progress.sent) next = markSent(next, entry, slice);
    if (failure) return { state: next, failure };
  }
  return { state: next, failure: null };
}

async function main() {
  const unset = [...(botToken ? [] : ['TELEGRAM_BOT_TOKEN']), ...missing];
  if (unset.length) throw new Error(`digest-notify: not set: ${unset.join(', ')}`);
  const raw = await forge.fileContent(token, cfg.stateRepo, statePath, cfg.stateBranch);
  const state = normalizeState(raw ? JSON.parse(raw) : null);
  if (!state.pending.length) return console.log('digest-notify: queue is empty');
  const res = await sendPending(state);
  // Progress is written on failure too — topics already sent are not duplicated on retry.
  await forge.putFile(token, cfg.stateRepo, cfg.stateBranch, statePath, `${JSON.stringify(res.state, null, 2)}\n`, 'digest: sent [skip ci]');
  if (res.failure) throw res.failure;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await main();
