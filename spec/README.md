# Norm records (system requirements)

A requirement in [`requirements/`](../requirements/) says what the product owner wants, in one `MUST`
line. A **norm record** here says what that means for the system: the observable behaviour a service must
show, precise enough to test. Code that behaves otherwise is wrong, not the record.

The norm lives in the docs repository, every domain in one place: the product agent and the reviewer
read docs, not service code.

## Layout

`spec/<product>/<domain>/` — one directory per domain. `<product>` is `all` for platform-wide records,
otherwise the product slug, as in `requirements/`. The domain directory is named after its **profile**
(`calc`, `access`): the profile fixes its files and fields. Profiles:

- [`calc`](profiles/calc.md) — calculation: quantities a person sees as numbers, their definitions and principles;
- [`access`](profiles/access.md) — access rules: who can or cannot do what, on which resource, under which condition.
[`example/`](example/) is the template's sample product; it binds nothing.

Each file of a domain is a YAML list of records, in block style: every record starts with a `- id: <id>` line at
column 0 (the bot slices records by that line). A profile may also define **vocabulary** files (lists of names that
records refer to); they have no lifecycle and no `basis`. Generated files sit next to them: `MAP.<service>.md` in
the domain directory and `matrix.<service>.json` in the product directory (§ MAP publishing).

## Common fields

Every record has:

| Field | Meaning |
|---|---|
| `id` | Key, unique in the domain across all statuses; code and tests cite it |
| `statement` or `definition` | The rule or the definition, in domain words (which one — per profile) |
| `basis` | Where the rule comes from — structured, see below |
| `status` | `proposed` \| `active` \| `superseded` \| `deprecated` |
| `supersedes`, `superseded_by` | Record ids, when a record replaces another |

The profile adds its own fields.

## Referencing a record

