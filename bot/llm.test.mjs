// Unit tests for makeLlm's streaming reassembly + request timeout (core.mjs) — NO network (fetch is mocked).
//
//   node bot/llm.test.mjs
//
// Proves the streaming path (used by review) reassembles SSE deltas ACROSS chunk boundaries, ignores
// [DONE]/keepalives, still supports the non-stream path (card-gen), surfaces !ok, and bounds the whole
// request with the AbortController timeout (the fix for UND_ERR_HEADERS_TIMEOUT on long reasoning reviews).

import './test-env.mjs'; // template defaults, not the fork's config.local.json
import { makeLlm, LlmError } from './core.mjs';

let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? '✓' : '✗'} ${msg}`); if (!cond) failures++; };

const enc = new TextEncoder();
const delta = (c) => `data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`;
// Emit an arbitrary list of string chunks as a ReadableStream (bytes exactly as split).
const streamOf = (chunks) => {
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(enc.encode(chunks[i++]));
      else controller.close();
    },
  });
};
// Cut a string into fixed-size pieces to FORCE splits mid-frame (proves cross-chunk buffering).
const everyN = (s, n) => { const out = []; for (let i = 0; i < s.length; i += n) out.push(s.slice(i, i + n)); return out; };

const realFetch = global.fetch;
const withFetch = async (impl, fn) => { global.fetch = impl; try { return await fn(); } finally { global.fetch = realFetch; } };

// 1) Streaming reassembles content from deltas split at 5-char boundaries, ignoring [DONE].
await withFetch(
  async () => ({ ok: true, body: streamOf(everyN(delta('AB') + delta(' C') + 'data: [DONE]\n\n', 5)) }),
  async () => {
    const llm = makeLlm({ base: 'http://x/v1', key: 'k', model: 'm', stream: true });
    const out = await llm('sys', 'user');
    ok(out === 'AB C', `stream reassembles across chunk boundaries (got ${JSON.stringify(out)})`);
  },
);

// 2) Streaming with no content deltas → '{}' fallback (never returns empty string to JSON.parse).
await withFetch(
  async () => ({ ok: true, body: streamOf([': keepalive\n\n', 'data: [DONE]\n\n']) }),
  async () => {
    const out = await makeLlm({ base: 'http://x/v1', key: 'k', model: 'm', stream: true })('s', 'u');
    ok(out === '{}', `empty stream → '{}' fallback (got ${JSON.stringify(out)})`);
  },
);

// 3) Non-stream path (card-gen) still returns message.content.
await withFetch(
  async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '{"x":1}' } }] }) }),
  async () => {
    const out = await makeLlm({ base: 'http://x/v1', key: 'k', model: 'm' })('s', 'u');
    ok(out === '{"x":1}', `non-stream path returns content (got ${JSON.stringify(out)})`);
  },
);

// 4) Non-ok response surfaces status + body.
await withFetch(
  async () => ({ ok: false, status: 503, text: async () => 'overloaded' }),
  async () => {
    let err;
    try { await makeLlm({ base: 'http://x/v1', key: 'k', model: 'm' })('s', 'u'); } catch (e) { err = e; }
    ok(err && /503/.test(err.message) && /overloaded/.test(err.message), `!ok throws with status+body (got ${err && err.message})`);
  },
);

// 5) timeoutMs bounds the whole request: fetch that hangs until the signal aborts → makeLlm throws.
await withFetch(
  (url, opts) => new Promise((_, reject) => {
    opts.signal.addEventListener('abort', () => reject(opts.signal.reason ?? new Error('aborted')));
  }),
  async () => {
    const t0 = Date.now();
    let err;
    try { await makeLlm({ base: 'http://x/v1', key: 'k', model: 'm', stream: true, timeoutMs: 30 })('s', 'u'); } catch (e) { err = e; }
    ok(!!err, `hanging request is aborted by timeoutMs (threw: ${!!err})`);
    ok(Date.now() - t0 < 2000, `abort fires promptly, not after undici's 300s default`);
  },
);

// 6) Typed errors: 402 → terminal LlmError with a short reason; 503 / 429 → transient; timeout → transient.
for (const [status, terminal] of [[401, true], [402, true], [403, true], [429, false], [500, false], [503, false]]) {
  await withFetch(
    async () => ({ ok: false, status, text: async () => JSON.stringify({ error: { message: `litellm.APIError: APIError: DeepseekException - Insufficient Balance. Received Model Group=deepseek-v4-pro` } }) }),
    async () => {
      let err;
      try { await makeLlm({ base: 'http://x/v1', key: 'k', model: 'm', stream: true })('s', 'u'); } catch (e) { err = e; }
      ok(err instanceof LlmError && err.status === status && err.terminal === terminal && err.message.startsWith(`LLM -> ${status} `),
        `${status} → LlmError terminal=${terminal}, message keeps «LLM -> ${status}» for the Loki alert`);
      if (status === 402) ok(err?.reason === '402 Insufficient Balance', `402 reason is short (got ${err?.reason})`);
    },
  );
}
await withFetch(
  (url, opts) => new Promise((_, reject) => {
    opts.signal.addEventListener('abort', () => reject(opts.signal.reason ?? new Error('aborted')));
  }),
  async () => {
    let err;
    try { await makeLlm({ base: 'http://x/v1', key: 'k', model: 'm', timeoutMs: 20 })('s', 'u'); } catch (e) { err = e; }
    ok(err instanceof LlmError && !err.terminal && /timeout/.test(err.reason), `timeout → transient LlmError (reason ${err?.reason})`);
  },
);
await withFetch(
  async () => { throw new TypeError('fetch failed'); },
  async () => {
    let err;
    try { await makeLlm({ base: 'http://x/v1', key: 'k', model: 'm' })('s', 'u'); } catch (e) { err = e; }
    ok(err instanceof LlmError && !err.terminal, 'network failure → transient LlmError');
  },
);

console.log(failures ? `\nFAIL — ${failures} assertion(s)` : '\nPASS — makeLlm streaming + timeout');
process.exit(failures ? 1 : 0);
