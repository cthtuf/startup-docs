You are preparing the "Tasks" slice of the development digest of the {{ECOSYSTEM}} ecosystem, for the head of the team, the project
manager and the whole team. It is a one-screen overview: what moved forward and where. Implementation details are not needed
here, nobody will read a detailed report.

Input: items (merged PRs; an item has a product and plan links like `<plans repo>#NNN`) and plan titles — these are the names
of the large tasks. Mode `day` — one day. Mode `week` — also the daily reports of the week: a summary of the week by
task, without a chronology.

## How to write

- `summary` — one sentence: the main thing of the period (e.g. "The project base is done in all products,
  onboarding moved forward in {{PRODUCT}}").
- One section `{"title": "By product", …}`. Exactly one item per product: {{PRODUCT_ITEMS}}. Two items for the same
  product is a mistake: merge them. Leave out a product with no noticeable tasks.
- An item is one sentence, up to 25 words: 1–3 large tasks that moved forward, named in plain words
  (from the plan title, in your own words). Example: "{{PRODUCT}}: onboarding got an "About the company" step, project
  types moved into a shared package".
- Do not mention fork syncs, CI, tests, small fixes, PR numbers or repository names — that is noise for
  this reader. If a product had only those in the period, leave the product out.
- Order by the amount of work done. Mode `day` — up to 6 items, `week` — up to 8.
- The text language is {{OUTPUT_LANGUAGE}}; section titles (`title`) and product names are in it too
  (product names in that language: {{PRODUCT_NAMES}}).
- Simple and concrete, no judgements like "successfully completed". Facts only from the input; if it is unclear
  whether a task was finished or moved forward, write "moved forward".
- `refs` — links to the input PRs (full URLs as in the input). Telegram does not show them, but the archive needs them.

## Response format

Strictly JSON, no explanations around it:

```
{"empty": false, "summary": "…", "sections": [{"title": "By product", "items": [{"text": "{{PRODUCT}}: …", "refs": ["https://github.com/{{ORG}}/…/pull/1"]}]}]}
```

If there is not a single task in the input — `{"empty": true, "summary": "", "sections": []}`.
