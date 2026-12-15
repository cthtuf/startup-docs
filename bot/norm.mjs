// The norm slice of a code review: which norm records a PR touches, and their text at the pinned docs revision.
//
// A service binds to the norm in `spec-binding.yaml` at its root (spec/README.md § Service binding): the docs repo,
// the pinned docs SHA, the product and its domains. Code and tests cite records by labels (§ Labels):
//
//   @calc("<id>", on=("<surface>",))       decorator on the implementing function (Python)
//   @pytest.mark.calc("<id>", kind="…")    pytest marker on a test
//   # spec: <domain>/<id>[, <domain>/<id>]  comment tag, any language
//
// The patterns below are the bot's one copy; tools/spec-check/spec_check/labels.py mirrors them verbatim and
// norm.test.mjs fails when the two drift apart. Candidates found in the diff are a superset — they are intersected
// with the record ids of the docs revision, so a stray `@lru_cache("x")` costs nothing. Pure functions, except
// loadNormSlice (GitHub I/O).

import { Composer, LineCounter, Parser } from 'yaml';
import { fileContent } from './forge/github.mjs';

// --- Patterns (mirrored in tools/spec-check/spec_check/labels.py — keep them byte-identical) ---
export const SPEC_TAG_PATTERN = String.raw`\bspec:[ \t]*([a-z0-9][a-z0-9_-]*/[A-Za-z0-9_.-]+(?:[ \t]*,[ \t]*[a-z0-9][a-z0-9_-]*/[A-Za-z0-9_.-]+)*)`;
export const LABEL_CALL_PATTERN = String.raw`(?:@(?:[A-Za-z_][A-Za-z0-9_]*\.)*|\.mark\.)([A-Za-z_][A-Za-z0-9_]*)\(([^)]*)`;
export const QUOTED_ID_PATTERN = String.raw`["']([A-Za-z0-9_.-]+)["']`;
export const BINDING_FILE = 'spec-binding.yaml';
// The MAP and the matrix the service generates (spec/README.md § MAP and matrix): they quote record ids, not labels.
export const GENERATED_PATTERN = String.raw`^spec/(?:MAP\.[a-z0-9][a-z0-9_-]*\.md|matrix\.json)$`;
const GENERATED = new RegExp(GENERATED_PATTERN);
// Record files of each profile (tools/spec-check/spec_check/model.py PROFILES — the vocabularies are not records).
export const PROFILE_RECORD_FILES = {
  calc: { 'principles.yaml': 'principle', 'quantities.yaml': 'quantity' },
  access: { 'rules.yaml': 'rule', 'default.yaml': 'default' },
};

const specTagRe = () => new RegExp(SPEC_TAG_PATTERN, 'g');
const labelCallRe = () => new RegExp(LABEL_CALL_PATTERN, 'g');
const quotedIdRe = () => new RegExp(QUOTED_ID_PATTERN, 'g');

// [domain, id] of every `spec:` tag. Pure.
export function specTagsIn(text) {
  const out = [];
  for (const m of String(text || '').matchAll(specTagRe())) {
    for (const ref of m[1].trim().split(/[ \t]*,[ \t]*/)) {
      const i = ref.indexOf('/');
      out.push([ref.slice(0, i), ref.slice(i + 1)]);
    }
  }
  return out;
}

// Every id a text might cite (decorator / marker string arguments, `spec:` tags). Pure.
export function candidateIds(text) {
  const found = new Set(specTagsIn(text).map(([, id]) => id));
  for (const m of String(text || '').matchAll(labelCallRe())) for (const q of m[2].matchAll(quotedIdRe())) found.add(q[1]);
  return found;
}