Outside its file a record is named `<product>/<domain>/<id>` (`example/calc/vat_rate`): in a plan's
`Spec records` header line, in the `Basis` of an acceptance criterion and in an e2e case's `covers`
([plans/README.md](../plans/README.md#acceptance-criteria)). Labels in code and tests cite the bare `id`.

## Structured basis

`basis` is a non-empty list. Each item has exactly one key, plus an optional `note`:

```yaml
basis:
  - req: REQ-12                       # requirements/<product|all>/REQ-12.md
  - plan: add-export#9                # plans/add-export.md, section 9
  - decision: https://<tracker>/<decision record>
    note: two rows for one month are a question to the client, not a sum
```

- `req:` — the REQ file exists in `requirements/<product>/` or `requirements/all/`. An `active` record
  cites only `active` REQs; a `proposed` record may cite `proposed` or `active` ones.
- `plan:` — `<slug>#<section>`; `plans/<slug>.md` exists.
- `decision:` — an `http(s)` URL of the decision record.

Free text is not a basis.

## Lifecycle

1. **Proposed.** The product agent writes the record as `proposed` in the same `req:` PR as the
   requirement. It describes observable behaviour in domain words — unit, examples and counterexamples —
   not the mechanism. `basis` cites the REQ.
2. **Active.** `dev-plan` checks the record against the code, adds `depends_on` and `stage` and sets
   `status: active` in the plan PR. The merged plan PR puts it into force.
3. **Only `active` binds.** Tools and the reviewer skip other statuses.
4. **Changing the `definition` or `statement` of an active record is a human decision.** A
   `proposed` record may be edited freely.
5. **Supersede, do not edit in place**, as with requirements: a new record with a new `id` and
   `supersedes`; in the same PR the old one moves to `status: superseded` with `superseded_by`. Code and
   tests move to the new `id` in the implementing PR. A cancellation is `status: deprecated`.
6. **A new requirement version** — the `req:` PR lists the records whose `basis` cites the superseded REQ
   under «Norm records to review».

## Service binding

A service never copies the norm. It keeps `spec-binding.yaml` at its repository root: which docs revision it
answers to and how its code meets the records. Everything else — `id`, `name`, `unit`, `definition`, `basis`,
`depends_on`, `principles`, `shown_on`, `stage`, examples — lives here.

```yaml
docs:
  repo: <org>/<docs-repo>           # this repository (or the product's fork of it)
  sha: <40-character commit SHA>    # the docs revision the service is checked against
product: <product>                  # spec/<product>/
service: <service>                  # optional; names the published MAP (default: the repository name)
paths:
  code: [<dir>, …]                  # where code labels are read
  tests: [<dir>, …]                 # where test labels are read; a path under both counts as tests
domains:
  <domain>:                         # one block per domain the service implements = the profile's name
    …                               # the profile's binding (profiles/<profile>.md § Binding)
```

- **Block style** for `docs`, `product`, `service` and `domains`: the bot reads these keys without a YAML parser.
- **`docs.sha` moves only in an implementing PR.** A PR that implements a changed norm bumps `docs.sha` to the
  docs commit that holds the change, in the same PR as the code. `dev-monitor` shows how far each service lags.
- **`exclude: [<id>, …]`** inside a domain block: active records another service of the product implements.
  Every other active record of the domain is this service's to bind and test.
- A record named in the binding exists at the pinned revision and is not `superseded` or `deprecated`.

## Labels

Code and tests cite records by their bare `id`; the label's name gives the domain.

| Where | Form |
|---|---|
| Code (Python) | decorator named after the profile: `@calc("<id>")`, `@calc("<id>", on=("<surface>",))`, `@access("<id>")` |
| Tests (pytest) | the profile's markers on a test, a class or `pytestmark`: `@pytest.mark.calc("<id>", kind=…)`, `@pytest.mark.principle("<id>")`, `@pytest.mark.access("<id>", kind=…)` |
| Any language | comment tag `spec: <domain>/<id>[, <domain>/<id>]`; in a `tests` path it labels a test (kind `definition`) |

- Ids and surfaces are string literals in place: labels are read from the source text, never by import.
- The decorator computes nothing. A service imports it from the package (`from spec_check.runtime import calc, access`)
  or defines its own no-op decorator with the same name.
- Test kinds (calc; a profile may add its own): `definition` (default), `variants` (several implementations agree), `deviation` — asserts the
  definition where the code breaks it, under `xfail(strict=True, raises=AssertionError, reason="<task url>")` whose
  reason is a task of the record's `deviations` in the binding.
- The label patterns have one home in the bot, [`bot/norm.mjs`](../bot/norm.mjs); `tools/spec-check` mirrors them and
  the bot's tests fail on drift.

## Check

[`tools/spec-check`](../tools/spec-check/) (Python ≥ 3.11), versioned with this format. A service installs it from
the docs revision it pins (`pip install <docs checkout>/tools/spec-check`).

| Command | Where | What |
|---|---|---|
| `spec-check norm --docs . [--product <p>]` | docs CI | structured `basis`, the `- id:` record layout, the profile's own checks (references between records, `depends_on` in `stages.yaml` order, conflicting access rules, the stated default, required fields). `spec-check basis` runs the first part alone |
| `spec-check check --service <svc> --docs <docs>` | service CI, `dev-gate` | the norm at the pinned SHA + the binding + the labels: every active record in scope is bound (a label, or what its profile accepts instead: a param, `enforced_by`) or has a deviation with its task, and is tested as its profile requires |
| `spec-check scan --service <svc> --docs <docs>` | local | the labels found |
| `spec-check matrix --service <svc> --docs <docs> [--format json] [--strict]` | service CI | REQ → norm records → tests → e2e cases (`covers`); an active REQ with an empty row is «not verified» |
| `spec-check map --service <svc> --docs <docs> --out <dir>` | service CI | the MAP and the matrix at their docs paths (below) |
| `spec-check impact --service <svc> --docs <docs> --base <ref>` | `dev-implement`, `dev-self-review` | records a diff touches, their dependents, surfaces and tests; under `watch`, changed unlabelled functions and changed lines of other files that name no record |
| `spec-check golden --service <svc> --docs <docs> [--update]` | local (calc) | runs the service's golden test |
| `spec-check ac --docs <docs> --plan <slug> [--repo n=p …]` | `dev-gate` | a plan's acceptance criteria against tags ([plans/README.md](../plans/README.md)) |

`check` and the other service commands refuse a docs checkout at another commit than `docs.sha` (exit 2);
`--allow-sha-mismatch` turns that into a warning for a local run. One line per finding, exit code 1 on any finding.

## MAP publishing

The MAP is generated, never written: the profile's view of the norm and the binding (for `calc`: the quantity
graph, quantity × surface, implementations and params, deviations with their tests, probes, principles) plus the
domain's rows of the verification matrix. Each service publishes its own:

    spec/<product>/<domain>/MAP.<service>.md     one per bound domain
    spec/<product>/matrix.<service>.json         REQ → records → tests → e2e of the whole service

A service calls the reusable workflow [`.github/workflows/spec-map.yml`](../.github/workflows/spec-map.yml) of
its docs repository on pushes to its default branch. The workflow checks out the docs at the pinned SHA, runs
`spec-check map`, and the doc-bot's publisher (`bot/publish-map.mjs`, the card path) commits the files to the
docs default branch through a `doc-bot/spec-map-<service>` PR, merged right away when the App may. The text
depends only on the pinned revision and the source, so an unchanged MAP publishes nothing. Nobody edits these
files; `product-monitor` reads the matrices for «requirements without verification».

## What stays in the service repository

Only the binding (`spec-binding.yaml`), the labels on code and tests, the probes and the reference (golden) set.
