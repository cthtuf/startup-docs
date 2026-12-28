// Review in parts (chunks.mjs): splitting a PR into parts, merging the parts' reviews.
//
//   node bot/chunks.test.mjs
import './test-env.mjs';
import { hunksOf, splitFile, planParts, seenFiles, partDiffText, partSection, mergePartReviews, buildSynthesisUserMessage, mapLimit, fileBlock } from './chunks.mjs';

let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? '✓' : '✗'} ${msg}`); if (!cond) failures++; };

const hunk = (start, n) => `@@ -${start},1 +${start},${n} @@\n${Array.from({ length: n }, (_, i) => `+l${start}-${i}`).join('\n')}`;
const file = (filename, patch, extra = {}) => ({ filename, status: 'modified', additions: 10, deletions: 0, patch, ...extra });

ok(hunksOf(`${hunk(1, 2)}\n${hunk(9, 2)}`).length === 2 && hunksOf('').length === 1, 'hunksOf: split on @@');
const two = file('big.js', `${hunk(1, 30)}\n${hunk(50, 30)}`);
const pieces = splitFile(two, fileBlock(file('big.js', hunk(1, 30))).length + 40);
ok(pieces.length === 2 && pieces.every((p) => p.filename === 'big.js') && pieces[0].part === '1/2' && pieces[1].patch.startsWith('@@ -50'), 'splitFile: a file over the limit → pieces on hunk boundaries');
ok(splitFile(file('one.js', hunk(1, 200)), 50).length === 1, 'splitFile: one hunk over the limit stays whole');
ok(splitFile(file('s.js', hunk(1, 2)), 10000).length === 1, 'splitFile: a small file is untouched');

const files = [file('z/last.js', hunk(1, 20)), file('a/first.js', hunk(1, 20)), file('package-lock.json', hunk(1, 500)), file('m/mid.js', hunk(1, 20)), { filename: 'logo.png', status: 'added', additions: 0, deletions: 0 }];
const limit = fileBlock(files[0]).length * 2 + 10;
const plan = planParts(files, { maxChars: limit, maxParts: 5, skip: (n) => n === 'package-lock.json' });
ok(plan.parts.length === 2 && plan.parts[0].map((f) => f.filename).join(',') === 'a/first.js,m/mid.js' && plan.parts[1][0].filename === 'z/last.js' && !plan.left.length,
  'planParts: path order, greedy up to maxChars, skipped and patch-less files not placed');
const capped = planParts(files, { maxChars: limit, maxParts: 1, skip: (n) => n === 'package-lock.json' });
ok(capped.parts.length === 1 && capped.left.join(',') === 'z/last.js', 'planParts: over maxParts → left');
ok(planParts(files, { maxChars: Infinity, maxParts: 1 }).parts[0].length === 4, 'planParts: no limit → one part');
const seen = seenFiles(plan.parts, plan.left);
ok(seen.has('a/first.js') && seen.has('z/last.js') && !seen.has('package-lock.json'), 'seenFiles: placed files');
const split = planParts([two], { maxChars: pieces[0] ? fileBlock(pieces[0]).length + 5 : 100, maxParts: 1 });
ok(!seenFiles(split.parts, split.left).has('big.js') && split.left.includes('big.js'), 'seenFiles: a file with a piece left is not seen');
ok(partDiffText(plan.parts[0]).includes('### a/first.js') && partDiffText(plan.parts[0]).includes('### m/mid.js'), 'partDiffText: blocks of the part');

ok(partSection({ index: 0, total: 1, part: [], files }) === '', 'partSection: one part → nothing');
const sec = partSection({ index: 1, total: 2, part: plan.parts[1], files });
ok(sec.includes('part 2 of 2') && sec.includes('[this part] z/last.js') && sec.includes('- a/first.js'), 'partSection: position + all files, this part marked');

const r = (verdict, comments = [], extra = {}) => ({ verdict, summary: `${verdict} summary`, comments, ...extra });
const c1 = { path: 'a.js', line: 1, body: 'x' };
const m = mergePartReviews([r('approve'), r('request_changes', [c1]), r('comment', [c1], { needs_human_reason: 'ask' })]);
ok(m.verdict === 'request_changes' && m.comments.length === 1 && m.needs_human_reason === 'ask', 'mergePartReviews: worst verdict, findings deduplicated, questions kept');
ok(m.summary.includes('**Part 2.**'), 'mergePartReviews: without synthesis the parts\' summaries');
const ms = mergePartReviews([r('approve')], r('comment', [{ path: 'b.js', line: 2, body: 'cross' }], { summary: 'whole PR' }));
ok(ms.verdict === 'comment' && ms.summary === 'whole PR' && ms.comments[0].body === 'cross', 'mergePartReviews: the synthesis summary and its cross-part findings');
ok(mergePartReviews([r('approve'), r('approve')]).verdict === 'approve', 'mergePartReviews: all approve → approve');

const syn = buildSynthesisUserMessage({ full: 'acme/x', prNumber: 3, files, parts: plan.parts, reviews: [r('approve'), r('request_changes', [c1])], prDescription: 'Adds X' });
ok(syn.includes('FINAL PASS') && syn.includes('### Part 2: z/last.js') && syn.includes('a.js:1') && syn.includes('Adds X'), 'buildSynthesisUserMessage: parts, findings, description');

let inFlight = 0;
let peak = 0;
const res = await mapLimit([1, 2, 3, 4, 5], 2, async (x) => { inFlight++; peak = Math.max(peak, inFlight); await new Promise((s) => setTimeout(s, 5)); inFlight--; return x * 2; });
ok(res.join(',') === '2,4,6,8,10' && peak === 2, 'mapLimit: order kept, at most n in flight');

const blocked = Promise.withResolvers();
const error = new Error('provider unavailable');
const started = [];
let settled = false;
const stopped = mapLimit([1, 2, 3], 2, async (item) => {
  started.push(item);
  if (item === 1) throw error;
  await blocked.promise;
}).catch((cause) => { settled = true; return cause; });
await new Promise(setImmediate);
ok(!settled && started.join(',') === '1,2', 'mapLimit: a failure stops new parts and waits for the in-flight part');
blocked.resolve();
ok(await stopped === error && started.join(',') === '1,2', 'mapLimit: the original provider error propagates after the other part settles');

console.log(`\n${failures ? `FAIL (${failures} failed)` : 'PASS — review in parts'}`);
process.exit(failures ? 1 : 0);
