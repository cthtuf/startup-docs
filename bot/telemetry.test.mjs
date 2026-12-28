// Offline tests for telemetry.mjs — OTLP/HTTP JSON spans + logs. The exporter's fetch is stubbed; no network.
//
//   node bot/telemetry.test.mjs

import './test-env.mjs'; // template defaults, not the fork's config.local.json
import {
  parseOtlpHeaders, toKeyValues, initTelemetry, telemetryEnabled, span, currentSpan, emitLog, installConsoleBridge,
  installFetchTracing, flush, _resetTelemetry,
} from './telemetry.mjs';

let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? '✓' : '✗'} ${msg}`); if (!cond) failures++; };

// Captures what flush() sends.
function capture(status = 200) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return { ok: status < 300, status, text: async () => 'nope' };
  };
  return { calls, fetchImpl };
}
const env = (extra = {}) => ({
  OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example/otlp/',
  OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Basic%20aWQ6dG9r',
  OTEL_RESOURCE_ATTRIBUTES: 'service.version=src-1,deployment.environment=prod',
  ...extra,
});
const spansOf = (calls) => calls.find((c) => c.url.endsWith('/v1/traces'))?.body.resourceSpans[0].scopeSpans[0].spans || [];
const logsOf = (calls) => calls.find((c) => c.url.endsWith('/v1/logs'))?.body.resourceLogs[0].scopeLogs[0].logRecords || [];
const attr = (rec, key) => {
  const v = rec.attributes.find((a) => a.key === key)?.value;
  return v && (v.stringValue ?? v.intValue ?? v.boolValue ?? v.doubleValue);
};

// --- parsing ---
{
  const h = parseOtlpHeaders('Authorization=Basic%20abc==, X-Scope = t1 ,junk');
  ok(h.Authorization === 'Basic abc==' && h['X-Scope'] === 't1' && Object.keys(h).length === 2, 'parseOtlpHeaders: URL-decoded values, "=" inside a value kept, junk skipped');
  const kv = toKeyValues({ a: 'x', n: 3, f: 1.5, b: false, skip: undefined, e: '' });
  ok(JSON.stringify(kv) === JSON.stringify([
    { key: 'a', value: { stringValue: 'x' } }, { key: 'n', value: { intValue: '3' } },
    { key: 'f', value: { doubleValue: 1.5 } }, { key: 'b', value: { boolValue: false } },
  ]), 'toKeyValues: typed OTLP values, empty/undefined dropped');
}

// --- disabled: a pure pass-through ---
{
  _resetTelemetry();
  ok(initTelemetry({ env: {}, flushIntervalMs: 0 }) === false && !telemetryEnabled(), 'no endpoint → disabled');
  const r = await span('x', { a: 1 }, async (s) => { s.setAttributes({ b: 2 }).recordException(new Error('e')); return 42; });
  ok(r === 42 && currentSpan().traceId === undefined, 'disabled span: runs fn, no-op span object');
  let threw = false;
  try { await span('x', async () => { throw new Error('boom'); }); } catch (e) { threw = e.message === 'boom'; }
  ok(threw, 'disabled span: errors propagate unchanged');
  await flush(); // must not throw
}

// --- spans: nesting, error, export payload ---
{
  _resetTelemetry();
  const { calls, fetchImpl } = capture();
  initTelemetry({ env: env(), fetchImpl, flushIntervalMs: 0 });
  let inner;
  await span('root', { 'github.repo': 'acme/x' }, async (root) => {
    await span('child', async (c) => { inner = { trace: c.traceId, parentOk: true }; c.setAttributes({ n: 7 }); });
    try { await span('fails', async () => { throw new TypeError('bad thing'); }); } catch { /* expected */ }
    emitLog('warn', 'inside');
    root.setAttributes({ 'bot.outcome': 'done' });
  });
  emitLog('log', 'outside');
  await flush();
  const spans = spansOf(calls);
  const byName = Object.fromEntries(spans.map((s) => [s.name, s]));
  ok(calls.every((c) => c.url.startsWith('https://otlp.example/otlp/v1/')), 'exports to <endpoint>/v1/{traces,logs}, trailing slash trimmed');
  ok(calls.every((c) => c.headers.Authorization === 'Basic aWQ6dG9r' && c.headers['Content-Type'] === 'application/json'), 'auth header from OTEL_EXPORTER_OTLP_HEADERS');
  ok(spans.length === 3 && byName.child.parentSpanId === byName.root.spanId && byName.fails.parentSpanId === byName.root.spanId, 'children carry the root as parent');
  ok(!byName.root.parentSpanId && spans.every((s) => s.traceId === byName.root.traceId && s.traceId === inner.trace), 'one trace id across the tree');
  ok(/^[0-9a-f]{32}$/.test(byName.root.traceId) && /^[0-9a-f]{16}$/.test(byName.root.spanId), 'hex ids of OTLP width');
  ok(byName.fails.status.code === 2 && byName.fails.events[0].name === 'exception'
    && byName.fails.events[0].attributes.some((a) => a.key === 'exception.type' && a.value.stringValue === 'TypeError'), 'thrown error → status ERROR + exception event');
  ok(byName.root.status.code === 0 && attr(byName.root, 'bot.outcome') === 'done' && attr(byName.child, 'n') === '7', 'attributes set during the span are exported');
  ok(BigInt(byName.root.endTimeUnixNano) >= BigInt(byName.root.startTimeUnixNano) && byName.root.startTimeUnixNano.length >= 19, 'ns timestamps as strings');
  const res = calls[0].body.resourceSpans?.[0]?.resource || calls[0].body.resourceLogs[0].resource;
  ok(attr(res, 'service.name') === 'docs-bot' && attr(res, 'service.version') === 'src-1' && attr(res, 'deployment.environment') === 'prod', 'resource: service.name default + OTEL_RESOURCE_ATTRIBUTES');
  const logs = logsOf(calls);
  const insideLog = logs.find((l) => l.body.stringValue === 'inside');
  const outsideLog = logs.find((l) => l.body.stringValue === 'outside');
  ok(insideLog?.severityText === 'WARN' && insideLog.severityNumber === 13 && insideLog.traceId === byName.root.traceId, 'log inside a span: severity + trace correlation');
  ok(outsideLog && !outsideLog.traceId && outsideLog.severityText === 'INFO', 'log outside any span: no trace id');
  calls.length = 0;
  await flush();
  ok(calls.length === 0, 'flush with empty buffers sends nothing');
}

// --- console bridge + fetch tracing ---
{
  _resetTelemetry();
  const { calls, fetchImpl } = capture();
  initTelemetry({ env: env(), fetchImpl, flushIntervalMs: 0 });
  const printed = [];
  const fakeConsole = { log: (...a) => printed.push(a.join(' ')), info() {}, warn() {}, error: (...a) => printed.push(a.join(' ')) };
  installConsoleBridge(fakeConsole);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u) => ({ status: String(u).includes('boom') ? 502 : 404 });
  installFetchTracing();
  await fetch('https://api.github.com/outside-trace'); // no active span → no client span
  await span('root', async () => {
    fakeConsole.log('hello %s', 'world');
    fakeConsole.error('failed:', new Error('kaput'));
    await fetch('https://api.github.com/repos/acme/x/pulls/1?token=secret');
    await fetch('https://llm.example/boom', { method: 'post' });
  });
  globalThis.fetch = realFetch;
  await flush();
  const spans = spansOf(calls);
  const logs = logsOf(calls);
  ok(printed[0] === 'hello %s world', 'console bridge passes the original args through untouched');
  ok(logs.some((l) => l.body.stringValue === 'hello world' && l.severityText === 'INFO'), 'console.log → INFO record (util.format applied)');
  ok(logs.some((l) => l.severityText === 'ERROR' && /kaput/.test(l.body.stringValue) && /at /.test(l.body.stringValue)), 'console.error(err) → ERROR record with the stack');
  const gh = spans.find((s) => s.name === 'GET api.github.com');
  const llm = spans.find((s) => s.name === 'POST llm.example');
  ok(spans.filter((s) => s.kind === 3).length === 2, 'only calls inside a trace become CLIENT spans');
  ok(attr(gh, 'url.path') === '/repos/acme/x/pulls/1' && !JSON.stringify(gh).includes('secret'), 'client span records the path, never the query string');
  ok(attr(gh, 'http.response.status_code') === '404' && gh.status.code === 0, '4xx = a normal answer (status unset)');
  ok(llm.status.code === 2 && attr(llm, 'http.request.method') === 'POST', '5xx = span error; method upper-cased');
}

// --- export failure never throws ---
{
  _resetTelemetry();
  const { fetchImpl } = capture(500);
  initTelemetry({ env: env(), fetchImpl, flushIntervalMs: 0 });
  await span('x', async () => {});
  let threw = false;
  try { await flush(); } catch { threw = true; }
  ok(!threw, 'exporter 5xx → reported, not thrown');
  _resetTelemetry();
  initTelemetry({ env: env(), fetchImpl: async () => { throw new Error('ECONNRESET'); }, flushIntervalMs: 0 });
  await span('x', async () => {});
  threw = false;
  try { await flush(); } catch { threw = true; }
  ok(!threw, 'exporter network error → reported, not thrown');
}

{
  _resetTelemetry();
  const { calls, fetchImpl } = capture();
  initTelemetry({
    env: env(), fetchImpl, flushIntervalMs: 0,
    reviewMetrics: () => ({ total: 2, rate_limited: 1, llm_balance: 1, authors: [{ author: 'pr-author', approved: 2, changes_requested: 0, started: 1000 }], counters: {
      other: 4, rate_limit: 8, APPROVED: 6, CHANGES_REQUESTED: 3, secret_control: 'secret-value',
    } }),
  });
  await flush();
  const metrics = calls[0].body.resourceMetrics[0].scopeMetrics[0].metrics;
  ok(calls[0].url.endsWith('/v1/metrics') && metrics.length === 3, 'exports review families even without spans or logs');
  ok(metrics[0].sum.dataPoints.map((p) => p.asInt).join(',') === '8,4', '403 metrics split by reason');
  ok(metrics[1].sum.dataPoints.map((p) => p.asInt).join(',') === '6,3', 'published metrics split by verdict');
  ok(metrics[2].gauge.dataPoints.map((p) => p.asInt).join(',') === '2,1,1', 'unique queue gauge separates GitHub and LiteLLM delays');
  ok(metrics[2].gauge.dataPoints.every((p) => attr(p, 'environment') === 'prod'), 'environment is a Prometheus point label');
  const authorResource = calls[0].body.resourceMetrics[1];
  const authorPoints = authorResource.scopeMetrics[0].metrics[0].sum.dataPoints;
  ok(authorPoints.map((point) => point.asInt).join(',') === '2,0' &&
    authorPoints.every((point) => attr(point, 'author') === 'pr-author' && point.startTimeUnixNano === '1000000000'),
  'author metrics include both verdicts and a stable initial timestamp');
  ok(attr(authorResource.resource, 'service.version') === undefined, 'author counters keep the same series after an image rollout');
  // ac: docs-bot-latest-head#AC-11
  ok(!JSON.stringify(metrics).includes('secret-value'), 'metrics use an allowlist of counters and labels');
}

_resetTelemetry();
if (failures) {
  console.error(`\nFAIL — ${failures} telemetry check(s)`);
  process.exit(1);
}
console.log('\nPASS — telemetry');