// --- spec-binding.yaml: only the generic keys, block style (spec/README.md § Service binding) ---
const scalar = (v) => String(v ?? '').replace(/\s+#.*$/, '').trim().replace(/^(["'])(.*)\1$/, '$2');

// → { docsRepo, docsSha, product, service, domains: [names] } or null when the generic part is unusable. Pure.
export function parseBinding(text) {
  const lines = String(text || '').split(/\r?\n/);
  const top = {};
  const children = {};
  let cur = null;
  for (const line of lines) {
    if (/^\s*(#|$)/.test(line)) continue;
    const t = /^([A-Za-z_][\w-]*):(.*)$/.exec(line);
    if (t) {
      cur = t[1];
      top[cur] = scalar(t[2]);
      children[cur] = {};
      continue;
    }
    const c = /^ {2}([A-Za-z0-9_][\w.-]*):(.*)$/.exec(line);
    if (c && cur) children[cur][c[1]] = scalar(c[2]);
  }
  const b = {
    docsRepo: children.docs?.repo || '', docsSha: children.docs?.sha || '', product: top.product || '',
    service: top.service || '', domains: Object.keys(children.domains || {}),
  };
  if (!/^[\w.-]+\/[\w.-]+$/.test(b.docsRepo) || !/^[0-9a-f]{40}$/.test(b.docsSha) || !b.product || !b.domains.length) return null;
  return b;
}

// --- Surfaces: the binding's path → surface map (surfaces.py of spec-check checks it) ---
const listOf = (v) => {
  const s = scalar(v);
  if (s.startsWith('[') && s.endsWith(']')) return s.slice(1, -1).split(',').map(scalar).filter(Boolean);
  return s ? [s] : [];
};

// `surfaces:` (surface id → a path or a list of paths, inline `[a, b]` or `- a` lines) and `paths.tests` of a
// spec-binding.yaml → { surfaces: {id: [paths]}, tests: [paths] }. Works on a surfaces-only binding (no domains). Pure.
export function parseSurfaceMap(text) {
  const surfaces = {};
  let tests = [];
  let top = null;
  let child = null;
  for (const line of String(text || '').split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(line)) continue;
    const t = /^([A-Za-z_][\w-]*):(.*)$/.exec(line);
    if (t) { top = t[1]; child = null; continue; }
    const c = /^ {2}([A-Za-z0-9_][\w.-]*):(.*)$/.exec(line);
    if (c) {
      child = c[1];
      if (top === 'surfaces') surfaces[child] = listOf(c[2]);
      if (top === 'paths' && child === 'tests') tests = listOf(c[2]);
      continue;
    }
    const item = /^\s+-\s+(.*)$/.exec(line);
    if (item && child) {
      if (top === 'surfaces') surfaces[child].push(scalar(item[1]));
      if (top === 'paths' && child === 'tests') tests.push(scalar(item[1]));
    }
  }
  return { surfaces, tests };
}

// I/O. The surface map at the PR head; no file → null. THROWS on a forge failure.
export async function loadSurfaceMap({ token, full, headSha, bindingFile = BINDING_FILE, read = fileContent }) {
  const text = await read(token, full, bindingFile, headSha);
  return text == null ? null : parseSurfaceMap(text);
}

// --- The diff → candidate ids ---

// New-side line numbers and text of a GitHub `patch` (added and context lines). Pure.
export function hunkLines(patch) {
  const out = [];
  let n = 0;
  for (const line of String(patch || '').split('\n')) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (h) { n = Number(h[1]); continue; }
    if (!n || !(line.startsWith('+') || line.startsWith(' '))) continue; // removed lines, `\ No newline`, the split's tail
    out.push({ n, text: line.slice(1), added: line.startsWith('+') });
    n++;
  }
  return out;
}

const indentOf = (s) => /^\s*/.exec(s)[0].length;
const DEF_RE = /^\s*(?:async\s+)?(?:def|class)\s/;

// Python: the decorator lines of the def/class enclosing each changed line, plus a module `pytestmark`. Pure.
export function enclosingLabelText(fileText, lineNumbers) {
  const rows = String(fileText || '').split('\n');
  const out = new Set();
  for (const n of lineNumbers) {
    let i = Math.min(n, rows.length) - 1;
    const own = rows[i] ?? '';
    let limit = !own.trim() ? Infinity : DEF_RE.test(own) ? indentOf(own) + 1 : indentOf(own);
    while (i >= 0) {
      const row = rows[i];
      if (DEF_RE.test(row) && indentOf(row) < limit) {
        for (let j = i - 1; j >= 0; j--) {
          const up = rows[j];
          if (!up.trim()) break;
          if (indentOf(up) < indentOf(row)) break;
          if (DEF_RE.test(up) && indentOf(up) === indentOf(row)) break;
          out.add(up);
        }
        if (indentOf(row) === 0) break;
        limit = indentOf(row);
      }
      i--;
    }
  }
  // A module-level `pytestmark = …` labels every test of the file: the whole statement, until brackets balance.
  for (let i = 0; i < rows.length; i++) {
    if (!/^pytestmark\s*=/.test(rows[i])) continue;
    let depth = 0;
    for (let j = i; j < rows.length; j++) {
      out.add(rows[j]);
      depth += (rows[j].match(/[[(]/g) || []).length - (rows[j].match(/[\])]/g) || []).length;
      if (depth <= 0) break;
    }
  }
  return [...out].join('\n');
}

// spec-binding.yaml: the keys enclosing each changed line (the caller keeps those that are record ids). Pure.
export function bindingKeys(fileText, lineNumbers) {
  const rows = String(fileText || '').split('\n');
  const out = new Set();
  for (const n of lineNumbers) {
    let indent = Infinity;
    for (let i = Math.min(n, rows.length) - 1; i >= 0; i--) {
      const m = /^(\s*)([A-Za-z0-9_.-]+):/.exec(rows[i]);
      if (!m || m[1].length >= indent) continue;
      out.add(m[2]);
      indent = m[1].length;
      if (!indent) break;
    }
  }
  return out;
}

// Visit concrete syntax tokens, including comments in a block scalar header. Scalar values are opaque.
function* yamlComments(node) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'comment') {
    yield node;
    return;
  }
  for (const child of Object.values(node)) yield* yamlComments(child);
}

