// Offline tests of ac.mjs: plan header and AC table parsing, the tag and `covers` readers, the plan merge gate,
// AC coverage of one checkout, how a code PR names its plan — and that tools/spec-check mirrors the patterns.
//
//   node bot/ac.test.mjs
import './test-env.mjs'; // template defaults, not the fork's config.local.json
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import * as AC from './ac.mjs';

const {
  acRefsIn, testTagsIn, parsePlanHeader, splitRow, parseVerifier, parseAcTable, casesIn, scanAcTags, planGate, acCoverage, planRefOf,
} = AC;

let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? '✓' : '✗'} ${msg}`); if (!cond) failures++; };

// --- References and tags ---
ok(acRefsIn('x my-plan#AC-3, other#AC-12 foo#AC-1x').join(',') === 'my-plan#AC-3,other#AC-12', 'acRefsIn: <slug>#AC-n tokens, not a longer word');
ok(acRefsIn('Bad#AC-1 a_b#AC-2').length === 0, 'acRefsIn: an upper-case or underscored prefix is not a slug');
ok(testTagsIn('# ac: my-plan#AC-1\n// ac: my-plan#AC-2, my-plan#AC-3\n"""ac:other#AC-4"""').join(',') === 'my-plan#AC-1,my-plan#AC-2,my-plan#AC-3,other#AC-4',
  'testTagsIn: comment, comma list and docstring forms');
ok(testTagsIn('frac: my-plan#AC-1 / mention my-plan#AC-2').length === 0, 'testTagsIn: only an `ac:` tag counts, not a bare mention');

// --- Header ---
const PLAN = `# Plan: x
- **Slug:** add-export
- **Target repos:** svc, ui
- **Requirements:** REQ-12 (refusal is informative), REQ-3   <!-- active -->
- **Spec records:** shop/calc/vat_rate, shop/calc/P1
- **Kind:** hotfix-followup

## 1. Goal & scope
- **Requirements:** REQ-99

## 10. Verification

Some text.

| AC | Basis | Given / When / Then | Verified by |
|---|---|---|---|
| AC-1 | REQ-12 | Given a lower plan, when verify is called, then MISSING_PRIVILEGE | svc: tests/test_gate.py::test_refusal |
| AC-2 | shop/calc/vat_rate | Given …, when …, then … | \`e2e: calc-verify (core)\`; ui: src/a.test.ts |
| AC-3 | §1 | Given the log, when 24 h pass, then \`{ns="a"} \\|= "boom"\` is 0 | signal: \`{ns="a"} \\|= "boom"\` → 0 for 24 h |
| AC-1 | REQ-3 | dup | svc: t |
| AC-4 | free text | x | svc: t |
| AC-5 | REQ-3 | x | ??? |

Engineering checks: typecheck.

## 11. Other
| AC | Basis | Given / When / Then | Verified by |
|---|---|---|---|
| AC-9 | REQ-1 | x | svc: t |
`;
const h = parsePlanHeader(PLAN);
ok(h.slug === 'add-export' && h.requirements.join(',') === 'REQ-12,REQ-3', 'parsePlanHeader: slug, REQ ids only, header lines before the first section');
ok(h.specRecords.join(',') === 'shop/calc/vat_rate,shop/calc/P1', 'parsePlanHeader: spec records as <product>/<domain>/<id>');
ok(h.exception?.kind === 'hotfix-followup', 'parsePlanHeader: `Kind: hotfix-followup` is the hotfix exception');
const hb = parsePlanHeader('- **Behaviour:** undefined — question to owner https://t.example.com/q/7\n');
ok(hb.exception?.kind === 'behaviour-undefined' && hb.exception.link === 'https://t.example.com/q/7', 'parsePlanHeader: `Behaviour: undefined — question to owner <url>`');
ok(parsePlanHeader('- **Kind:** feature\n- **Behaviour:** undefined - ask\n').exception === null, 'parsePlanHeader: any other Kind / Behaviour value is no exception');
ok(parsePlanHeader('- **Requirements:** —\n').requirements.length === 0, 'parsePlanHeader: «—» → no requirements');

