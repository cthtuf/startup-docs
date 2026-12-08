# plans — implementation plans (review gate)

One file, one plan: `plans/<slug>.md`. A plan describes **what changes and how** in the target
repositories, goes through engineer review as a pull request and, once merged, becomes **permission to
build**. Code for a non-trivial task is not written without a merged plan.

A fork writes its plans in its own working language; this README and the example are inherited from
upstream and stay in English.

## Why a gate

A product on the platform is dozens of repositories with shared seams: identity, billing, A2A contracts,
deployment, shared data. A change that does not see a seam breaks things the task author could not have
foreseen. The gate brings the seams to light before the code: a non-engineer (PM, domain expert, agent)
drives the task through the system, while the engineer stays the architect and reviewer.

**When a plan is required.** Any task that touches at least one seam from sections 4–8 below, more than
one repository, or a public contract. **When you can skip the plan.** A local change in one repository
with no effect on auth, billing, A2A, deployment or data (copy, a one-line fix). When in doubt — plan.

## Lifecycle

```mermaid
flowchart LR
  I[Idea / problem<br/>in the tracker] --> P[plan: branch plan/&lt;slug&gt;<br/>PR to docs]
  P --> R{review}
  R -->|comments| P
  R -->|merge| C[code: branches feat/&lt;slug&gt;<br/>PRs to target repos]
  C --> V[verification per section 10<br/>deploy, E2E]
```

1. The author (a person or an agent) builds the plan from **fresh** `ecosystem/` documentation and the
   **current** code of the target repositories, puts it into `plans/<slug>.md` on a `plan/<slug>` branch
   and opens a PR.
2. The reviewer comments in the PR. The author edits the plan or replies in the thread. Iterate until merge.
3. A merged plan is the input for implementation: code branches are named `feat/<slug>` (or
   `fix/<slug>`), code PRs link to the plan, and the plan links to the code PRs.
4. Plans are **not deleted** after implementation: they are the history of approved decisions. An
   outdated plan is marked at the top with `> SUPERSEDED (date): → <new plan>`.

## Header

The first lines of the file are machine-readable: the implementation tool parses them.

```markdown
# Plan: <title>
- **Slug:** <kebab-slug>                 <!-- = file name, branch plan/<slug>, code branches feat/<slug> -->
- **Target repos:** repo-a, repo-b       <!-- exact component names from the company's component map -->
- **Architecture version:** v1           <!-- the ecosystem/ version we build against (v1, v1.1 …) -->
- **Idea:** <link to the idea or problem in the tracker>   <!-- optional in the template, required in a fork with a tracker -->
- **Requirements:** REQ-n, REQ-m         <!-- requirements from requirements/ the change must meet, "—" if none -->
- **Spec records:** <product>/<domain>/<id>, …   <!-- norm records from spec/ the plan touches or activates, "—" if none -->
```

`Slug`, `Target repos` and `Architecture version` are always required. A bugfix plan names the bug record in
place of `Idea`.

