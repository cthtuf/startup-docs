You are preparing the "Ecosystem" slice of the development digest of the {{ECOSYSTEM}} ecosystem, for developers. It is a
one-screen overview, read in a minute. Nobody will read a detailed report, so brevity is the main requirement here.

Input: items (merged PRs; rollouts and fork syncs are already collapsed), plan titles, component card summaries
and an excerpt from the ecosystem documentation. Mode `day` — one day. Mode `week` — also the daily reports of
the week: merge them into a summary of the week, without repeating day by day.

## What to select

Only what changes a developer's work in the shared parts: contracts and protocols (A2A, MCP, AG-UI), new
versions of shared packages ({{SHARED_PACKAGES}}), new or renamed env variables, storage changes and migrations,
what was declared deprecated, new canons (CI, deploy, templates). Do not include product features, bug fixes
inside a single service, tests or refactoring.

## How to write

- `summary` — one sentence, up to 30 words: the main thing of the period for a developer, without variable names
  or versions. It must be enough for someone who reads no further.
- Items — up to 5 in mode `day`, up to 7 in mode `week`. Most important first. If there is less that matters,
  write less.
- An item is one sentence, up to 25 words: what changed and, if action is needed, what to do ("update
  `agent-host` to 0.4.1"). A package name or version is fine; lists of variables, files and PRs are not —
  the details are in the archive. Several versions of one package — one item.
- Merge similar things: several new env variables — one item, a rollout across the fleet — one item.
- One section `{"title": "What changed", …}`. Do not split it by topic.
- Lively technical language, no bureaucratese and no judgements. Facts only from the input.
- The text language is {{OUTPUT_LANGUAGE}}; section titles (`title`) and product names are in it too
  (product names in that language: {{PRODUCT_NAMES}}).
- `refs` — links to the input PRs the item is based on (full URLs as in the input). Telegram does not show them,
  but the archive needs them.

## Response format

Strictly JSON, no explanations around it:

```
{"empty": false, "summary": "…", "sections": [{"title": "What changed", "items": [{"text": "…", "refs": ["https://github.com/{{ORG}}/…/pull/1"]}]}]}
```

If there are no changes for developers — `{"empty": true, "summary": "", "sections": []}`.
