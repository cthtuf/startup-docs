// Review in parts: a pull request whose diff does not fit one LLM request is split into parts that do, each part is
// reviewed on its own (with its own changed-file bodies), and a synthesis pass writes the review of the whole PR
// from the parts' summaries and findings — adding only what spans parts. The bot then reads every changed line
// instead of approving a PR it saw a slice of (the coverage gate in review.mjs blocks what is still unseen).
//
// Pure functions; review.mjs does the I/O (patches from git, the LLM calls).

// One file of the diff as the reviewer sees it (same shape as core.mjs buildDiffText). Pure.
export const fileBlock = (f) => `### ${f.filename} (${f.status}${f.part ? `, part ${f.part}` : ''}, +${f.additions}/-${f.deletions})\n${f.patch || '(no textual patch)'}`;

// A patch → its hunks (each starts with "@@"). Pure.
export function hunksOf(patch) {
  const out = [];
  for (const line of String(patch || '').split('\n')) {
    if (line.startsWith('@@') || !out.length) out.push([line]);
    else out.at(-1).push(line);
  }
  return out.map((h) => h.join('\n'));
}

// A file whose block is over maxChars → pieces on hunk boundaries, each under maxChars where a hunk allows
// (a single hunk over the limit stays one piece: cutting inside a hunk would make it unreadable). Pure.
export function splitFile(f, maxChars) {
  if (fileBlock(f).length <= maxChars) return [f];
  const pieces = [];
  let cur = [];
  const flush = () => { if (cur.length) pieces.push(cur.join('\n')); cur = []; };
  for (const h of hunksOf(f.patch)) {
    const next = [...cur, h].join('\n');
    if (cur.length && fileBlock({ ...f, patch: next, part: '99/99' }).length > maxChars) flush();
    cur.push(h);
  }
  flush();
  return pieces.map((patch, i) => ({ ...f, patch, part: `${i + 1}/${pieces.length}` }));
}

// Files → parts of at most maxChars of diff each (greedy, in path order so a directory stays together), at most
// maxParts parts. `skip(filename)` — files nobody reviews (lockfiles, binaries): listed, not placed. Returns
// { parts: [[file…]…], left: [filename…] } — `left` are the files (or pieces) that did not fit maxParts. Pure.
export function planParts(files, { maxChars, maxParts = 1, skip = () => false } = {}) {
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : Infinity;
  const pieces = [...(files || [])]
    .filter((f) => !skip(f.filename) && f.patch)
    .sort((a, b) => a.filename.localeCompare(b.filename))
    .flatMap((f) => (Number.isFinite(limit) ? splitFile(f, limit) : [f]));
  const parts = [];
  const left = new Set();
  let cur = [];
  let size = 0;
  for (const p of pieces) {
    const len = fileBlock(p).length + 2;
    if (cur.length && size + len > limit) { parts.push(cur); cur = []; size = 0; }
    if (parts.length >= maxParts) { left.add(p.filename); continue; }
    cur.push(p);
    size += len;
  }
  if (cur.length) {
    if (parts.length < maxParts) parts.push(cur);
    else cur.forEach((p) => left.add(p.filename));
  }
  return { parts, left: [...left] };
}

// The filenames every one of whose pieces made it into a part. Pure.
export function seenFiles(parts, left = []) {
  const gone = new Set(left);
  return new Set(parts.flat().map((p) => p.filename).filter((n) => !gone.has(n)));
}

export const partDiffText = (part) => part.map(fileBlock).join('\n\n');