// --- AC table ---
ok(splitRow('| a | b \\| c | d |').join('/') === 'a/b | c/d', 'splitRow: `\\|` stays inside the cell');
ok(parseVerifier('e2e: calc-verify (core)').case === 'calc-verify' && parseVerifier('e2e: x').depth === null, 'parseVerifier: e2e with and without depth');
ok(parseVerifier('svc: tests/a.py::t').repo === 'svc' && parseVerifier('signal: q → 0').kind === 'signal' && parseVerifier('???') === null, 'parseVerifier: repo test, signal, garbage');
const tbl = parseAcTable(PLAN);
ok(tbl.found && tbl.rows.map((r) => r.ac).join(',') === 'AC-1,AC-2,AC-3,AC-4,AC-5', 'parseAcTable: rows of section 10 only, first AC-1 kept');
ok(tbl.rows[1].verifiedBy.map((v) => v.kind).join(',') === 'e2e,test' && tbl.rows[1].verifiedBy[0].depth === 'core', 'parseAcTable: several verifiers split on «;», backticks dropped');
ok(tbl.rows[2].gwt.includes('|= "boom"') && tbl.rows[2].verifiedBy[0].kind === 'signal', 'parseAcTable: escaped pipes in a cell survive');
const errs = tbl.errors.map((e) => e.message).join(' / ');
ok(errs.includes('AC-1 is not unique') && errs.includes("AC-4: basis 'free text'") && errs.includes("AC-5: cannot read verifier '???'"),
  'parseAcTable: duplicate id, bad basis and unreadable verifier are errors');
ok(!parseAcTable('## 10. Verification\n\n- tests\n').found && !parseAcTable('# no sections').found, 'parseAcTable: no table / no section → found=false');

// --- e2e cases ---
const ONE = 'id: calc-verify\ntitle: t\ncovers: [REQ-12, shop/calc/vat_rate, add-export#AC-2]  # why\nsteps:\n  - id: not-a-case\n';
ok(JSON.stringify(casesIn(ONE)) === JSON.stringify([{ id: 'calc-verify', covers: ['REQ-12', 'shop/calc/vat_rate', 'add-export#AC-2'] }]), 'casesIn: one mapping, flow list');
const LIST = '- id: a\n  covers:\n    - add-export#AC-1\n    - "REQ-3"\n  steps:\n    - x\n- id: b\n  covers: [\n    add-export#AC-2,\n    REQ-4]\n- id: c\n';
ok(JSON.stringify(casesIn(LIST)) === JSON.stringify([{ id: 'a', covers: ['add-export#AC-1', 'REQ-3'] }, { id: 'b', covers: ['add-export#AC-2', 'REQ-4'] }, { id: 'c', covers: [] }]),
  'casesIn: a list of cases, block and wrapped flow lists, a case without covers');

// --- Scan a checkout ---
const root = mkdtempSync(join(tmpdir(), 'ac-'));
const put = (rel, text) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); };
put('tests/test_gate.py', '# ac: add-export#AC-1\ndef test_refusal(): ...\n# ac: add-export#AC-9\n');
put('e2e/cases/calc.yaml', ONE);
put('README.md', 'Tag tests with `ac: add-export#AC-4`.\n');
put('node_modules/x/index.js', '// ac: add-export#AC-4\n');
put('bin/blob.bin', Buffer.from([0, 1, 2, 97, 99, 58, 32]));
const scan = scanAcTags(root);
ok([...scan.tags.keys()].sort().join(',') === 'add-export#AC-1,add-export#AC-9', 'scanAcTags: tags from code, not from docs, node_modules or binaries');
ok(scan.cases.get('calc-verify')?.path === 'e2e/cases/calc.yaml', 'scanAcTags: e2e cases by id with their path');