export function yamlTagLines(text) {
  const lineCounter = new LineCounter();
  const tokens = [...new Parser(lineCounter.addNewLine).parse(text)];
  const composer = new Composer({ uniqueKeys: false, prettyErrors: false });
  const docs = [...composer.compose(tokens)];
  const error = docs.flatMap((doc) => doc.errors)[0] ?? composer.streamInfo().errors[0];
  if (error) {
    const { line } = lineCounter.linePos(error.pos[0]);
    throw new Error(`line ${Math.max(1, line)}: cannot scan YAML labels (${error.code})`);
  }
  return [...yamlComments(tokens)].flatMap((comment) =>
    specTagsIn(comment.source).map(([domain, id]) => [lineCounter.linePos(comment.offset).line, domain, id]));
}

function diffYamlIds(file, lines, readText, diagnostics) {
  if (!lines.some(({ text }) => specTagsIn(text).length)) return [];
  const text = readText(file.filename);
  if (text == null) {
    diagnostics.push(`${file.filename}: cannot scan YAML labels without the head file`);
    return [];
  }
  const included = new Set(lines.map(({ n }) => n));
  try {
    return yamlTagLines(text).filter(([n]) => included.has(n)).map(([, , id]) => id);
  } catch (error) {
    diagnostics.push(`${file.filename}: ${error.message}`);
    return [];
  }
}

// files: the PR's files ({filename, patch, status}); readText(path) → head text or null (a checkout). → Set of ids. Pure.
export function touchedCandidates({ files, readText = () => null, diagnostics = [] }) {
  const ids = new Set();
  for (const f of files || []) {
    if (f.status === 'removed' || GENERATED.test(f.filename)) continue;
    const lines = hunkLines(f.patch);
    const yaml = /\.ya?ml$/.test(f.filename);
    const candidates = yaml ? diffYamlIds(f, lines, readText, diagnostics) : candidateIds(lines.map((l) => l.text).join('\n'));
    for (const id of candidates) ids.add(id);
    if (yaml && f.filename !== BINDING_FILE) continue;
    const changed = lines.filter((l) => l.added).map((l) => l.n);
    if (!changed.length) continue;
    const text = readText(f.filename);
    if (text == null) continue;
    if (f.filename === BINDING_FILE) for (const k of bindingKeys(text, changed)) ids.add(k);
    else if (f.filename.endsWith('.py')) for (const id of candidateIds(enclosingLabelText(text, changed))) ids.add(id);
  }
  return ids;
}

// --- Records of the docs revision ---

