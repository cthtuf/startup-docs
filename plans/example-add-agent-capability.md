# Plan: Calculation agent — new "check a finished calculation" skill with a separate privilege
- **Slug:** example-add-agent-capability
- **Target repos:** calc-agent, agent-sdk, billing-catalog, product-a-chat-backend
- **Architecture version:** v1
- **Idea:** <link to the idea in the tracker>
- **Requirements:** REQ-1 (amounts are shown without VAT)
- **Spec records:** example/calc/vat_rate, example/calc/amount_without_vat

> A made-up example for the template: repository, feature and metric names are illustrative. It shows
> the shape of a plan, the depth of its sections and how a plan links to the canon.

## 1. Goal & scope

Today the calculation agent has one skill — `calc` (a calculation from input parameters). Product A users
send finished calculations from third-party software and ask to check them. Goal: add a `verify` skill to
the agent (checking a finished calculation from a file) and sell it as a separate privilege in Product A's
higher pricing plans, without changing access to `calc`.

In scope: the skill in the agent, the privilege in Product A's plan catalog, a showcase tile, routing.
Out of scope: a new agent, a separate feature for verification, UI changes, verification in other products.

Open product questions: none. The decisions "which plans include the skill" and "what a check costs" were
made in the idea (the "Pro" and "Team" plans; priced via the `calc_verify` metric at the plan's rate).

## 2. Docs basis

- `ecosystem/v1/03-billing-and-entitlements.md` §5 (a skill is a privilege inside the agent's feature), §6, §7, §8, §11
- `ecosystem/v1/04-a2a-conventions.md` §1 (per-skill billing, two barriers), §2 (`showcase/v1`, `routing/v1`), §4
- `ecosystem/v1/05-agent-registry-and-routing.md` §3 (tools from the card's skills), §7
- `ecosystem/v1/09-files-and-artifacts.md` §4 (attachment manifest), §6 (report artifact)
- `ecosystem/v1/11-i18n-and-user-settings.md` §4 (card translations)

## 3. Change outline

**Slice 1 — codes in the SDK contract** (`agent-sdk`)
- Add the `calc-verify-allowed` privilege to the contract's privilege list; leave the `calc-agent`
  feature alone. Generate `BillingPrivilegeCode`, patch release of the SDK (TS and Python).
- **Files:** `contract/feature-codes.json`, generated types, `CHANGELOG`.
- **Shared points:** SDK package version (bumped by this slice).

**Slice 2 — plan catalog** (`billing-catalog`)
- In Product A's "Pro" and "Team" plans add the `calc-verify-allowed` privilege **inside** the
  `calc-agent` feature; the `calc_verify` usage metric priced per plan. The plans' product tag does not
  change.
- After the catalog is applied — force-refresh the contour's organization snapshots (03 §11), before
  slice 3 rolls out.
- **Files:** the contour's plan catalog definition.
- **Shared points:** catalog version (bumped by this slice).

**Slice 3 — the skill in the agent** (`calc-agent`)
- Card: a `verify` skill in `skills`, an entry in `x-agent.skills.verify.billing` with
  `feature: calc-agent`, `privilege: calc-verify-allowed`, `metricCode: calc_verify`;
  `x-agent.skillsIo.verify` — input: an attachment reference (`chat-attachment:`/`project-attachment:`
  from `context_refs`), output: a verdict and a list of discrepancies.
- `skill → privilege` mapping in the skill branch: `verify` → `calc-verify-allowed`; `calc` and others
  default to the agent privilege. `assertExecutionAllowed` in the skill branch.
- The verdict recomputes the key values by the norm records `example/calc/vat_rate` and
  `example/calc/amount_without_vat`: the discrepancy table shows amounts without VAT, as the calculation does.
- Cognition: intent (structured `intent.params` is validated by schema; raw text is classified) →
  work (reads the attachment in windows through the shelf resolver, recomputes the key values) → critic
  (discrepancy above tolerance — "ask the user", HITL form) → respond (text + an A2UI discrepancy table
  if the client requested A2UI).
- The check report is published as an artifact (`publishArtifact`, `kind: calc-verify-report`); the
  response carries the artifact card.
- Usage `calc_verify` — once per `taskId`, only on `completed`.
- Showcase: a tile `capabilities[{ id: "verify", skill: "verify", … }]` in `showcase/v1` with
  translations in `i18n`; `routing/v1`: a phrase in `domains` about checking finished calculations.
- Bump the SDK to the version from slice 1.
- **Files:** `src/card.*`, `src/skills/verify/*`, `src/billing/skill-privileges.*`, `src/a2ui/verify.*`,
  tests, `package.json`/`pyproject.toml`.
- **Shared points:** SDK version (depends on slice 1), agent chart version.

**Slice 4 — registry description** (`product-a-chat-backend`)
- Extend the agent's `ui.description` in `config/remote-a2a.json` with checking finished calculations
  (the description fallback for the planner). No new entries or fields are needed: the
  `agent_calc__verify` tool will appear from the card.
- **Files:** `config/remote-a2a.json`.
- **Shared points:** agent registry (bumped by this slice).

| Slice | Files | Shared points |
|---|---|---|
| 1 | SDK contract, types | SDK version ↑ |
| 2 | plan catalog | catalog version ↑ |
| 3 | card, skill, agent tests | SDK version (reads), agent chart ↑ |
| 4 | Product A registry | registry ↑ |

Conclusion: the slices share no files. Rollout order is a dependency chain **1 → 2 → 3**; slice 4 is
independent and can go in parallel with 3.

## 3a. What we reuse

| Need | We reuse | Why not something new |
|---|---|---|
| gate the skill by plan | a privilege inside the existing `calc-agent` feature | a new feature would sell the agent twice and break the agent gate (03 §5) |
| show the skill in the showcase | a `capabilities[]` tile with a `skill` reference | a separate registry entry would make two agents out of one (04 §2) |
| pass a file to the agent | `context_refs` + the `context_files` manifest | a custom field carrying the file body would break the "references, not data" rule (09 §1) |
| store the check report | the output shelf, `publishArtifact` | the task store is not result storage (08 §6) |
| ask the user | `input-required` + A2UI form + `taskState` | no custom pause mechanism needed (05 §6) |

## 4. Auth impact

None. The skill is called with the same user JWT; claims do not change; `billing_org_id` comes from the
claim, as for `calc`.

## 5. Billing impact

- New privilege `calc-verify-allowed` inside the `calc-agent` feature; new metric `calc_verify`.
- Product A's "Pro" and "Team" plans get the privilege; lower plans do not. Organizations on lower plans
  do not see the tile or the tool (catalog filter), and a direct call is closed by the skill preflight
  with `MISSING_PRIVILEGE` and a message naming the plans that include the skill.
- Risk: the catalog is applied but snapshots are not refreshed — the gate closes `verify` for everyone.
  Refreshing snapshots is a mandatory step between slices 2 and 3.
- The check's LLM tokens go through the gateway with the binding's key, as for `calc`.

## 6. A2A / contract impact

- Agent card: additive — a new skill, a per-skill entry, `skillsIo`, a showcase tile, a routing phrase.
  Old clients keep seeing the agent and `calc` as before.
- A new orchestrator tool `agent_calc__verify` appears from the card without changing chat-backend code.
- MCP: on the aggregator (B) the skill is available through the generic `{query}`; on the agent's direct
  MCP (A) a structured `verify_calculation` tool with `title` and `readOnlyHint: true` — an artifact is
  created, but there are no external effects and no charges outside the plan. `confirm_mode` is not used:
  the action has no effects.

## 7. Deploy impact

No new services, secrets or ingress. The agent and Product A's chat-backend roll out through the regular
CD. The turn budget for checking a large file is up to 180 s, within the current relay timeout from the
registry.

## 8. Data & migrations

No migrations: the artifact is written to the existing output shelf, the task store is unchanged. No
backfill.

## 9. Blast radius & sign-off

- **Billing** (slice 2) — engineer sign-off: catalog change and snapshot refresh. A nesting mistake (the
  privilege outside the `calc-agent` feature) yields a silent refusal despite paid access.
- **A2A contract** (slice 3) — additive; engineer sign-off on the card.
- Worst case for a `skill → privilege` mapping mistake: `verify` opens on the `calc` privilege — the
  mapping test catches it.
- REQ-1: the check reuses the calculation's norm records `example/calc/vat_rate` and
  `example/calc/amount_without_vat`, so the discrepancy table shows amounts without VAT, never a gross amount;
  AC-3 and AC-4.

## 10. Verification

| AC | Basis | Given / When / Then | Verified by |
|---|---|---|---|
| AC-1 | §5 | Given an organization on a lower plan, when it calls `verify` directly over A2A, then the call is refused with `MISSING_PRIVILEGE` and a message naming the "Pro" and "Team" plans; `calc` still works | calc-agent: tests/test_skill_privileges.py; e2e: calc-verify-lower-plan (core) |
| AC-2 | §3 | Given an organization on "Pro", when it uploads a finished calculation and asks to check it, then it gets a report artifact and `calc_verify` usage is counted once for the task | e2e: calc-verify-pro (core) |
| AC-3 | example/calc/amount_without_vat | Given a stored amount of 120.00 at a 20 % rate, when the report lists it, then the table shows 100.00 | calc-agent: tests/test_verify_report.py::test_amounts_without_vat |
| AC-4 | example/calc/vat_rate | Given a billing period of 1–31 Dec and a rate change on 1 Jan, when the check recomputes VAT, then it uses the December rate | calc-agent: tests/test_verify_report.py::test_rate_at_period_end |
| AC-5 | REQ-1 | Given the "Pro" organization's report, when it is opened in the chat, then no amount in the discrepancy table includes VAT | e2e: calc-verify-pro (core) |
| AC-6 | §3 | Given the 10 reference calculations (5 correct, 5 with errors), when the eval set runs, then every error is found and no correct one is flagged | calc-agent: evals/verify_reference_set.py |

Engineering checks:
- SDK: code generation test; TS and Python parity.
- Agent: unit test for reading an attachment in windows; contract test of the A2UI table against the catalog
  schemas; the eval set (AC-6) is a CI gate.
- Catalog: an apply plan with no deletions; after apply, the test organization's snapshot contains the
  privilege.
