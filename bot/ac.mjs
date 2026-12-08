// Plan acceptance criteria and the plan merge gate — the deterministic part of plan and code review.
//
// The conventions are normative in plans/README.md («Header», «Acceptance criteria», «Merge gate»). This file is
// their one implementation in the bot; tools/spec-check/spec_check/ac.py mirrors the patterns below verbatim
// (ac.test.mjs fails when the two drift apart). Pure functions, except scanAcTags (reads a checkout).
//
//   AC reference   <plan-slug>#AC-<n>                     — the token a test tag or an e2e `covers` entry carries
//   test tag       ac: <plan-slug>#AC-<n>[, <plan-slug>#AC-<m>]  — in a comment, docstring or name of the test
//   e2e case       covers: [REQ-n, <product>/<domain>/<id>, <plan-slug>#AC-n]
//   spec record    <product>/<domain>/<id>                — spec/<product>/<domain>/*.yaml, record `id`

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

// --- Patterns (mirrored in tools/spec-check/spec_check/ac.py — keep them byte-identical) ---
export const AC_REF_PATTERN = String.raw`(?<![A-Za-z0-9_-])([a-z0-9][a-z0-9-]*)#(AC-[0-9]+)(?![A-Za-z0-9_-])`;
export const TEST_TAG_PATTERN = String.raw`\bac:[ \t]*([a-z0-9][a-z0-9-]*#AC-[0-9]+(?:[ \t]*,[ \t]*[a-z0-9][a-z0-9-]*#AC-[0-9]+)*)`;
export const REQ_ID_PATTERN = String.raw`\bREQ-[0-9]+\b`;
export const SPEC_REF_PATTERN = String.raw`^[a-z0-9][a-z0-9_-]*/[a-z0-9][a-z0-9_-]*/[A-Za-z0-9_.-]+$`;
export const AC_ID_PATTERN = String.raw`^AC-[0-9]+$`;
export const SECTION_REF_PATTERN = String.raw`^§[0-9]+[a-z]?$`;
export const BEHAVIOUR_UNDEFINED_PATTERN = String.raw`^undefined\s+—\s+question to owner\s+(https?://\S+)$`;
export const HOTFIX_FOLLOWUP = 'hotfix-followup';
export const AC_TABLE_HEADER = ['AC', 'Basis', 'Given / When / Then', 'Verified by'];
// Files the tag scan skips: dependency and build trees, and documentation (it may quote the convention).
export const SKIP_DIRS = ['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', '.next', 'coverage', 'vendor', '.tox', '.mypy_cache', '.pytest_cache'];
export const DOC_SUFFIXES = ['.md', '.mdx', '.rst'];
export const MAX_SCAN_BYTES = 1_000_000;

const reqIdRe = () => new RegExp(REQ_ID_PATTERN, 'g');
const acRefRe = () => new RegExp(AC_REF_PATTERN, 'g');
const testTagRe = () => new RegExp(TEST_TAG_PATTERN, 'g');

// All AC references in a string, as `<slug>#AC-n`. Pure.
export function acRefsIn(text) {
  return [...String(text || '').matchAll(acRefRe())].map((m) => `${m[1]}#${m[2]}`);
}

// AC references carried by `ac:` tags in a source file. Pure.
export function testTagsIn(text) {
  return [...String(text || '').matchAll(testTagRe())].flatMap((m) => acRefsIn(m[1]));
}

// --- Plan header ---
// `- **Key:** value` lines before the first `## ` heading; HTML comments dropped. Pure.
export function parsePlanHeader(text) {
  const fields = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    if (/^##\s/.test(line)) break;
    const m = /^-\s+\*\*([^*]+?):\*\*\s*(.*)$/.exec(line);
    if (m) fields[m[1].trim().toLowerCase()] = m[2].replace(/<!--.*?-->/g, '').trim();
  }
  const requirements = [...new Set((fields.requirements || '').match(reqIdRe()) || [])];
  const specRecords = (fields['spec records'] || '').split(/[,\s]+/).filter((s) => new RegExp(SPEC_REF_PATTERN).test(s));
  const behaviour = new RegExp(BEHAVIOUR_UNDEFINED_PATTERN).exec(fields.behaviour || '');
  let exception = null;
  if ((fields.kind || '') === HOTFIX_FOLLOWUP) exception = { kind: HOTFIX_FOLLOWUP, marker: `Kind: ${HOTFIX_FOLLOWUP}` };
  else if (behaviour) exception = { kind: 'behaviour-undefined', marker: 'Behaviour: undefined', link: behaviour[1] };
  return { slug: fields.slug || null, requirements, specRecords, exception, fields };
}

// --- Section 10: the acceptance-criteria table ---
// Split a markdown table row on unescaped `|`; `\|` stays a literal pipe inside a cell. Pure.
export function splitRow(line) {
  const cells = [];
  let cur = '';
  const s = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && s[i + 1] === '|') { cur += '|'; i++; continue; }
    if (s[i] === '|') { cells.push(cur.trim()); cur = ''; continue; }
    cur += s[i];
  }
  cells.push(cur.trim());
  return cells;
}

