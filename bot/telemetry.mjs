// Zero-dep telemetry for the doc-bot: spans (Tempo) + logs (Loki) as OTLP/HTTP JSON, sent straight to the
// Grafana Cloud OTLP gateway — no SDK, no collector (the bot may run serverless, outside any cluster collector).
//
// Standard env (the same names an OTel SDK reads, so a future SDK swap needs no infra change):
//   OTEL_EXPORTER_OTLP_ENDPOINT  https://otlp-gateway-<region>.grafana.net/otlp   (unset → everything is a no-op)
//   OTEL_EXPORTER_OTLP_HEADERS   Authorization=Basic <base64(instanceId:token)>
//   OTEL_SERVICE_NAME            default brand.userAgent from config (docs-bot)
//   OTEL_RESOURCE_ATTRIBUTES     e.g. service.version=src-…,deployment.environment=prod
//
// The current span lives in AsyncLocalStorage, so nesting follows the await chain without passing context
// around. Two bridges reuse what already exists instead of re-instrumenting every call site: console.* →
// OTLP log records (stamped with the current trace/span id), and global fetch → one client span per HTTP
// call (GitHub, LiteLLM). Spans and logs are BUFFERED and sent by flush(): the server awaits it before
// answering the queue trigger, because a serverless container is frozen right after the response. A
// periodic flush ships logs of a run that is later killed by execution_timeout (its open spans are lost).
// Telemetry never fails the work: export errors go to the raw console, exceptions are swallowed.

import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import { format } from 'node:util';
import { brand } from './config.mjs';

const MAX_BUFFER = 5000; // records of each kind held between flushes; overflow is dropped and counted
const MAX_LOG_CHARS = 16000;
const MAX_ATTR_CHARS = 4000;
const SCOPE = { name: brand().userAgent };

const als = new AsyncLocalStorage();
const nativeFetch = globalThis.fetch;
const rawConsole = { log: console.log.bind(console), warn: console.warn.bind(console), error: console.error.bind(console) };

let exporter = null; // { endpoint, headers, resource, fetchImpl }
let spanBuf = [];
let logBuf = [];
let dropped = 0;

// "k1=v1,k2=v2" with URL-encoded values (OTel spec) → object. A value may itself contain '='.
export function parseOtlpHeaders(s) {
  const out = {};
  for (const part of String(s || '').split(',')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    let v = part.slice(i + 1).trim();
    try { v = decodeURIComponent(v); } catch { /* keep raw */ }
    if (k) out[k] = v;
  }
  return out;
}

function anyValue(v) {
  if (typeof v === 'boolean') return { boolValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  return { stringValue: String(v).slice(0, MAX_ATTR_CHARS) };
}
export function toKeyValues(obj) {
  return Object.entries(obj || {})
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([key, v]) => ({ key, value: anyValue(v) }));
}

// Wall-clock nanoseconds as a decimal string (OTLP JSON encodes 64-bit ints as strings). Built from two
// float-safe halves: microseconds of the origin (< 2^53) and the monotonic offset in ns.
function nowNs() {
  const originUs = BigInt(Math.round(performance.timeOrigin * 1000));
  return String(originUs * 1000n + BigInt(Math.round(performance.now() * 1e6)));
}
const hexId = (bytes) => crypto.randomBytes(bytes).toString('hex');

function push(buf, rec) {
  if (buf.length >= MAX_BUFFER) { dropped++; return; }
  buf.push(rec);
}

class Span {
  constructor(name, attributes, parent) {
    this.traceId = parent?.traceId || hexId(16);
    this.spanId = hexId(8);
    this.parentSpanId = parent?.spanId;
    this.name = name;
    this.kind = 1; // INTERNAL
    this.start = nowNs();
    this.attributes = { ...(attributes || {}) };
    this.events = [];
    this.status = { code: 0 };
  }
  setAttributes(a) { Object.assign(this.attributes, a || {}); return this; }
  setError(message) { this.status = { code: 2, message: String(message || '').slice(0, MAX_ATTR_CHARS) }; return this; }
  recordException(e) {
    this.events.push({
      timeUnixNano: nowNs(),
      name: 'exception',
      attributes: toKeyValues({
        'exception.type': e?.name || 'Error',
        'exception.message': String(e?.message ?? e),
        'exception.stacktrace': e?.stack ? String(e.stack) : undefined,
      }),
    });
    return this.setError(e?.message ?? e);
  }
  end() {
    if (!exporter) return;
    push(spanBuf, {
      traceId: this.traceId,
      spanId: this.spanId,
      ...(this.parentSpanId ? { parentSpanId: this.parentSpanId } : {}),
      name: this.name,
      kind: this.kind,
      startTimeUnixNano: this.start,
      endTimeUnixNano: nowNs(),
      attributes: toKeyValues(this.attributes),
      events: this.events,
      status: this.status,
    });
  }
}

