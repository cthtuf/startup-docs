// Reviewer tools: instead of pushing everything into one prompt, the code reviewer gets a small set of functions it
// may call — read a requirement it only sees by title, search the requirements, read a file or grep the repository at
// the PR head. A bounded loop (rounds, bytes) runs them; what the reviewer fetched is handed to the skeptic (verify),
// so a finding grounded on a fetched requirement is judged on the same text.
//
// The executor is pure over its context (requirements in memory, a checkout directory); the loop does the LLM I/O.
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';

export const TOOL_DEFS = [
  {
    type: 'function',
    function: {
      name: 'get_requirement',
      description: 'Full text (MUST and Why) of an active product requirement by id, e.g. REQ-12. Use it for every requirement in the index whose title may concern this change, before deciding there is no violation.',
      parameters: { type: 'object', properties: { id: { type: 'string', description: 'REQ-<n>' } }, required: ['id'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_requirements',
      description: 'Active product requirements whose id, title, domain, surfaces or MUST text contain all the words of the query. Returns ids and titles.',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_docs',
      description: 'A file of the product docs repository (where requirements and plans live), e.g. plans/<name>.md, with line numbers. Use it to read the plan a PR implements — e.g. to check whether the plan leaves a requirement to a later slice.',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'A file of the repository at the PR head, with line numbers. Optional 1-based line range.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, start_line: { type: 'integer' }, end_line: { type: 'integer' } },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grep',
      description: 'Lines of the repository at the PR head matching a fixed string (not a regex), as path:line:text. Optional path prefix.',
      parameters: { type: 'object', properties: { text: { type: 'string' }, path: { type: 'string' } }, required: ['text'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: 'Entries of a directory of the repository at the PR head (a trailing / marks a directory).',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
  },
];

const cut = (text, max) => (text.length > max ? `${text.slice(0, max)}\n…[cut at ${max} characters]` : text);

// A path inside the checkout or null (no escape through .. or a symlink). Pure over the filesystem.
function inside(dir, path) {
  if (!dir) return null;
  try {
    const root = realpathSync(dir);
    const full = realpathSync(resolve(root, String(path || '.').replace(/^\/+/, '')));
    return full === root || full.startsWith(root + sep) ? full : null;
  } catch {
    return null;
  }
}

const reqText = (r) => `### ${r.id} — ${r.title}${r.domain ? ` (${r.domain})` : ''}\n${r.body}`;

const numbered = (text, max) => cut(String(text).split('\n').map((l, i) => `${i + 1}: ${l}`).join('\n'), max);

// Run one tool call → its text result (a promise for read_docs). ctx: { requirements: [active requirement],
// dir: checkout or null, readDoc: async (path) → text | null (the product docs repo), maxBytes }.
export function runTool(name, args, ctx) {
  const max = ctx.maxBytes ?? 16000;
  const a = args || {};
  const reqs = ctx.requirements || [];
  switch (name) {
    case 'get_requirement': {
      const id = String(a.id || '').trim().toUpperCase();
      const r = reqs.find((x) => String(x.id).toUpperCase() === id);
      return r ? cut(reqText(r), max) : `no active requirement ${id} (the index lists the active ones)`;
    }
    case 'search_requirements': {
      const words = String(a.query || '').toLowerCase().split(/\s+/).filter(Boolean);
      if (!words.length) return 'empty query';
      const hits = reqs.filter((r) => {
        const hay = [r.id, r.title, r.domain, ...(Array.isArray(r.meta?.surfaces) ? r.meta.surfaces : [r.meta?.surfaces]), r.body].join(' ').toLowerCase();
        return words.every((w) => hay.includes(w));
      });
      return hits.length ? cut(hits.map((r) => `${r.id} — ${r.title}`).join('\n'), max) : 'no requirement matches';
    }
    case 'read_docs': {
      const path = String(a.path || '').replace(/^\/+/, '');
      if (!ctx.readDoc) return 'no product docs repository for this review';
      if (!path || path.split('/').includes('..')) return `no such file: ${a.path}`;
      return Promise.resolve(ctx.readDoc(path)).then(
        (text) => (text == null ? `no such file in the docs repository: ${path}` : numbered(text, max)),
        (e) => `cannot read ${path}: ${String(e?.message || e).slice(0, 200)}`,
      );
    }
    case 'read_file': {
      if (!ctx.dir) return 'no checkout of the repository for this review';
      const p = inside(ctx.dir, a.path);
      if (!p) return `no such file: ${a.path}`;
      let text;
      try {
        if (!statSync(p).isFile()) return `${a.path} is not a file`;
        text = readFileSync(p, 'utf8');
      } catch (e) {
        return `cannot read ${a.path}: ${e.message}`;
      }
      if (text.includes('\u0000')) return `${a.path} is binary`;
      const lines = text.split('\n');
      const from = Math.max(1, Number.isInteger(a.start_line) ? a.start_line : 1);
      const to = Math.min(lines.length, Number.isInteger(a.end_line) ? a.end_line : lines.length);
      return cut(lines.slice(from - 1, to).map((l, i) => `${from + i}: ${l}`).join('\n'), max);
    }
    case 'grep': {
      if (!ctx.dir) return 'no checkout of the repository for this review';
      const text = String(a.text || '');
      if (!text) return 'empty text';
      const scope = a.path ? inside(ctx.dir, a.path) : ctx.dir;
      if (!scope) return `no such path: ${a.path}`;
      const r = spawnSync('git', ['-C', ctx.dir, 'grep', '-InF', '--', text, ...(a.path ? [String(a.path).replace(/^\/+/, '')] : [])], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      if (r.status === 1 || !r.stdout) return 'no match';
      if (r.status !== 0) return `grep failed: ${String(r.stderr || '').trim().slice(0, 200)}`;
      const lines = r.stdout.split('\n').filter(Boolean).map((l) => (l.length > 300 ? `${l.slice(0, 300)}…` : l));
      const shown = lines.slice(0, 80);
      return cut(shown.join('\n') + (lines.length > shown.length ? `\n…(+${lines.length - shown.length} more lines)` : ''), max);
    }
    case 'list_dir': {
      if (!ctx.dir) return 'no checkout of the repository for this review';
      const p = inside(ctx.dir, a.path || '.');
      if (!p) return `no such directory: ${a.path}`;
      try {
        const names = readdirSync(p, { withFileTypes: true }).filter((e) => e.name !== '.git')
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).sort();
        return cut(names.join('\n') || '(empty)', max);
      } catch (e) {
        return `cannot list ${a.path}: ${e.message}`;
      }
    }
    default:
      return `unknown tool ${name}`;
  }
}

// The prompt section for the requirements in a tools review: full text of those that fit (as before) + an INDEX of
// the rest the reviewer reads with get_requirement. Pure.
export function requirementsIndexSection(omitted) {
  if (!omitted?.length) return '';
  return `\n\n--- MORE ACTIVE REQUIREMENTS (index; read any with get_requirement before ruling on it) ---\n` +
    omitted.map((r) => `- ${r.id} — ${r.title}${r.domain ? ` (${r.domain})` : ''}`).join('\n');
}

export const TOOLS_NOTE = '\n\n--- TOOLS ---\nYou may call the tools (get_requirement, search_requirements, read_docs, read_file, grep, list_dir) before you answer: ' +
  'read the requirements whose titles may concern this change, the plan the PR implements (read_docs), and the code around the diff when the diff alone does ' +
  'not settle a finding. Then answer with the review JSON only.';

// The first balanced top-level JSON object in a text (string-aware), parsed — or null. A model may wrap the answer
// in prose or append tool-call markup after it. Pure.
export function extractJsonObject(text) {
  const s = String(text ?? '');
  for (let start = s.indexOf('{'); start >= 0; start = s.indexOf('{', start + 1)) {
    let depth = 0;
    let inStr = false;
    for (let i = start; i < s.length; i++) {
      const ch = s[i];
      if (inStr) {
        if (ch === '\\') i++;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) {
        try {
          const v = JSON.parse(s.slice(start, i + 1));
          if (v && typeof v === 'object' && !Array.isArray(v)) return v;
        } catch { /* not this one */ }
        break;
      }
    }
  }
  return null;
}

// The bounded tool loop. llm.chat (core.mjs makeLlm) → the final answer text + a transcript of what was fetched.
// Without llm.chat (a stub, an old client) → one plain call. After maxRounds, or once the fetched text passes
// maxTotalBytes, the reviewer must answer: a last call without tools, asking for JSON.
export async function reviewWithTools({ llm, system, user, ctx, maxRounds = 6, maxTotalBytes = 120000, onCall = () => {} }) {
  if (typeof llm?.chat !== 'function') return { content: await llm(system, user), transcript: '', calls: 0 };
  const messages = [{ role: 'system', content: system }, { role: 'user', content: user }];
  const fetched = [];
  let total = 0;
  let calls = 0;
  for (let round = 0; round < maxRounds && total < maxTotalBytes; round++) {
    const msg = await llm.chat(messages, { tools: TOOL_DEFS, json: false });
    if (!msg.tool_calls?.length) {
      const content = String(msg.content || '');
      if (/^\s*(```(json)?\s*)?\{/.test(content)) return { content, transcript: fetched.join('\n\n'), calls };
      messages.push({ role: 'assistant', content });
      break;
    }
    messages.push({ role: 'assistant', content: msg.content || '', tool_calls: msg.tool_calls, ...(msg.reasoning_content ? { reasoning_content: msg.reasoning_content } : {}) });
    for (const tc of msg.tool_calls) {
      let args = {};
      try { args = JSON.parse(tc.function?.arguments || '{}'); } catch { /* a malformed call → empty args */ }
      const name = tc.function?.name;
      const result = String(await runTool(name, args, ctx));
      calls += 1;
      total += result.length;
      onCall(name);
      fetched.push(`[${name} ${JSON.stringify(args)}]\n${result}`);
      messages.push({ role: 'tool', tool_call_id: tc.id, content: result });
    }
  }
  messages.push({ role: 'user', content: 'Answer now with the review JSON only.' });
  // A reasoning backend may answer the JSON-mode call after tool rounds with an empty content (seen with DeepSeek
  // through LiteLLM): one more try without response_format, the instruction alone asking for JSON.
  // DeepSeek may also write raw tool-call markup into the content when no tools are offered: then the tools are
  // offered with tool_choice:none. The first answer that holds a JSON object wins; else the last one is returned.
  let content = '';
  for (const opts of [{ json: true }, { tools: TOOL_DEFS, toolChoice: 'none', json: false }, { json: false }]) {
    content = String((await llm.chat(messages, opts)).content || '');
    if (extractJsonObject(content)) break;
  }
  return { content, transcript: fetched.join('\n\n'), calls };
}

// What the reviewer fetched, for the skeptic (verify) — capped. Pure.
export function fetchedSection(transcript, max = 60000) {
  return transcript ? `\n\n--- MATERIAL THE REVIEWER FETCHED WITH TOOLS ---\n${cut(transcript, max)}` : '';
}

