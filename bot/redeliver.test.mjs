// Offline tests for redeliver.mjs — choosing which App webhook deliveries to redeliver. No network.
//
//   node bot/redeliver.test.mjs

import './test-env.mjs'; // template defaults, not the fork's config.local.json
import { selectFailed, selectByIds, nextLink, parseArgs, parseDeliveries } from './redeliver.mjs';

let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? '✓' : '✗'} ${msg}`); if (!cond) failures++; };

const d = (id, guid, at, status_code, event = 'push') => ({ id, guid, delivered_at: at, status_code, event });
const since = Date.parse('2026-11-12T10:00:00Z');
const log = [
  d(1, 'old-fail', '2026-11-12T09:59:00Z', 502),        // before the window
  d(2, 'fail', '2026-11-12T10:01:00Z', 0),              // TLS handshake failed — status 0
  d(3, 'fail-then-ok', '2026-11-12T10:02:00Z', 503),
  d(4, 'fail-then-ok', '2026-11-12T10:20:00Z', 202),    // already redelivered successfully
  d(5, 'ok', '2026-11-12T10:03:00Z', 202),
  d(6, 'twice-failed', '2026-11-12T10:04:00Z', 502),
  d(7, 'twice-failed', '2026-11-12T10:30:00Z', 401),
];

{
  const picked = selectFailed(log, since);
  ok(picked.map((x) => x.id).sort().join() === '2,7', 'failed-since: only deliveries with no 2xx attempt, inside the window');
  ok(picked.find((x) => x.guid === 'twice-failed').id === 7, 'failed-since: the latest attempt of a delivery is redelivered');
}

{
  const r = selectByIds(log, ['ok', '6', 'nope']);
  ok(r.picked.map((x) => x.id).sort().join() === '5,7', 'ids: GUID matches regardless of status (dropped jobs were 202); numeric id maps to its delivery\'s latest attempt');
  ok(r.missing.join() === 'nope', 'ids: unknown ids reported as missing');
}

{
  // A real id from an App delivery log: above 2^53, JSON.parse would give 3854690807277690900.
  const raw = '[{"id":3854690807277690880,"guid":"g","delivered_at":"2026-11-18T05:00:00Z","status_code":500,"installation_id":75,"repository_id":9007199254740993}]';
  const [x] = parseDeliveries(raw);
  ok(x.id === '3854690807277690880', 'parseDeliveries: a 19-digit delivery id survives byte-exact (as a string)');
  ok(x.installation_id === 75 && x.status_code === 500, 'parseDeliveries: only the "id" key is stringified');
  ok(selectByIds([x], ['3854690807277690880']).picked.length === 1, 'ids: a big numeric id from the UI matches');
}

ok(nextLink('<https://api.github.com/app/hook/deliveries?per_page=100&cursor=v1_9>; rel="next", <x>; rel="prev"') === 'https://api.github.com/app/hook/deliveries?per_page=100&cursor=v1_9', 'nextLink: picks rel=next');
ok(nextLink(null) === null && nextLink('<x>; rel="prev"') === null, 'nextLink: no next → null');

{
  const now = Date.parse('2026-11-12T12:00:00Z');
  const a = parseArgs(['--failed-since=2026-11-12T10:00:00Z', '--dry-run'], now);
  ok(a.sinceMs === since && !a.ids && a.dryRun, 'parseArgs: --failed-since + --dry-run');
  const b = parseArgs(['--ids=a, b,,c'], now);
  ok(b.ids.join() === 'a,b,c' && b.sinceMs === now - 3 * 24 * 3600 * 1000 && !b.dryRun, 'parseArgs: --ids splits/trims, window = the 3-day delivery log');
  const throws = (argv) => { try { parseArgs(argv, now); return false; } catch { return true; } };
  ok(throws([]) && throws(['--ids=a', '--failed-since=2026-11-12T10:00:00Z']), 'parseArgs: exactly one of --failed-since / --ids');
  ok(throws(['--failed-since=yesterday']), 'parseArgs: a non-ISO date is rejected');
}

if (failures) {
  console.error(`\nFAIL — ${failures} redeliver check(s)`);
  process.exit(1);
}
console.log('\nPASS — redeliver');