// The prompt section that tells the reviewer it sees one part of a bigger PR. Pure.
export function partSection({ index, total, part, files }) {
  if (total <= 1) return '';
  const mine = new Set(part.map((p) => p.filename));
  const list = (files || []).map((f) => `- ${mine.has(f.filename) ? '[this part] ' : ''}${f.filename} (+${f.additions}/-${f.deletions})`).join('\n');
  return `\n\n--- REVIEW IN PARTS: this is part ${index + 1} of ${total} ---\n` +
    'The pull request is too large for one request, so it is reviewed in parts; each part is reviewed separately and a ' +
    'final pass merges them. Review THIS part\'s diff fully (findings anchor only to its files). If something here looks ' +
    'wrong only because of a change you cannot see (another part), say so in the summary instead of a finding.\n' +
    `All changed files of the PR:\n${list}`;
}

const RANK = { approve: 0, comment: 1, request_changes: 2 };

// The parts' parsed reviews → one: the worst verdict, every finding (deduplicated by path:line:body), the human
// questions joined. The summary comes from the synthesis pass (or the parts' summaries joined). Pure.
export function mergePartReviews(reviews, synthesis = null) {
  const all = [...(reviews || []), ...(synthesis ? [synthesis] : [])].filter(Boolean);
  const verdict = all.reduce((v, r) => ((RANK[r.verdict] ?? 1) > (RANK[v] ?? 0) ? r.verdict : v), 'approve');
  const seen = new Set();
  const comments = [];
  for (const r of all) {
    for (const c of r.comments || []) {
      const key = `${c.path}:${c.line}:${String(c.body || '').slice(0, 200)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      comments.push(c);
    }
  }
  const reasons = [...new Set(all.map((r) => String(r.needs_human_reason || '').trim()).filter(Boolean))];
  const summary = synthesis?.summary
    || (reviews || []).map((r, i) => `**Part ${i + 1}.** ${String(r.summary || '').trim()}`).join('\n\n');
  return {
    verdict, comments, summary,
    ambiguous: all.some((r) => r.ambiguous),
    ...(reasons.length ? { needs_human_reason: reasons.join(' ') } : {}),
  };
}

// The synthesis request: the parts' summaries and findings, the full file list and the PR description. Pure.
export function buildSynthesisUserMessage({ full, prNumber, files, parts, reviews, prDescription = '' }) {
  const list = (files || []).map((f) => `- ${f.filename} (${f.status}, +${f.additions}/-${f.deletions})`).join('\n');
  const body = reviews.map((r, i) => {
    const names = [...new Set(parts[i].map((p) => p.filename))].join(', ');
    const findings = (r.comments || []).map((c) => `  - ${c.path}:${c.line} [${c.severity || '?'}] ${String(c.body || '').replace(/\s+/g, ' ').slice(0, 400)}`).join('\n');
    return `### Part ${i + 1}: ${names}\nVerdict: ${r.verdict}\n${String(r.summary || '').trim()}\nFindings:\n${findings || '  (none)'}`;
  }).join('\n\n');
  return `Repository: ${full} (PR #${prNumber})\n\n` +
    '--- FINAL PASS OF A REVIEW IN PARTS ---\n' +
    `The pull request was too large for one request and was reviewed in ${reviews.length} parts. Write the review of the ` +
    'WHOLE pull request in the usual JSON: a summary of the whole change (what it does, the parts\' main findings, the ' +
    'overall risk), the verdict, and in `comments` ONLY findings that span parts — an interface changed in one part and ' +
    'used inconsistently in another, a counterpart missing elsewhere, a part\'s doubt that another part resolves or ' +
    'confirms. Never repeat a part\'s finding: they are posted as they are.\n' +
    (prDescription ? `\n--- PR DESCRIPTION ---\n${prDescription}\n` : '') +
    `\n--- ALL CHANGED FILES ---\n${list}\n\n--- PARTS ---\n${body}`;
}

// Run `fn` over items with at most `n` in flight; results in input order.
export async function mapLimit(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  let failed = false;
  let failure;
  const worker = async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i], i);
      } catch (error) {
        if (!failed) failure = error;
        failed = true;
      }
    }
  };
  // In-flight parts must finish saving their results before the caller releases the review.
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, worker));
  if (failed) throw failure;
  return out;
}
