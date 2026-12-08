// Requirement front matter: the bot's parser (parseRequirementFile of review.mjs) against the shared fixtures of
// tools/spec-check/tests/fixtures/req-frontmatter/. tools/spec-check parses the same files against the same
// expected.json (tests/test_frontmatter.py), so the bot and spec-check read a requirement the same way.
//
//   node bot/req-frontmatter.test.mjs
import './test-env.mjs'; // template defaults, not the fork's config.local.json
import { readdirSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { parseRequirementFile } from './review.mjs';

const dir = new URL('../tools/spec-check/tests/fixtures/req-frontmatter/', import.meta.url);
let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? '✓' : '✗'} ${msg}`); if (!cond) failures++; };

const expected = JSON.parse(readFileSync(new URL('expected.json', dir), 'utf8'));
const fixtures = readdirSync(dir).filter((f) => f.endsWith('.md')).sort();
ok(isDeepStrictEqual(fixtures, Object.keys(expected).sort()), 'every fixture has an expected result, and only fixtures do');
for (const name of fixtures) {
  const got = parseRequirementFile(readFileSync(new URL(name, dir), 'utf8'), name);
  if (got) {
    ok(got.path === name, `${name}: path is passed through`);
    delete got.path;
  }
  ok(isDeepStrictEqual(got, expected[name] ?? null), `${name}: parsed as expected.json says${got ? '' : ' (no requirement)'}`);
}

console.log(`\n${failures ? `FAIL (${failures} failed)` : 'PASS — requirement front matter'}`);
process.exit(failures ? 1 : 0);