// --- Coverage of one repo ---
const cov = acCoverage({ slug: 'add-export', rows: tbl.rows, repo: 'svc', scan });
ok(cov.missing.map((m) => m.ac).join(',') === 'AC-4', 'acCoverage: svc rows without a tag are missing; tagged AC-1 is not');
ok(cov.unknown.map((u) => u.ref).join(',') === 'add-export#AC-9', 'acCoverage: a tag of this plan for an AC the table lacks is unknown');
const covUi = acCoverage({ slug: 'add-export', rows: tbl.rows, repo: 'ui', scan });
ok(covUi.missing.map((m) => `${m.ac}:${m.verifier}`).join(',') === 'AC-2:ui: src/a.test.ts', 'acCoverage: the e2e case in this checkout covers AC-2; the ui test tag is missing');
const scanNoCover = { tags: new Map(), cases: new Map([['calc-verify', { path: 'e2e/cases/c.yaml', covers: ['REQ-12'] }]]) };
ok(acCoverage({ slug: 'add-export', rows: tbl.rows, repo: 'none', scan: scanNoCover }).missing.map((m) => m.why).join() === 'case calc-verify does not cover it',
  'acCoverage: a local e2e case that does not list the AC in covers is missing');
ok(acCoverage({ slug: 'add-export', rows: tbl.rows, repo: 'none', scan: { tags: new Map(), cases: new Map() } }).missing.length === 0,
  'acCoverage: an e2e case outside this checkout is not the bot\'s check');
rmSync(root, { recursive: true, force: true });

// --- Plan merge gate ---
const reqs = [{ id: 'REQ-12', status: 'active' }, { id: 'REQ-3', status: 'proposed' }, { id: 'REQ-3', status: 'active' }];
const g = planGate({ path: 'plans/a.md', text: '- **Requirements:** REQ-12, REQ-3, REQ-5\n', reqs });
ok(g.blocked && g.missing.map((m) => m.id).join(',') === 'REQ-5', 'planGate: active in any product dir counts; a missing REQ blocks');

// --- Plan link of a code PR ---
ok(JSON.stringify(planRefOf('Implements plans/add-export.md (https://github.com/acme/docs/pull/12), slice 2.')) === '{"slug":"add-export","repo":"acme/docs"}',
  'planRefOf: slug and repo from the dev-implement first line');
ok(JSON.stringify(planRefOf('Implements plans/add-export.md.', { fallbackRepo: 'acme/product-docs' })) === '{"slug":"add-export","repo":"acme/product-docs"}',
  'planRefOf: no URL → the configured plans repo');
ok(planRefOf('Implements plans/add-export.md.') === null && planRefOf('a fix', { fallbackRepo: 'r' }) === null, 'planRefOf: no repo or no plan → null');

// --- The spec-check mirror uses the same patterns, byte for byte ---
const py = new URL('../tools/spec-check/spec_check/ac.py', import.meta.url);
if (existsSync(py)) {
  const src = readFileSync(py, 'utf8');
  const names = ['AC_REF_PATTERN', 'TEST_TAG_PATTERN', 'REQ_ID_PATTERN', 'SPEC_REF_PATTERN', 'AC_ID_PATTERN', 'SECTION_REF_PATTERN', 'BEHAVIOUR_UNDEFINED_PATTERN', 'HOTFIX_FOLLOWUP'];
  const pyValue = (n) => (new RegExp(`^${n} = r?"(.*)"$`, 'm').exec(src) || [])[1];
  const drift = names.filter((n) => pyValue(n) !== AC[n]);
  ok(!drift.length, `spec-check mirrors the patterns of ac.mjs${drift.length ? ` (drift: ${drift.join(', ')})` : ''}`);
  const list = (n) => JSON.stringify(((new RegExp(`^${n} = \\(([^)]*)\\)`, 'm').exec(src) || [])[1] || '').match(/"[^"]*"/g)?.map((x) => x.slice(1, -1)));
  ok(list('SKIP_DIRS') === JSON.stringify(AC.SKIP_DIRS) && list('DOC_SUFFIXES') === JSON.stringify(AC.DOC_SUFFIXES), 'spec-check scans the same directories and skips the same documents');
} else {
  ok(false, 'tools/spec-check/spec_check/ac.py exists');
}

console.log(`\n${failures ? `FAIL (${failures} failed)` : 'PASS — acceptance criteria and plan gate'}`);
process.exit(failures ? 1 : 0);
