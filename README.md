# Startup with AI Dev — method documentation

A documentation repository template for a company that builds AI products with the Startup with AI Dev
method: a thin UI, an orchestrator, independent A2A agents and a shared platform (identity, billing, LLM
gateway, observability). It holds the **method canon** (architecture, contracts, ports, rules) and the
scaffolding for the "plan → review → code" process. A specific company's implementation and its products
live in forks.

➡️ **Entry point: [ecosystem/README.md](ecosystem/README.md)**, then
[ecosystem/v1/00-overview.md](ecosystem/v1/00-overview.md).

## Structure

| Directory | What's inside | Who edits |
|---|---|---|
| [`ecosystem/`](ecosystem/) | The method's architecture by version. `v1` is the frozen canon; changes go in as deltas `v1.1/`, `v1.2/`… | upstream (this repository) |
| [`plans/`](plans/) | The plan review gate: format, required sections, [example](plans/example-add-agent-capability.md) | forks write their own plans |
| [`requirements/`](requirements/) | A mirror of active product requirements (`REQ-n`), changed only through a `req: …` PR | forks |
| [`spec/`](spec/) | Norm records: what a requirement means for the system, by domain and profile; each cites its basis | format and profiles — upstream; records — forks |
| [`tools/`](tools/) | `spec-check`: checks norm records (`norm`), a service against the norm of its pinned docs revision (`check`, `matrix`, `map`, `impact`), and the `spec-map` pre-commit hook that keeps a service's MAP and matrix in its repository (`hook`), a plan's acceptance criteria against the tags in its repositories (`ac`) | upstream |
| [`i18n/`](i18n/) | Translation glossary rules | a fork adds its own terms |
| [`bot/`](bot/) | Doc bot: component cards, PR and plan review, digest | upstream |
| `.startup/` | The product's map of Notion databases and its scope for the skills (`notion-itsm.md`, optional `extensions.md`, `components.md`); not in the template | product forks, written by `/<base>:setup` (`setup` of the base plugin) |
| [`REVIEW.md`](REVIEW.md) | Review overlay for the documentation repository | a fork refines it |

The template does not create `products/<product>/`: a company or product fork adds it when a product
needs its own architecture on top of the canon (arc42, decisions, evidence).

## Forks and language

This repository is the upstream template; companies fork it (template → company docs → product docs) and
take upstream changes through a reviewed `sync/upstream-<date>` PR, never the "Sync fork" button.
Upstream is in English, and a fork does not translate inherited files (`ecosystem/`, `bot/`,
`plans/README.md`, …) — that would make every sync a whole-file conflict; the fork's own content is
written in its working language, and the review bot's language is set by `PLATFORM_LOCALE`.
Step-by-step instructions for creating and syncing a fork: **[FORKING.md](FORKING.md)**.

## How to work

1. A new feature, fix or refactoring that touches more than one seam (auth, billing, A2A, deployment,
   data) starts with a plan in `plans/<slug>.md` — see [plans/README.md](plans/README.md).
2. The plan is reviewed as a PR. A merged plan PR is permission to write code.
3. A decision that changes the canon is made as a new delta version in `ecosystem/`, not by editing a
   frozen version — see [ecosystem/README.md](ecosystem/README.md).
