// Offline tests of norm.mjs (the norm slice of a code review) — and that
// tools/spec-check mirrors the label patterns and the profiles' record files.
//
//   node bot/norm.test.mjs
import './test-env.mjs'; // template defaults, not the fork's config.local.json
import { existsSync, readFileSync } from 'node:fs';
import * as N from './norm.mjs';
import { buildReviewUserMessage } from './review.mjs';

const {
  specTagsIn, candidateIds, parseBinding, hunkLines, enclosingLabelText, bindingKeys, touchedCandidates, sliceRecords,
  principlesOf, selectNorm, renderNormSection,
} = N;

let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? '✓' : '✗'} ${msg}`); if (!cond) failures++; };
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// --- Labels ---
ok(eq(specTagsIn('# spec: calc/rate, calc/net\n// spec:calc/P1'), [['calc', 'rate'], ['calc', 'net'], ['calc', 'P1']]), 'specTagsIn: comma list, any comment syntax');
ok(eq([...candidateIds('@calc("rate", on=("overview",))')], ['rate', 'overview']), 'candidateIds: decorator id and its surfaces (a superset)');
ok(eq([...candidateIds('@pytest.mark.calc("rate", "net", kind="variants")')], ['rate', 'net', 'variants']), 'candidateIds: a pytest marker with several ids');
ok(eq([...candidateIds('@labels.calc("rate")\npytestmark = [pytest.mark.principle("P1")]')], ['rate', 'P1']), 'candidateIds: a qualified decorator and pytestmark');
ok(candidateIds('respec: calc/x; f(a)').size === 0, 'candidateIds: no label, no tag');

// --- Binding ---
const SHA = 'a'.repeat(40);
const BINDING = `# binding\ndocs:\n  repo: acme/docs   # the docs repo\n  sha: "${SHA}"\nproduct: shop\nservice: svc\npaths:\n  code: [app]\n  tests: [tests]\ndomains:\n  calc:\n    quantities:\n      rate:\n        tests: todo\n      net:\n        deviations:\n          - task: https://t/1\n            note: x\n`;
ok(eq(parseBinding(BINDING), { docsRepo: 'acme/docs', docsSha: SHA, product: 'shop', service: 'svc', domains: ['calc'] }), 'parseBinding: docs, product, service, domains');
ok(parseBinding(BINDING.replace(SHA, 'abc')) === null, 'parseBinding: a short SHA is not a pin');
ok(parseBinding('product: shop\n') === null, 'parseBinding: no docs → null');

// --- Diff → candidates ---
const PATCH = '@@ -4,3 +4,4 @@ def x():\n     a = 1\n-    b = 2\n+    b = 3\n+    c = 4\n     return a\n';
ok(eq(hunkLines(PATCH).map((l) => [l.n, l.added]), [[4, false], [5, true], [6, true], [7, false]]), 'hunkLines: new-side numbers, removed lines skipped');
const CODE = [
  'from spec_check.runtime import calc',
  '',
  '',
  '@calc("rate")',
  'def rate():',
  '    return 0.2',
  '',
  '',
  'class Bill:',
  '    @property',
  '    @calc("net", on=("overview",))',
  '    def net(self):',
  '        x = 1',
  '        return x',
  '',
  '',
  'def helper():',
  '    return 1',
].join('\n');
ok(eq([...candidateIds(enclosingLabelText(CODE, [14]))], ['net', 'overview']), 'enclosingLabelText: a method body line → its decorators');
ok(eq([...candidateIds(enclosingLabelText(CODE, [6]))], ['rate']), 'enclosingLabelText: a function body line → its decorator');
ok(candidateIds(enclosingLabelText(CODE, [18])).size === 0, 'enclosingLabelText: an unlabelled function → nothing');
const TEST = 'import pytest\n\npytestmark = [\n    pytest.mark.principle("P4"),\n]\n\n\ndef test_x():\n    assert 1\n';
ok(candidateIds(enclosingLabelText(TEST, [9])).has('P4'), 'enclosingLabelText: a module pytestmark labels every test');
const brows = BINDING.split('\n');
const devLine = brows.findIndex((l) => l.includes('note: x')) + 1;
ok(bindingKeys(BINDING, [devLine]).has('net') && !bindingKeys(BINDING, [devLine]).has('rate'), 'bindingKeys: the record key enclosing a changed binding line');
const files = [
  { filename: 'app/bill.py', status: 'modified', patch: '@@ -13,2 +13,2 @@ class Bill:\n-        x = 0\n+        x = 1\n         return x\n' },
  { filename: 'web/net.ts', status: 'modified', patch: '@@ -1 +1 @@\n-x\n+x // spec: calc/total\n' },
  { filename: 'spec-binding.yaml', status: 'modified', patch: `@@ -${devLine} +${devLine} @@\n-            note: y\n+            note: x\n` },
  { filename: 'gone.py', status: 'removed', patch: '@@ -1 +0,0 @@\n-@calc("old")\n' },
];
const touched = touchedCandidates({ files, readText: (p) => ({ 'app/bill.py': CODE, 'spec-binding.yaml': BINDING })[p] ?? null });
ok(['net', 'total'].every((x) => touched.has(x)) && !touched.has('old') && !touched.has('rate'), 'touchedCandidates: enclosing label, comment tag, binding key; removed files ignored');
ok(touchedCandidates({ files: [files[1]] }).has('total'), 'touchedCandidates: without a checkout the hunks still count');