// A record file → [{id, text}], one block per `- id:` line at column 0 (the layout `spec-check norm` enforces). Pure.
export function sliceRecords(text) {
  const out = [];
  const rows = String(text || '').split('\n');
  let cur = null;
  for (const row of rows) {
    const m = /^- id:[ \t]*["']?([A-Za-z0-9_.-]+)["']?/.exec(row);
    if (m) { cur = { id: m[1], lines: [row] }; out.push(cur); continue; }
    if (cur && (/^\s/.test(row) || row === '')) cur.lines.push(row);
    else if (cur && /^#/.test(row)) cur = null;
  }
  return out.map((r) => ({ id: r.id, text: r.lines.join('\n').trimEnd() }));
}

// `principles:` of a record block (flow or block list). Pure.
export function principlesOf(block) {
  const flow = /^\s{2}principles:\s*\[([^\]]*)\]/m.exec(block);
  if (flow) return flow[1].split(',').map((s) => s.trim()).filter(Boolean);
  const m = /^\s{2}principles:\s*\n((?:\s{2,}-\s*.*\n?)+)/m.exec(block);
  return m ? m[1].split('\n').map((s) => s.replace(/^\s*-\s*/, '').trim()).filter(Boolean) : [];
}

// records: [{domain, kind, id, text}] of the bound domains; touched: ids. → the touched records, then the principles they
// cite, capped at maxBytes on whole records. Pure.
export function selectNorm({ records, touched, maxBytes = 16000 }) {
  const byId = new Map(records.map((r) => [`${r.domain}/${r.id}`, r]));
  const direct = records.filter((r) => touched.has(r.id));
  const cited = new Set();
  for (const r of direct) for (const p of principlesOf(r.text)) cited.add(`${r.domain}/${p}`);
  const extra = [...cited].map((k) => byId.get(k)).filter((r) => r && !direct.includes(r));
  const items = [];
  let used = 0;
  let omitted = 0;
  for (const r of [...direct.map((x) => ({ ...x, why: 'touched' })), ...extra.map((x) => ({ ...x, why: 'cited principle' }))]) {
    const size = Buffer.byteLength(r.text, 'utf8');
    if (used + size > maxBytes) { omitted++; continue; }
    items.push(r);
    used += size;
  }
  return { items, omitted };
}

// The NORM section of the code-review prompt. norm: null (no binding / off) | {error} | {binding, items, omitted}. Pure.
export function renderNormSection(norm) {
  if (!norm) return '';
  const head = '\n\n--- NORM (touched records) ---\n';
  if (norm.error) return `${head}(unavailable: ${norm.error})`;
  const b = norm.binding;
  const warnings = (norm.diagnostics || []).map((msg) => `\n[YAML labels unavailable: ${msg}]`).join('');
  const intro = `Norm records this PR touches, from ${b.docsRepo}@${b.docsSha.slice(0, 12)} (the docs revision pinned in ${BINDING_FILE}), ` +
    'product ' + b.product + '. A record is the norm: code that contradicts an active definition is wrong, not the record (see the norm lens).';
  if (!norm.items.length) return `${head}${intro}${warnings}\n(no record of ${b.domains.join(', ')} is labelled in the changed code)`;
  const blocks = norm.items.map((r) => `### ${b.product}/${r.domain}/${r.id} (${r.kind}, ${r.why})\n${r.text}`);
  return `${head}${intro}${warnings}\n\n${blocks.join('\n\n')}${norm.omitted ? `\n[truncated: ${norm.omitted} records omitted]` : ''}`;
}

// --- I/O ---

// The binding at the PR head; null when the repo has none. THROWS on a GitHub failure (the caller makes it {error}).
// read — the forge provider's fileContent (github | forgejo); GitHub by default.
export async function loadBinding({ token, full, headSha, bindingFile = BINDING_FILE, read = fileContent }) {
  const text = await read(token, full, bindingFile, headSha);
  if (text == null) return null;
  const binding = parseBinding(text);
  // No norm domain bound (a surfaces-only binding, a platform binding): nothing to review against — not an error.
  if (!binding && !/^domains:/m.test(text)) return null;
  if (!binding) throw new Error(`${bindingFile}: no docs.repo / docs.sha (40 hex) / product / domains`);
  return binding;
}

// Records of the bound domains at the pinned SHA, sliced to the touched ids. THROWS on a GitHub failure.
export async function loadNormSlice({ docsToken, binding, touched, maxBytes, read = fileContent }) {
  const records = [];
  for (const domain of binding.domains) {
    const files = PROFILE_RECORD_FILES[domain];
    if (!files) continue; // a profile the bot does not know: nothing to slice
    for (const [file, kind] of Object.entries(files)) {
      const path = `spec/${binding.product}/${domain}/${file}`;
      const text = await read(docsToken, binding.docsRepo, path, binding.docsSha);
      if (text == null) continue;
      for (const r of sliceRecords(text)) records.push({ domain, kind, ...r });
    }
  }
  return { binding, ...selectNorm({ records, touched, maxBytes }) };
}
