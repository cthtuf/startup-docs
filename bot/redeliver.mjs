// Redelivery of App webhooks the bot did not process. GitHub does not retry a delivery by itself, and the process
// queue (kubernetes runtime, ingest.mjs) lives in memory. Here we ask GitHub to send the event once more.
//
//   GITHUB_APP_ID=… GITHUB_APP_PRIVATE_KEY=… node bot/redeliver.mjs --failed-since=2026-11-12T10:00:00Z [--dry-run]
//   GITHUB_APP_ID=… GITHUB_APP_PRIVATE_KEY=… node bot/redeliver.mjs --ids=<guid|id>,… [--dry-run]
//
// --failed-since — deliveries after this moment that have no successful attempt (the bot was down,
//                  DNS was being switched, the certificate did not match, the queue was full).
// --ids          — GUIDs from the {at:'dropped'} / {at:'dead'} log lines (that is X-GitHub-Delivery) or numeric
//                  delivery ids. GitHub saw such events as accepted (202), so their status is not checked here.
// GitHub keeps the delivery log for 3 days — older ones cannot be redelivered. GitHub only: Forgejo has no
// redelivery API, the sweep picks up what was lost (sweep.mjs, flag sweep.enabled / BOT_SWEEP).

import { pathToFileURL } from 'node:url';
import { appJwt } from './forge/github.mjs';
import { brand } from './config.mjs';

const API = 'https://api.github.com';
const ok2xx = (d) => d.status_code >= 200 && d.status_code < 300;
const ts = (d) => Date.parse(d.delivered_at);

// Attempts of one delivery share a guid; we redeliver the latest attempt.
function latestByGuid(deliveries) {
  const by = new Map();
  for (const d of deliveries) {
    const list = by.get(d.guid) || [];
    list.push(d);
    by.set(d.guid, list);
  }
  return [...by.values()].map((list) => ({
    latest: list.reduce((a, b) => (ts(b) > ts(a) ? b : a)),
    delivered: list.some(ok2xx),
    first: Math.min(...list.map(ts)),
  }));
}

export function selectFailed(deliveries, sinceMs) {
  return latestByGuid(deliveries)
    .filter((g) => !g.delivered && g.first >= sinceMs)
    .map((g) => g.latest);
}

// A numeric id may belong to an old attempt — map it to the delivery guid and take that delivery's latest attempt.
export function selectByIds(deliveries, ids) {
  const want = ids.map(String);
  const guidOf = new Map(deliveries.flatMap((d) => [[d.guid, d.guid], [String(d.id), d.guid]]));
  const guids = new Set(want.map((x) => guidOf.get(x)).filter(Boolean));
  const picked = latestByGuid(deliveries).map((g) => g.latest).filter((d) => guids.has(d.guid));
  return { picked, missing: want.filter((x) => !guidOf.has(x)) };
}

// A delivery id is a 19-digit number (≈3.8·10¹⁸), above Number.MAX_SAFE_INTEGER: JSON.parse would round it, and
// POST …/deliveries/{id}/attempts would hit someone else's id (404). So ids are turned into strings before parsing.
export function parseDeliveries(text) {
  return JSON.parse(text.replace(/"id":\s*(\d+)/g, '"id":"$1"'));
}

// Link: <https://api.github.com/app/hook/deliveries?per_page=100&cursor=…>; rel="next"
export function nextLink(link) {
  const m = /<([^>]+)>;\s*rel="next"/.exec(link || '');
  return m ? m[1] : null;
}

// The log goes from newest to oldest: no point paging past `sinceMs`.
async function listDeliveries(jwt, sinceMs, fetchImpl = fetch) {
  const out = [];
  let url = `${API}/app/hook/deliveries?per_page=100`;
  while (url) {
    const r = await fetchImpl(url, { headers: ghHeaders(jwt) });
    if (!r.ok) throw new Error(`GET ${url} -> ${r.status} ${await r.text()}`);
    const page = parseDeliveries(await r.text());
    out.push(...page);
    const oldest = page.length ? ts(page[page.length - 1]) : 0;
    url = oldest >= sinceMs ? nextLink(r.headers.get('link')) : null;
  }
  return out;
}

function ghHeaders(jwt) {
  return {
    Authorization: `Bearer ${jwt}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': brand().userAgent,
  };
}

export function parseArgs(argv, nowMs = Date.now()) {
  const val = (name) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const since = val('failed-since');
  const ids = val('ids')?.split(',').map((s) => s.trim()).filter(Boolean);
  if (!since === !ids) throw new Error('Exactly one of the flags is required: --failed-since=<ISO> or --ids=<guid|id>,…');
  const sinceMs = since ? Date.parse(since) : nowMs - 3 * 24 * 3600 * 1000;
  if (Number.isNaN(sinceMs)) throw new Error(`--failed-since: not an ISO date: ${since}`);
  return { sinceMs, ids, dryRun: argv.includes('--dry-run') };
}

async function main() {
  const { sinceMs, ids, dryRun } = parseArgs(process.argv.slice(2));
  const appId = process.env.GITHUB_APP_ID;
  const key = (process.env.GITHUB_APP_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  if (!appId || !key) throw new Error('Set GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY (the App key, same as the bot).');

  const jwt = appJwt(appId, key);
  const all = await listDeliveries(jwt, sinceMs);
  let picked;
  if (ids) {
    const r = selectByIds(all, ids);
    picked = r.picked;
    if (r.missing.length) console.warn(`not found in the log (older than 3 days or a typo): ${r.missing.join(', ')}`);
  } else {
    picked = selectFailed(all, sinceMs);
  }
  console.log(`to redeliver: ${picked.length} of ${all.length} deliveries seen`);
  for (const d of picked) {
    const line = `${d.delivered_at} ${d.event}${d.action ? `/${d.action}` : ''} status=${d.status_code} guid=${d.guid}`;
    if (dryRun) {
      console.log(`[dry-run] ${line}`);
      continue;
    }
    const r = await fetch(`${API}/app/hook/deliveries/${d.id}/attempts`, { method: 'POST', headers: ghHeaders(jwt) });
    console.log(`${r.ok ? 'ok ' : `FAIL ${r.status}`} ${line}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