// ac: fix-platform-spec-check-yaml#AC-2 — shared inputs exercise the same comment boundary in the CLI.
{
  const fixture = new URL('../tools/spec-check/tests/fixtures/yaml-labels.json', import.meta.url);
  const samples = JSON.parse(readFileSync(fixture, 'utf8'));
  ok(eq(N.yamlTagLines(samples.data), []), 'YAML data, quoted strings and block scalar content are ignored');
  ok(eq(N.yamlTagLines(samples.comments + samples.data), samples.tags), 'YAML comment tags retain their original line numbers');
  for (const filename of ['app/evidence.yml', 'tests/evidence.yaml']) {
    const diagnostics = [];
    const file = { filename, status: 'modified', patch: '@@ -4 +4 @@\n-old\n+  # spec: calc/block\n' };
    const readText = () => samples.comments + samples.data;
    ok(touchedCandidates({ files: [file], readText, diagnostics }).size === 0 && !diagnostics.length,
      `YAML ${filename}: an added block scalar line is not a tag without its full context`);
    ok(touchedCandidates({ files: [file], diagnostics }).size === 0 && diagnostics[0]?.includes(filename),
      `YAML ${filename}: a patch without its head file reports that labels are unavailable`);
    const real = { ...file, patch: '@@ -2 +2 @@\n-old\n+tail: [1, 2] # spec: calc/rate, calc/net\n' };
    ok(eq([...touchedCandidates({ files: [real], readText })], ['rate', 'net']),
      `YAML ${filename}: the full source supplies valid comment candidates in the hunk`);
    diagnostics.length = 0;
    ok(touchedCandidates({ files: [real], readText: () => samples.incomplete, diagnostics }).size === 0 &&
      diagnostics[0]?.includes('cannot scan YAML labels'), `YAML ${filename}: incomplete source is reported`);
    ok(renderNormSection({ binding: parseBinding(BINDING), items: [], diagnostics }).includes(diagnostics[0]),
      'the review prompt discloses missing YAML labels');
  }
}

// --- Records and the slice ---
const QTY = '# Quantities\n\n- id: rate\n  name: Rate\n  definition: >-\n    The rate.\n  principles: [P1]\n  status: active\n\n- id: net\n  name: Net\n  principles:\n    - P1\n    - P2\n  status: active\n';
const sliced = sliceRecords(QTY);
ok(eq(sliced.map((r) => r.id), ['rate', 'net']) && sliced[0].text.endsWith('status: active') && sliced[0].text.startsWith('- id: rate'), 'sliceRecords: one block per `- id:` line');
ok(eq(principlesOf(sliced[0].text), ['P1']) && eq(principlesOf(sliced[1].text), ['P1', 'P2']), 'principlesOf: flow and block lists');
const records = [
  ...sliced.map((r) => ({ domain: 'calc', kind: 'quantity', ...r })),
  { domain: 'calc', kind: 'principle', id: 'P1', text: '- id: P1\n  statement: x' },
  { domain: 'calc', kind: 'principle', id: 'P2', text: '- id: P2\n  statement: y' },
];
const slice = selectNorm({ records, touched: new Set(['rate', 'overview']) });
ok(eq(slice.items.map((r) => [r.id, r.why]), [['rate', 'touched'], ['P1', 'cited principle']]), 'selectNorm: touched records, then the principles they cite; non-record ids dropped');
ok(selectNorm({ records, touched: new Set(['rate', 'net']), maxBytes: 80 }).omitted > 0, 'selectNorm: capped on whole records');
const binding = parseBinding(BINDING);
const section = renderNormSection({ binding, ...slice });
ok(section.includes('--- NORM (touched records) ---') && section.includes(`acme/docs@${SHA.slice(0, 12)}`) && section.includes('### shop/calc/rate (quantity, touched)'), 'renderNormSection: header, pinned revision, record refs');
ok(renderNormSection(null) === '' && renderNormSection({ error: 'boom' }).includes('(unavailable: boom)'), 'renderNormSection: off → nothing, failure → said');
ok(renderNormSection({ binding, items: [], omitted: 0 }).includes('no record of calc is labelled'), 'renderNormSection: nothing touched → said');
const msg = buildReviewUserMessage({ full: 'o/r', prNumber: 1, baseRef: 'main', headSha: 'abc', reviewMd: '', requirements: null, norm: section, diffText: 'D' });
ok(msg.includes('--- NORM (touched records) ---') && msg.indexOf('--- NORM') < msg.indexOf('--- CODE DIFF ---'), 'buildReviewUserMessage: the NORM section precedes the diff');