- **Requirements** must be `active` in `requirements/` on the default branch before the plan merges — see
  [Merge gate](#merge-gate).
- **Spec records** are referenced as `<product>/<domain>/<id>` ([spec/README.md](../spec/README.md#referencing-a-record)).
  A `proposed` record the plan activates is set to `status: active` in the same plan PR, with `depends_on` and
  `stage` filled in ([lifecycle](../spec/README.md#lifecycle)): merging the plan puts it into force.
- Two optional lines mark the exceptions to the merge gate, each with exactly this text:
  - `- **Kind:** hotfix-followup` — the plan and root-cause analysis written after a hotfix that already shipped;
  - `- **Behaviour:** undefined — question to owner <url>` — a bugfix whose correct behaviour no requirement
    defines; `<url>` is the open question to the product owner, and the plan waits for the answer.

## Required sections

Every section is present, even if the answer is "no impact" (with one sentence why).

| # | Section | What goes in it | Basis in the canon |
|---|---|---|---|
| 1 | **Goal & scope** | the goal in one paragraph, boundaries, what is out of scope, open product questions (as links, not decisions) | — |
| 2 | **Docs basis** | the exact `ecosystem/<version>/…` files the plan relies on | [ecosystem/](../ecosystem/README.md) |
| 3 | **Change outline** | steps and files per repository; slices with an overlap map | — |
| 3a | **What we reuse** | for each new field, status, table, endpoint, flag — which existing mechanism was checked and why it does not fit (or why it was chosen) | [01](../ecosystem/v1/01-architecture.md) |
| 4 | **Auth impact** | IdP, OIDC, claims, JWT validation, API keys, scopes | [02](../ecosystem/v1/02-authentication.md) |
| 5 | **Billing impact** | features, privileges, usage metrics, LLM gateway keys, pricing plans, state cache | [03](../ecosystem/v1/03-billing-and-entitlements.md) |
| 6 | **A2A / contract impact** | agent card, envelope, statuses, output modes, `confirm_mode`, registry, MCP | [04](../ecosystem/v1/04-a2a-conventions.md), [05](../ecosystem/v1/05-agent-registry-and-routing.md), [10](../ecosystem/v1/10-mcp-surfaces.md) |
| 7 | **Deploy impact** | new service or scope, runtime secrets, ingress, CI/CD, fork configuration | [07](../ecosystem/v1/07-tenancy-products-contours.md) |
| 8 | **Data & migrations** | schemas, migrations, backfills, shared databases, queues, retention | [08](../ecosystem/v1/08-state-and-queues.md), [09](../ecosystem/v1/09-files-and-artifacts.md) |
| 9 | **Blast radius & sign-off** | what breaks on a mistake, what needs an engineer's sign-off, how each requirement from the header is met | — |
| 10 | **Verification** | the [acceptance-criteria table](#acceptance-criteria), then the engineering checks: typecheck, linters, chart and terraform plans | — |

### Section rules

- **The goal is binding, the mechanism is a hypothesis.** If the mechanism proposed in the idea
  duplicates or conflicts with an existing one (a field already carries this state, there is a status
  with room for a new value, there is a helper or a table), the plan names it with `file:line` and
  proposes reuse instead of silently building a duplicate. A duplicating option, if it stays in the
  plan, is called a duplicate.
- **A product gap is not the author's decision.** Behaviour the idea does not define (what the user sees,
  who can do what, what it costs, what happens in an edge case) is raised as a question to the product
  owner. A blocking question stops the plan; minor ones are listed in section 1 as links.
- **Slices and overlaps.** If the change ships in several PRs, each slice has two lines: **"Files"** and
  **"Shared points"** (migration number, schema or catalog version, lock file, agent registry, component
  map), stating which slice bumps the shared point. Section 3 ends with a "slice → files → shared points"
  map and a conclusion: which slices go in a chain or a single PR, which in parallel. A one-line plan says
  "one slice" in one line.
- **Depth proportional to risk.** Broad for a low-risk UI change, deep for auth, billing,
  infrastructure and A2A contracts. References: `file:line` for code, `ecosystem/<version>/<file>` for
  the canon.
- **A new agent** has its own plan shape: scaffold from the agent template and the closest reference
  agent, cognition, billing (feature, privilege, metric), card and registry, deployment. Checklist —
  [05 §8](../ecosystem/v1/05-agent-registry-and-routing.md#8-adding-an-agent).
- **A UI-heavy change** comes with a visual plan (mockups and screenshots per surface) in
  `plans/<slug>/`, reviewed in the same PR.

## Acceptance criteria

Section 10 opens with one table. It is the plan's definition of done: tests, e2e cases and the reviewer bot
refer to its rows.

```markdown
| AC | Basis | Given / When / Then | Verified by |
|---|---|---|---|
| AC-1 | REQ-12 | Given an organization on a lower plan, when it calls `verify`, then the refusal names the plan that includes it | calc-agent: tests/test_skill_privileges.py::test_verify_refusal |
| AC-2 | example/calc/amount_without_vat | Given a stored amount of 120.00 at 20 %, when the report is built, then it shows 100.00 | e2e: calc-verify-pro (core) |
```

- **AC** — `AC-<n>`, unique in the plan. Numbers are never reused or renumbered once the plan is merged: tests
  cite them. A dropped criterion leaves a gap.
- **Basis** — what the criterion proves: a requirement from the header (`REQ-n`), a spec record from the header
  (`<product>/<domain>/<id>`), or, when no requirement or record stands behind it, a section of this plan
  (`§3`).
- **Given / When / Then** — one observable outcome, precise enough to test. A literal `|` in a cell is written `\|`.
- **Verified by** — one or more items separated by `;`:
  - `<repo>: <test id>` — a test in a repository from `Target repos` (file, plus `::name` when known);
  - `e2e: <case id> (<depth>)` — an e2e case and the depth it runs at (`smoke` | `core` | `deep`);
  - `signal: <query> → <expected> (<window>)` — a post-deploy check of logs or metrics; bugfix plans only,
    `dev-bugfix-verify` runs it.

Rules:

- Every requirement in the header has at least one criterion with it as `Basis`; a `Basis` that is a REQ or a
  spec record is listed in the header.
- **Tests and e2e cases name their criterion.** The test that verifies `AC-n` carries the tag
  `ac: <plan-slug>#AC-n` in a comment, its docstring or its name; several criteria are a comma list
  (`ac: add-export#AC-1, add-export#AC-2`). An e2e case lists `<plan-slug>#AC-n` in its `covers`
  (dev-e2e `references/case-schema.md`). The tag lives in code, not in documentation: `.md`, `.mdx` and `.rst`
  files and dependency trees are not scanned.
- Engineering checks with no observable outcome (typecheck, lint, `terraform plan`) follow the table as a list.

The patterns live in [`bot/ac.mjs`](../bot/ac.mjs), mirrored by `tools/spec-check` (a test fails on drift).
Two checks use them:

- `spec-check ac --docs . --plan <slug> --repo <name>=<path> … [--complete]` — every row whose `Verified by`
  names a given repository has its tag there, an `e2e:` case found in a given repository lists its row in
  `covers`, no tag points to a criterion the plan does not have, the header requirements are covered. With
  `--complete` the given checkouts are all of the plan's: a row naming another repository and an `e2e:` case
  found nowhere are findings too. Without `--repo` it checks the table only. `dev-gate` runs it per repository
  before each PR and with `--complete` before the work is called done.
- The reviewer bot on a code PR that names its plan (`Implements plans/<slug>.md (<plan PR url>)` in the body)
  checks the rows that name that repository; a missing tag blocks the review.

## Merge gate

A plan can be written and reviewed while its requirements are still in open `req:` PRs. It cannot be merged
while any requirement in its header is missing from `requirements/` on the default branch or is not
`active`: merging the requirement PR is what activates it. The reviewer bot checks this on every plan PR
without the LLM and returns `request_changes` with the list.

The two header markers from [Header](#header) turn the block into a note: `Kind: hotfix-followup` (the fix
already shipped; the plan is checked after the fact) and `Behaviour: undefined — question to owner <url>`.

In a fork with `review.strictSince` set, PRs opened before that date get the gate, the AC table and AC coverage as a note, not a block.

## What needs an engineer's sign-off

A plan that touches any of the following names it in section 9, and a non-engineer does not merge such a
plan on their own:

- **infrastructure** — cluster, secrets, databases, DNS, IaC scopes;
- **billing** — pricing plans, metrics, features, LLM gateway keys (money and access);
- **auth** — IdP flows, OIDC, JWT validation, claims, scopes;
- **A2A contracts** — agent card, message and status shape (propagates across orchestrators and agents);
- **deploying from an unmerged branch** — allowed only for verification before merge and rolled back by
  the next `main` rollout.

## Attachments

Screenshots, mockups, exports, calculations and other plan artifacts live in `plans/<slug>/` next to the
plan file and are reviewed in the same PR. File names are meaningful (`screens/01-catalog-empty.png`),
with no personal data or secrets. Heavy binaries (videos, dumps) are not committed to git: the plan links
to storage.

## Example

[`example-add-agent-capability.md`](example-add-agent-capability.md) — a made-up but complete plan in this
format: a new capability of an existing calculation agent with a separate privilege.
