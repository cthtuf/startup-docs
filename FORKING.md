# Forking and syncing

How to create a fork of this repository and how to keep it in sync with upstream. Agents asked to fork or
sync follow this document step by step.

## Fork model

```
startup-docs                    the method template (this repository)
   └─ <company>-docs            company docs: method canon + own versions/deltas + platform plans
        ├─ <product-a>-docs     product docs: inherit the company's ecosystem + product plans
        └─ <product-b>-docs
```

- **The template** holds what does not change when the company or provider changes: ports, contracts,
  rules, process scaffolding. It contains no brands, domains, pricing plans or product names.
- **Company docs** are a fork of the template. They add their own delta version on top of the canon (for
  example, `v1.1/` with the specifics of their contours), platform plans, `requirements/all/` and the bot
  configuration.
- **Product docs** are a fork of the company docs. They write only `plans/`, `requirements/<product>/`,
  `spec/<product>/` and, if needed, `products/<product>/`. A product fork does not edit `ecosystem/` or `bot/`: those come
  down by sync.

## Language model

- **Upstream is English.** Agents and people read the English canon.
- **A fork does not translate inherited files** — `ecosystem/` (the template's versions), `bot/`,
  `plans/README.md`, `plans/example-*.md`, `requirements/README.md`, `spec/README.md`, `spec/profiles/`, the rule sections of
  `i18n/glossary.md`, `REVIEW.md`'s base text, this file. A translated inherited file turns every upstream
  sync into a whole-file conflict.
- **The fork's own content is written in the fork's working language**: its version deltas
  (`ecosystem/vX.Y/`), its plans in `plans/`, `requirements/`, `spec/`, `products/`, and its glossary tables in
  `i18n/glossary.md`.
- **The review bot's output language** is set by `PLATFORM_LOCALE` in the fork's bot configuration
  (default `en`; for example, `ru`). It changes what the bot writes, not what the fork has to translate.

## 1. Create a fork

1. **Fork the repository** on GitHub into the company's organization (`<company>-docs`), then add the
   source as `upstream`:
   ```bash
   git clone <url of your fork> <company>-docs && cd <company>-docs
   git remote add upstream <url of the repository you forked>
   ```
   If the organization already has a fork in this fork network, GitHub will not create a second one. Then
   create an empty repository instead, clone it and add the same remote:
   ```bash
   git clone <url of the new empty repository> <company>-docs && cd <company>-docs
   git remote add upstream <url of the repository you forked>
   git pull upstream main
   git push -u origin main
   ```
   Sync works the same way in both cases.
2. **Fill in what the company fork owns** (in its working language):
   - its **version delta** — for example, `ecosystem/v1.1/` with its contours, providers and product names
     (see the [versioning rule](ecosystem/README.md#versioning-rule)); never edit `ecosystem/v1/` itself;
   - **platform plans** in `plans/`;
   - **`requirements/`** (`requirements/all/`, then per product), with the index in
     `requirements/README.md`;
   - **norm records** in `spec/all/` and per product (see [spec/README.md](spec/README.md));
   - the **bot configuration** (`bot/config.local.json` and repository/organization variables, see
     [`bot/README.md`](bot/README.md)), including `PLATFORM_LOCALE` for the bot's output language;
   - the **`REVIEW.md` overlay** — repository-specific refinements on top of the base text;
   - its **glossary tables** in `i18n/glossary.md` (platform terms, product names, domain terms).
3. **Register the fork in the skills.** In the company's fork of the skills repository, put the fork's
   `owner/name` into `notion-itsm.md` § Scope: `docs repo` for this docs fork, and `platform docs repo`
   for the company-level docs. The skills read plans, requirements and `ecosystem/` from there.
4. **Product docs forks** follow the same steps, forking the company docs fork instead of the template
   (`upstream` = the company docs). They fill only `plans/`, `requirements/<product>/`, `spec/<product>/` and, if needed,
   `products/<product>/`, and register themselves as `docs repo` in the product's scope of the skills.

## 2. Sync with upstream

Upstream changes arrive through a **sync PR**, not a button:

```bash
git fetch upstream
git switch -c sync/upstream-$(date +%Y-%m-%d) origin/main
git merge --no-ff upstream/main        # merge, not rebase: the fork's history is not rewritten
git push -u origin HEAD                # then a PR sync/upstream-* → main, reviewed like any PR
```

- **Never press GitHub's "Sync fork" button** in forks: it merges straight into `main` without review and
  hides conflicts inside the fork's local edits.
- Conflicts in `plans/`, `requirements/`, `spec/` and `products/` cannot come from the template: it does not
  fill them (apart from the READMEs, the profiles and the examples).

### Resolving conflicts

Conflicts are resolved **by meaning, file by file** — never with a blanket strategy (`-X ours`,
`-X theirs`, a `merge=ours` attribute).

- **Inherited territory** (`ecosystem/v1`, `bot/`) → **upstream wins.** A fork edit there moves into the
  fork's own delta or plan, or is proposed upstream as a PR.
- **Fork-owned files** (its deltas, plans, requirements, products, bot configuration, the `REVIEW.md`
  overlay, glossary tables) → **keep the fork's values, take upstream's new structure** (new sections,
  fields, keys).
- **Write in the sync PR body how each conflicted file was resolved.**

### Forks with live work

When a fork with live work first syncs this upstream, set `review.strictSince` to the sync merge date in its
`bot/config.local.json` (e.g. `"review": { "strictSince": "2026-12-08" }`). Plans and code PRs opened before
that date are not blocked by the plan merge gate, the acceptance-criteria table or AC coverage; the bot posts
those findings as a note instead (`bot/README.md`, `review.strictSince`).