// --- Generated MAP and matrix (in the service repo) are not labels ---
{
  const files = [
    { filename: 'spec/MAP.calc.md', status: 'modified', patch: '@@ -1 +1 @@\n-x\n+| `rate` | @calc("rate") | spec: calc/net |' },
    { filename: 'spec/matrix.json', status: 'modified', patch: '@@ -1 +1 @@\n-x\n+"spec: calc/P1"' },
  ];
  ok(touchedCandidates({ files }).size === 0, 'touchedCandidates: the generated spec/MAP.<domain>.md and spec/matrix.json name no record');
  const g = new RegExp(N.GENERATED_PATTERN);
  ok(g.test('spec/MAP.calc.md') && g.test('spec/matrix.json') && !g.test('spec/notes.md') && !g.test('app/spec/matrix.json'), 'GENERATED_PATTERN: only the two generated shapes at the service root');
}

// --- The spec-check mirror uses the same patterns, byte for byte ---
const py = new URL('../tools/spec-check/spec_check/labels.py', import.meta.url);
const model = new URL('../tools/spec-check/spec_check/model.py', import.meta.url);
if (existsSync(py) && existsSync(model)) {
  const src = readFileSync(py, 'utf8');
  const names = ['SPEC_TAG_PATTERN', 'LABEL_CALL_PATTERN', 'QUOTED_ID_PATTERN', 'BINDING_FILE', 'GENERATED_PATTERN'];
  const pyValue = (n) => (new RegExp(`^${n} = r?"(.*)"$`, 'm').exec(src) || [])[1]?.replace(/\\"/g, '"');
  const drift = names.filter((n) => pyValue(n) !== N[n]);
  ok(!drift.length, `spec-check mirrors the label patterns of norm.mjs${drift.length ? ` (drift: ${drift.join(', ')})` : ''}`);
  const m = readFileSync(model, 'utf8');
  const profiles = Object.entries(N.PROFILE_RECORD_FILES).every(([name, files]) => {
    const block = new RegExp(`"${name}": Profile\\([\\s\\S]*?records=\\{([^}]*)\\}`).exec(m)?.[1] || '';
    const pairs = [...block.matchAll(/"([^"]+)":\s*"([^"]+)"/g)].map((x) => [x[1], x[2]]);
    return eq(Object.fromEntries(pairs), files);
  });
  ok(profiles, 'PROFILE_RECORD_FILES matches spec-check model.PROFILES');
} else {
  ok(false, 'tools/spec-check/spec_check/labels.py and model.py exist');
}

// A binding with no domains (surfaces only, or a platform binding) → no norm, not an error; a broken one with domains throws.
{
  const read = (text) => async () => text;
  const platform = 'service: chat-backend\npaths:\n  code: [src]\n  tests: [tests]\nsurfaces:\n  chat: [src/chat/]\n';
  ok(await N.loadBinding({ token: 't', full: 'o/r', headSha: 'h', read: read(platform) }) === null, 'loadBinding: a platform / surfaces-only binding → null (no norm)');
  let threw = false;
  try { await N.loadBinding({ token: 't', full: 'o/r', headSha: 'h', read: read('product: shop\ndomains:\n  calc:\n') }); } catch { threw = true; }
  ok(threw, 'loadBinding: domains without docs.repo / docs.sha → throws');
  ok(N.parseSurfaceMap(platform).surfaces.chat?.[0] === 'src/chat/', 'parseSurfaceMap reads a platform binding');
}

console.log(`\n${failures ? `FAIL (${failures} failed)` : 'PASS — norm slice'}`);
process.exit(failures ? 1 : 0);