const NOOP_SPAN = {
  traceId: undefined, spanId: undefined,
  setAttributes() { return this; }, setError() { return this; }, recordException() { return this; },
};

export function initTelemetry({ env = process.env, fetchImpl = nativeFetch, flushIntervalMs = 10000, reviewMetrics = null, reviewMetricsPrefix = 'doc_bot' } = {}) {
  const endpoint = String(env.OTEL_EXPORTER_OTLP_ENDPOINT || '').trim().replace(/\/+$/, '');
  if (!endpoint) { exporter = null; return false; }
  exporter = {
    endpoint,
    headers: parseOtlpHeaders(env.OTEL_EXPORTER_OTLP_HEADERS),
    fetchImpl,
    reviewMetrics,
    reviewMetricsPrefix,
    environment: parseOtlpHeaders(env.OTEL_RESOURCE_ATTRIBUTES)['deployment.environment'] || 'unknown',
    resource: {
      attributes: toKeyValues({
        ...parseOtlpHeaders(env.OTEL_RESOURCE_ATTRIBUTES), // same k=v,k=v grammar
        'service.name': env.OTEL_SERVICE_NAME || brand().userAgent,
      }),
    },
  };
  // unref: never keeps the process alive; timers are paused while the serverless container is frozen anyway.
  if (flushIntervalMs > 0) setInterval(() => { flush().catch(() => {}); }, flushIntervalMs).unref();
  return true;
}
export const telemetryEnabled = () => !!exporter;
export const currentSpan = () => als.getStore() || NOOP_SPAN;

// Run fn inside a child span of the current one (or a new trace). A throw marks the span as error and is
// rethrown unchanged — instrumentation never alters control flow.
export async function span(name, attributes, fn) {
  if (typeof attributes === 'function') { fn = attributes; attributes = {}; }
  if (!exporter) return fn(NOOP_SPAN);
  const s = new Span(name, attributes, als.getStore());
  return als.run(s, async () => {
    try {
      return await fn(s);
    } catch (e) {
      s.recordException(e);
      throw e;
    } finally {
      s.end();
    }
  });
}

const SEVERITY = { log: [9, 'INFO'], info: [9, 'INFO'], warn: [13, 'WARN'], error: [17, 'ERROR'] };

export function emitLog(level, body, attributes) {
  if (!exporter) return;
  const [severityNumber, severityText] = SEVERITY[level] || SEVERITY.log;
  const s = als.getStore();
  const t = nowNs();
  push(logBuf, {
    timeUnixNano: t,
    observedTimeUnixNano: t,
    severityNumber,
    severityText,
    body: { stringValue: String(body).slice(0, MAX_LOG_CHARS) },
    attributes: toKeyValues(attributes),
    ...(s ? { traceId: s.traceId, spanId: s.spanId } : {}),
  });
}

// Mirror console.* into OTLP logs. The original output (→ YC Logging) is untouched.
export function installConsoleBridge(c = console) {
  for (const level of Object.keys(SEVERITY)) {
    const orig = c[level].bind(c);
    c[level] = (...args) => {
      orig(...args);
      try { emitLog(level, format(...args)); } catch { /* never break logging */ }
    };
  }
}

// One CLIENT span per outbound HTTP call made inside a trace. Only the path is recorded — never the query
// string or headers (tokens). 5xx / network error = span error; 4xx is a normal answer here (404 = "absent",
// 422 = "claim held") and stays visible through http.response.status_code. For a streamed LLM reply the span
// ends at the response headers; llm.chat covers the full body.
export function installFetchTracing() {
  const orig = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    if (!exporter || !als.getStore()) return orig(input, init);
    let url;
    try { url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url); } catch { return orig(input, init); }
    const method = String(init?.method || input?.method || 'GET').toUpperCase();
    return span(`${method} ${url.host}`, { 'http.request.method': method, 'server.address': url.host, 'url.path': url.pathname }, async (s) => {
      s.kind = 3; // CLIENT
      const r = await orig(input, init);
      s.setAttributes({ 'http.response.status_code': r.status });
      if (r.status >= 500) s.setError(`HTTP ${r.status}`);
      return r;
    });
  };
}

