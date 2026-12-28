// Unit tests for makeLlm's streaming reassembly + request timeout (core.mjs) — NO network (fetch is mocked).
//
//   node bot/llm.test.mjs
//
// Proves the streaming path (used by review) reassembles SSE deltas ACROSS chunk boundaries, ignores
// [DONE]/keepalives, still supports the non-stream path (card-gen), surfaces !ok, and bounds the whole
// request with the AbortController timeout (the fix for UND_ERR_HEADERS_TIMEOUT on long reasoning reviews).

import './test-env.mjs'; // template defaults, not the fork's config.local.json
import { makeLlm, LlmError, isLlmBalanceError } from './core.mjs';

import { withReviewSignal } from './review-execution.mjs';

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

// ac: docs-bot-latest-head#AC-4
{
  const controller = new AbortController();
  const reason = new Error('Review superseded');
  let fetches = 0;
  await withFetch(
    (_url, { signal }) => new Promise((_resolve, reject) => {
      fetches++;
      controller.abort(reason);
      reject(signal.reason);
    }),
    async () => {
      const client = makeLlm({ base: 'http://x/v1', key: 'k', model: 'm' });
      const failure = await withReviewSignal(controller.signal, () => client('s', 'u').catch((e) => e));
      const denied = await withReviewSignal(controller.signal, () => client('s', 'u').catch((e) => e));
      ok(failure === reason && denied === reason && fetches === 1, 'superseding aborts a provider request and prevents the next one');
    },
  );
}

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
for (const [status, text, expected] of [
  [402, 'Insufficient Balance', true],
  [402, '{"error":{"message":"DeepseekException - Insufficient Balance. Received Model Group=review"}}', true],
  [402, '{"error":{"message":"Virtual key budget exceeded"}}', false],
  [402, 'BudgetExceededError: Insufficient Balance', false],
  [403, 'Insufficient Balance', false],
]) {
  await withFetch(async () => ({ ok: false, status, text: async () => text }), async () => {
    try {
      await makeLlm({ base: 'http://x/v1', key: 'test', model: 'm' })('s', 'u');
      ok(false, 'the HTTP error must propagate');
    } catch (error) {
      ok(isLlmBalanceError(error) === expected, `only confirmed balance refusals are deferred (${status}, ${expected})`);
    }
  });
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

// 6) llm.chat: streamed tool_calls are assembled from their deltas (by index), reasoning kept; tools sent, no JSON mode.
{
  const frame = (d) => `data: ${JSON.stringify({ choices: [{ delta: d }] })}\n\n`;
  let sent = null;
  await withFetch(
    async (_u, init) => {
      sent = JSON.parse(init.body);
      return { ok: true, body: streamOf(everyN(
        frame({ reasoning_content: 'hm' }) +
        frame({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'get_req', arguments: '{"id":' } }] }) +
        frame({ tool_calls: [{ index: 1, id: 'c2', function: { name: 'grep', arguments: '{"text":"x"}' } }] }) +
        frame({ tool_calls: [{ index: 0, function: { name: 'uirement', arguments: '"REQ-1"}' } }] }) + 'data: [DONE]\n\n', 7)) };
    },
    async () => {
      const llm = makeLlm({ base: 'http://x/v1', key: 'k', model: 'm', stream: true });
      const msg = await llm.chat([{ role: 'user', content: 'u' }], { tools: [{ type: 'function', function: { name: 'get_requirement' } }], json: false });
      ok(msg.tool_calls.length === 2 && msg.tool_calls[0].function.name === 'get_requirement' && msg.tool_calls[0].function.arguments === '{"id":"REQ-1"}' && msg.tool_calls[1].id === 'c2',
        'chat: streamed tool_calls assembled by index across frames');
      ok(msg.reasoning_content === 'hm' && msg.content === '', 'chat: reasoning kept apart from the content');
      ok(Array.isArray(sent.tools) && !sent.response_format, 'chat: tools sent, no response_format in a tool round');
    },
  );
  await withFetch(
    async (_u, init) => { sent = JSON.parse(init.body); return { ok: true, json: async () => ({ choices: [{ message: { content: '{"a":1}' } }] }) }; },
    async () => {
      const msg = await makeLlm({ base: 'http://x/v1', key: 'k', model: 'm' }).chat([{ role: 'user', content: 'u' }]);
      ok(msg.content === '{"a":1}' && sent.response_format?.type === 'json_object' && !sent.tools, 'chat: non-stream, JSON mode by default');
    },
  );
}

console.log(failures ? `\nFAIL — ${failures} assertion(s)` : '\nPASS — makeLlm streaming + timeout');
process.exit(failures ? 1 : 0);
