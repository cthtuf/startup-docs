// Reviewer tools (tools.mjs): the executor over requirements + a checkout, and the bounded tool loop.
//
//   node bot/tools.test.mjs
import './test-env.mjs';
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTool, reviewWithTools, requirementsIndexSection, fetchedSection, TOOL_DEFS, extractJsonObject } from './tools.mjs';

let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? '✓' : '✗'} ${msg}`); if (!cond) failures++; };

const reqs = [
  { id: 'REQ-12', title: 'Deterministic calculation', domain: 'Calculation', body: '**MUST:** numbers by code, not by an LLM.', meta: { surfaces: ['calc_form'] } },
  { id: 'REQ-21', title: 'Legal owner', domain: 'Compliance', body: '**MUST:** show the legal owner.', meta: {} },
];
const dir = mkdtempSync(join(tmpdir(), 'tools-'));
const outside = mkdtempSync(join(tmpdir(), 'outside-'));
try {
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src/a.ts'), 'export const rate = 0.2;\nexport function calc() {\n  return rate;\n}\n');
  writeFileSync(join(outside, 'secret.txt'), 'top secret');
  symlinkSync(join(outside, 'secret.txt'), join(dir, 'link.txt'));
  spawnSync('git', ['-C', dir, 'init', '-q']);
  spawnSync('git', ['-C', dir, 'add', 'src']);
  const ctx = { requirements: reqs, dir, maxBytes: 4000 };

  ok(TOOL_DEFS.map((t) => t.function.name).join(',') === 'get_requirement,search_requirements,read_docs,read_file,grep,list_dir', 'TOOL_DEFS: six tools');
  const docs = { ...ctx, readDoc: async (p) => (p === 'plans/x.md' ? '# Plan\n**C4** — window' : null) };
  ok(await runTool('read_docs', { path: '/plans/x.md' }, docs) === '1: # Plan\n2: **C4** — window', 'read_docs: numbered file of the docs repo');
  ok((await runTool('read_docs', { path: 'plans/none.md' }, docs)).startsWith('no such file in the docs') && (await runTool('read_docs', { path: '../x' }, docs)).startsWith('no such file'), 'read_docs: missing / .. refused');
  ok(await runTool('read_docs', { path: 'p' }, ctx) === 'no product docs repository for this review', 'read_docs: no docs repo → said so');
  ok((await runTool('read_docs', { path: 'p' }, { ...ctx, readDoc: async () => { throw new Error('403'); } })).startsWith('cannot read p: 403'), 'read_docs: a forge error is a result, not a throw');
  ok(runTool('get_requirement', { id: 'req-12' }, ctx).includes('numbers by code'), 'get_requirement: by id, case-insensitive');
  ok(runTool('get_requirement', { id: 'REQ-99' }, ctx).startsWith('no active requirement'), 'get_requirement: unknown id');
  ok(runTool('search_requirements', { query: 'calc_form numbers' }, ctx) === 'REQ-12 — Deterministic calculation', 'search_requirements: all words, surfaces included');
  ok(runTool('search_requirements', { query: 'nothing-like-this' }, ctx) === 'no requirement matches', 'search_requirements: no hit');
  ok(runTool('read_file', { path: 'src/a.ts', start_line: 2, end_line: 3 }, ctx) === '2: export function calc() {\n3:   return rate;', 'read_file: numbered line range');
  ok(runTool('read_file', { path: '../' + outside.split('/').pop() + '/secret.txt' }, ctx).startsWith('no such file'), 'read_file: no escape with ..');
  ok(runTool('read_file', { path: 'link.txt' }, ctx).startsWith('no such file'), 'read_file: no escape through a symlink');
  ok(runTool('read_file', { path: '/etc/passwd' }, ctx).startsWith('no such file'), 'read_file: an absolute path stays inside');
  ok(runTool('grep', { text: 'rate' }, ctx).split('\n').length === 2 && runTool('grep', { text: 'rate' }, ctx).startsWith('src/a.ts:1:'), 'grep: fixed string, path:line:text');
  ok(runTool('grep', { text: 'zzz' }, ctx) === 'no match', 'grep: no match');
  ok(runTool('list_dir', { path: '.' }, ctx).split('\n').includes('src/'), 'list_dir: directories marked');
  ok(runTool('read_file', { path: 'src/a.ts' }, { ...ctx, dir: null }).startsWith('no checkout'), 'no checkout → said so');
  ok(runTool('read_file', { path: 'src/a.ts' }, { ...ctx, maxBytes: 10 }).includes('[cut at 10 characters]'), 'results are capped');
  ok(runTool('nope', {}, ctx) === 'unknown tool nope', 'unknown tool');

  ok(requirementsIndexSection([reqs[1]]).includes('- REQ-21 — Legal owner (Compliance)') && requirementsIndexSection([]) === '', 'requirementsIndexSection');
  ok(fetchedSection('x').includes('FETCHED WITH TOOLS') && fetchedSection('') === '', 'fetchedSection');

  // The loop: a tool round, then the answer.
  const script = [
    { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_requirement', arguments: '{"id":"REQ-12"}' } }], reasoning_content: 'think' },
    { content: '{"verdict":"request_changes","summary":"s","comments":[]}' },
  ];
  const seen = [];
  const llm = Object.assign(async () => 'plain', { chat: async (messages, opts) => { seen.push({ messages: structuredClone(messages), opts }); return script.shift(); } });
  const out = await reviewWithTools({ llm, system: 'S', user: 'U', ctx });
  ok(out.content.startsWith('{"verdict":"request_changes"') && out.calls === 1 && out.transcript.includes('numbers by code'), 'loop: tool call → result → JSON answer, transcript kept');
  const second = seen[1].messages;
  ok(second.at(-2).role === 'assistant' && second.at(-2).reasoning_content === 'think' && second.at(-1).role === 'tool' && second.at(-1).tool_call_id === 'c1',
    'loop: the assistant tool call (with its reasoning) and the tool result go back');
  ok(seen[0].opts.tools && seen[0].opts.json === false, 'loop: tool rounds offer tools, no JSON mode');

  // Rounds exhausted → a last call without tools, in JSON mode.
  const calls = [];
  const greedy = Object.assign(async () => '', { chat: async (messages, opts) => { calls.push(opts); return opts.tools ? { tool_calls: [{ id: `x${calls.length}`, function: { name: 'list_dir', arguments: '{}' } }] } : { content: '{"verdict":"approve"}' }; } });
  const g = await reviewWithTools({ llm: greedy, system: 'S', user: 'U', ctx, maxRounds: 2 });
  ok(g.content === '{"verdict":"approve"}' && calls.length === 3 && calls[2].json === true && !calls[2].tools, 'loop: maxRounds → a final JSON call without tools');
  const big = [];
  const hungry = Object.assign(async () => '', { chat: async (messages, opts) => { big.push(opts); return opts.tools ? { tool_calls: [{ id: 'b', function: { name: 'read_file', arguments: '{"path":"src/a.ts"}' } }] } : { content: '{"verdict":"approve"}' }; } });
  await reviewWithTools({ llm: hungry, system: 'S', user: 'U', ctx, maxRounds: 10, maxTotalBytes: 10 });
  ok(big.length === 2, 'loop: the byte budget stops the tool rounds');
  // Prose instead of JSON → one more call in JSON mode.
  const prose = [{ content: 'Let me think about it.' }, { content: '{"verdict":"comment"}' }];
  const p = await reviewWithTools({ llm: Object.assign(async () => '', { chat: async () => prose.shift() }), system: 'S', user: 'U', ctx });
  ok(p.content === '{"verdict":"comment"}', 'loop: a prose answer → asked again for the JSON');
  // An empty JSON-mode answer → one more try without JSON mode.
  const modes = [];
  const empty = [{ content: 'thinking out loud' }, { content: '' }, { content: '{"verdict":"approve"}' }];
  const e = await reviewWithTools({ llm: Object.assign(async () => '', { chat: async (m, o) => { modes.push(o.json); return empty.shift(); } }), system: 'S', user: 'U', ctx });
  ok(e.content === '{"verdict":"approve"}' && modes.join(',') === 'false,true,false', 'loop: an empty JSON-mode answer → retried (tools offered, tool_choice none)');
  const seenOpts = [];
  const dsml = [{ content: 'x' }, { content: '<｜DSML｜ invoke name="read_file">' }, { content: 'Here: {"verdict":"comment","summary":"a } b"} done' }];
  const d = await reviewWithTools({ llm: Object.assign(async () => '', { chat: async (m, o) => { seenOpts.push(o); return dsml.shift(); } }), system: 'S', user: 'U', ctx });
  ok(d.content.includes('"verdict":"comment"') && seenOpts[2].toolChoice === 'none' && seenOpts[2].tools, 'loop: tool-call markup instead of JSON → offered tools with tool_choice none');
  ok(extractJsonObject('{"verdict":"x","s":"he said \\"}\\" ok"}<｜DSML｜ calls>')?.verdict === 'x' && extractJsonObject('no json') === null && extractJsonObject('[1] {bad} {"a":1}')?.a === 1,
    'extractJsonObject: braces in strings, trailing markup, skips invalid candidates');
  // A client without chat → one plain call.
  const plain = await reviewWithTools({ llm: async (s, u) => `${s}|${u}`, system: 'S', user: 'U', ctx });
  ok(plain.content === 'S|U' && plain.calls === 0, 'loop: no llm.chat → a plain call');
  const bad = [{ tool_calls: [{ id: 'm', function: { name: 'get_requirement', arguments: '{not json' } }] }, { content: '{"verdict":"approve"}' }];
  const b = await reviewWithTools({ llm: Object.assign(async () => '', { chat: async () => bad.shift() }), system: 'S', user: 'U', ctx });
  ok(b.calls === 1 && b.transcript.includes('no active requirement'), 'loop: malformed arguments → empty args, the loop goes on');
} finally {
  rmSync(dir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
}

console.log(`\n${failures ? `FAIL (${failures} failed)` : 'PASS — reviewer tools'}`);
process.exit(failures ? 1 : 0);