export function reviewOtlpMetrics({ total, rate_limited, llm_balance, counters, authors = [] }, environment, prefix, time = nowNs()) {
  const point = (labels, value) => ({
    attributes: toKeyValues({ environment, ...labels }), asInt: String(value ?? 0), timeUnixNano: time,
  });
  const counter = (name, label, values) => ({
    name,
    sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints: values.map((v) => point({ [label]: v }, counters[v])) },
  });
  const metrics = [
    counter(`${prefix}_github_http_403_total`, 'reason', ['rate_limit', 'other']),
    counter(`${prefix}_review_verdicts_total`, 'verdict', ['APPROVED', 'CHANGES_REQUESTED']),
    {
      name: `${prefix}_review_queue_prs`,
      gauge: { dataPoints: [
        point({ state: 'total' }, total),
        point({ state: 'rate_limited' }, rate_limited),
        point({ state: 'llm_balance' }, llm_balance),
      ] },
    },
  ];
  if (authors.length) {
    metrics.push({
      name: `${prefix}_review_verdicts_by_author_total`,
      sum: {
        aggregationTemporality: 2, isMonotonic: true,
        dataPoints: authors.flatMap(({ author, approved, changes_requested, started }) => [
          { ...point({ author, verdict: 'APPROVED' }, approved), startTimeUnixNano: String(BigInt(started) * 1_000_000n) },
          { ...point({ author, verdict: 'CHANGES_REQUESTED' }, changes_requested), startTimeUnixNano: String(BigInt(started) * 1_000_000n) },
        ]),
      },
    });
  }
  return metrics;
}

// Send everything buffered. Bounded by timeoutMs; failures are reported to the RAW console (not bridged,
// so a broken exporter cannot feed itself) and the batch is dropped — at-most-once by design.
export async function flush({ timeoutMs = 3000 } = {}) {
  if (!exporter) return;
  if (dropped) {
    const n = dropped;
    dropped = 0;
    emitLog('warn', `telemetry: dropped ${n} records (buffer full)`);
  }
  const spans = spanBuf; const logs = logBuf;
  spanBuf = []; logBuf = [];
  const { endpoint, headers, resource, fetchImpl, reviewMetrics, reviewMetricsPrefix, environment } = exporter;
  let metrics;
  if (reviewMetrics) {
    try { metrics = reviewOtlpMetrics(reviewMetrics(), environment, reviewMetricsPrefix); }
    catch { rawConsole.warn('telemetry: review queue metrics unavailable'); }
  }
  if (!spans.length && !logs.length && !metrics) return;
  const signal = AbortSignal.timeout(timeoutMs);
  const post = async (path, body) => {
    const r = await fetchImpl(`${endpoint}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal,
    });
    if (!r.ok) throw new Error(`${path} -> ${r.status}`);
  };
  const jobs = [];
  if (spans.length) jobs.push(post('/v1/traces', { resourceSpans: [{ resource, scopeSpans: [{ scope: SCOPE, spans }] }] }));
  if (metrics) {
    const byAuthor = metrics.find((metric) => metric.name === `${reviewMetricsPrefix}_review_verdicts_by_author_total`);
    const resourceMetrics = [{ resource, scopeMetrics: [{ scope: SCOPE, metrics: metrics.filter((metric) => metric !== byAuthor) }] }];
    if (byAuthor) {
      // Preserve a single counter series per author and verdict across image rollouts.
      const stableResource = { attributes: resource.attributes.filter(({ key }) => key !== 'service.version') };
      resourceMetrics.push({ resource: stableResource, scopeMetrics: [{ scope: SCOPE, metrics: [byAuthor] }] });
    }
    jobs.push(post('/v1/metrics', { resourceMetrics }));
  }
  if (logs.length) jobs.push(post('/v1/logs', { resourceLogs: [{ resource, scopeLogs: [{ scope: SCOPE, logRecords: logs }] }] }));
  for (const res of await Promise.allSettled(jobs)) {
    if (res.status === 'rejected') rawConsole.error(`telemetry: export failed — ${res.reason?.message || res.reason}`);
  }
}

// Test hook: drop exporter + buffers.
export function _resetTelemetry() { exporter = null; spanBuf = []; logBuf = []; dropped = 0; }