// One `Verified by` item: `<repo>: <test id>` | `e2e: <case id> (<depth>)` | `signal: <check>`. Pure.
export function parseVerifier(raw) {
  const s = raw.replace(/`/g, '').trim();
  let m = /^e2e:\s*([A-Za-z0-9_.-]+)(?:\s*\((smoke|core|deep)\))?$/.exec(s);
  if (m) return { kind: 'e2e', case: m[1], depth: m[2] || null, raw: s };
  m = /^signal:\s*(.+)$/.exec(s);
  if (m) return { kind: 'signal', check: m[1], raw: s };
  m = /^([A-Za-z0-9._-]+):\s*(.+)$/.exec(s);
  if (m) return { kind: 'test', repo: m[1], test: m[2].trim(), raw: s };
  return null;
}

// Section 10 (`## 10. …`) → its acceptance-criteria rows. `found` is false when the section or the table is
// missing; `errors` lists malformed rows. Pure.
export function parseAcTable(text) {
  const lines = String(text || '').split(/\r?\n/);
  const start = lines.findIndex((l) => /^##\s+10\.\s/.test(l));
  const out = { found: false, rows: [], errors: [] };
  if (start < 0) return out;
  let i = start + 1;
  const norm = (cells) => cells.map((c) => c.replace(/\s+/g, ' ').toLowerCase()).join('|');
  const want = norm(AC_TABLE_HEADER);
  for (; i < lines.length && !/^##\s/.test(lines[i]); i++) {
    if (/^\s*\|/.test(lines[i]) && norm(splitRow(lines[i])) === want) break;
  }
  if (i >= lines.length || /^##\s/.test(lines[i])) return out;
  out.found = true;
  const seen = new Set();
  for (i += 2; i < lines.length && /^\s*\|/.test(lines[i]); i++) {
    const cells = splitRow(lines[i]);
    const line = i + 1;
    const [ac, basis, gwt, verified] = cells;
    if (cells.length !== 4 || !new RegExp(AC_ID_PATTERN).test(ac || '')) { out.errors.push({ line, message: `not an AC row: ${lines[i].trim()}` }); continue; }
    if (seen.has(ac)) { out.errors.push({ line, message: `${ac} is not unique` }); continue; }
    seen.add(ac);
    const basisOk = new RegExp(String.raw`^REQ-[0-9]+$`).test(basis) || new RegExp(SPEC_REF_PATTERN).test(basis) || new RegExp(SECTION_REF_PATTERN).test(basis);
    if (!basisOk) out.errors.push({ line, message: `${ac}: basis '${basis}' is not REQ-n, <product>/<domain>/<id> or §n` });
    const items = (verified || '').split(';').map((x) => x.trim()).filter(Boolean);
    const verifiedBy = [];
    for (const it of items) {
      const v = parseVerifier(it);
      if (v) verifiedBy.push(v);
      else out.errors.push({ line, message: `${ac}: cannot read verifier '${it}'` });
    }
    if (!items.length) out.errors.push({ line, message: `${ac}: empty Verified by` });
    out.rows.push({ ac, basis, gwt, verifiedBy, line });
  }
  return out;
}

// --- e2e cases: `covers` of each case in an `e2e/cases/*.yaml` file ---
// A line-based reader for the case schema (dev-e2e references/case-schema.md): the file is one case mapping or
// a list of them; `covers` is a flow list (`[a, b]`, may wrap) or a block list. Pure.
const unquote = (s) => s.replace(/\s+#.*$/, '').trim().replace(/^(["'])(.*)\1$/, '$2');
export function casesIn(text) {
  const lines = String(text || '').split(/\r?\n/);
  const isList = lines.some((l) => /^-\s/.test(l));
  const chunks = [];
  let cur = isList ? null : [];
  if (!isList) chunks.push(cur);
  for (const l of lines) {
    if (isList && /^-\s/.test(l)) { cur = [`  ${l.slice(2)}`]; chunks.push(cur); continue; }
    if (cur) cur.push(l);
  }
  const indentOf = (l) => /^ */.exec(l)[0].length;
  return chunks.map((chunk) => {
    const base = Math.min(...chunk.filter((l) => l.trim() && !l.trim().startsWith('#')).map(indentOf));
    let id = null;
    const covers = [];
    for (let k = 0; k < chunk.length; k++) {
      const l = chunk[k];
      if (indentOf(l) !== base) continue;
      const idm = /^\s*id:\s*(.+)$/.exec(l);
      if (idm && id === null) id = unquote(idm[1]);
      const cm = /^\s*covers:\s*(.*)$/.exec(l);
      if (!cm) continue;
      let rest = cm[1].replace(/\s+#.*$/, '').trim();
      if (rest.startsWith('[')) {
        while (!rest.includes(']') && k + 1 < chunk.length) rest += ` ${chunk[++k].replace(/\s+#.*$/, '').trim()}`;
        covers.push(...rest.slice(1, rest.indexOf(']')).split(',').map(unquote).filter(Boolean));
      } else {
        while (k + 1 < chunk.length && /^\s*-\s+/.test(chunk[k + 1]) && indentOf(chunk[k + 1]) >= base) {
          covers.push(unquote(chunk[++k].replace(/^\s*-\s+/, '')));
        }
      }
    }
    return { id, covers };
  }).filter((c) => c.id);
}

// --- Scan a checkout (I/O) ---
// → { tags: Map<ref, path[]>, cases: Map<caseId, {path, covers}> }. Test tags from every text file outside
// SKIP_DIRS and documentation; case `covers` from e2e/cases/*.yaml|yml.
export function scanAcTags(root) {
  const tags = new Map();
  const cases = new Map();
  const walk = (dir) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP_DIRS.includes(e.name)) walk(p); continue; }
      if (!e.isFile()) continue;
      const rel = relative(root, p).split(sep).join('/');
      if (DOC_SUFFIXES.some((x) => rel.toLowerCase().endsWith(x))) continue;
      let text;
      try {
        if (statSync(p).size > MAX_SCAN_BYTES) continue;
        const buf = readFileSync(p);
        if (buf.includes(0)) continue;
        text = buf.toString('utf8');
      } catch { continue; }
      if (/^e2e\/cases\/[^/]+\.ya?ml$/.test(rel)) {
        for (const c of casesIn(text)) cases.set(c.id, { path: rel, covers: c.covers });
      }
      for (const ref of testTagsIn(text)) tags.set(ref, [...(tags.get(ref) || []), rel]);
    }
  };
  walk(root);
  return { tags, cases };
}

// --- Plan merge gate (G) ---
// reqs: every parsed requirement of the mirror at the docs default branch (any status). A header REQ that is
// missing or not `active` blocks the plan, unless the header carries an exception marker — then it is a note. Pure.
export function planGate({ path, text, reqs }) {
  const header = parsePlanHeader(text);
  const byId = new Map();
  for (const r of reqs || []) byId.set(r.id, [...(byId.get(r.id) || []), r.status]);
  const missing = header.requirements
    .filter((id) => !(byId.get(id) || []).includes('active'))
    .map((id) => ({ id, status: (byId.get(id) || [])[0] || null }));
  const blocked = missing.length > 0 && !header.exception;
  return { path, requirements: header.requirements, missing, exception: header.exception, blocked };
}

// --- AC coverage of one repository (code PR) ---
// Rows whose `Verified by` names `repo` need a test tag for `<slug>#AC-n` in the checkout. An `e2e:` item is
// checked here only when the case lives in this checkout: its `covers` must name the AC. Tags of this plan
// that point to an AC the table does not have are reported too. Cross-repo completeness is dev-gate's
// (`spec-check ac`). Pure.
export function acCoverage({ slug, rows, repo, scan }) {
  const missing = [];
  const known = new Set(rows.map((r) => r.ac));
  for (const r of rows) {
    const ref = `${slug}#${r.ac}`;
    for (const v of r.verifiedBy) {
      if (v.kind === 'test' && v.repo === repo && !scan.tags.has(ref)) missing.push({ ac: r.ac, verifier: v.raw, why: 'no test tag' });
      if (v.kind === 'e2e' && scan.cases.has(v.case) && !scan.cases.get(v.case).covers.includes(ref)) {
        missing.push({ ac: r.ac, verifier: v.raw, why: `case ${v.case} does not cover it` });
      }
    }
  }
  const refs = new Map();
  for (const [ref, paths] of scan.tags) refs.set(ref, paths);
  for (const [, c] of scan.cases) for (const ref of c.covers.flatMap(acRefsIn)) refs.set(ref, [...(refs.get(ref) || []), c.path]);
  const unknown = [...refs].filter(([ref]) => ref.startsWith(`${slug}#`) && !known.has(ref.slice(slug.length + 1)))
    .map(([ref, paths]) => ({ ref, paths: [...new Set(paths)] }));
  return { missing, unknown };
}

// --- How a code PR names its plan ---
// dev-implement writes `Implements plans/<slug>.md (<plan PR url>)` as the first line of every code PR body. The
// plan repo comes from a GitHub URL on that line, else from `fallbackRepo`; the branch name is not used (slice
// branches append a suffix to the slug). Pure.
export function planRefOf(body, { fallbackRepo = null } = {}) {
  for (const line of String(body || '').split(/\r?\n/)) {
    const m = /\bplans\/([a-z0-9][a-z0-9-]*)\.md\b/.exec(line);
    if (!m) continue;
    const u = /https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:pull|blob|tree)\//.exec(line);
    const repo = u ? `${u[1]}/${u[2]}` : fallbackRepo;
    return repo ? { slug: m[1], repo } : null;
  }
  return null;
}
