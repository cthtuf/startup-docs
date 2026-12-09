# Product requirements

A mirror of the **active** product requirements. The product owner states a requirement in the tracker
(the requirements database), and it lands here through a PR: merging the PR is what puts the requirement
into force. Developers, planning, implementation and self-check tools, and the reviewer bot read
requirements from here.

In the template the directory holds only the sample product `example/`: forks write requirements. The
template sets only the format and the rules. A fork writes its requirements in its own working language.

What a requirement means for the system — observable behaviour, precise enough to test — is written as
norm records in [`spec/`](../spec/README.md). A norm record cites its REQs in its structured `basis`
(`req: REQ-n`); `spec-check basis` fails when a cited REQ is missing here or is not `active`.

## Layout

`requirements/<product>/REQ-<n>.md` — one file per requirement. `<product>` is `all` for requirements on
the whole platform, otherwise the product slug from the company's component map. One file per requirement
keeps diffs and supersession chains clean. A requirement that concerns several products lives in `all/`
and lists them in `products`.

```markdown
---
id: REQ-12
title: Billing refusal is informative
status: active            # proposed | active | superseded | deprecated
domain: Billing & limits
products: [all]
surfaces: [chat, widget]  # optional: spec/all/surfaces.yaml + spec/<product>/surfaces.yaml; none = every surface
owner: <name>
source: <link to the tracker record>
decisions: [<link to the decision log record>]
supersedes: REQ-7         # optional
superseded_by:            # filled in when a new version is released
verified_by: [<repo>/e2e/cases/<case>.yaml]   # optional
---

**MUST:** <wording from the tracker, verbatim>

**Why:** <rationale>
```

The front matter is flat `key: value`, not YAML: lists as `[a, b]` or `- a` lines, `# comments`, quotes optional
(an unquoted `title: Silence: a banner` is fine). The bot (`bot/review.mjs`) and `tools/spec-check` read it with the
same parser and test it on the same fixtures.

`id`, `title`, `status` and `domain` are required. Only `status: active` is binding: the bot and tools
skip other statuses. The body is the wording (`MUST`) verbatim from the tracker and the rationale (`Why`).

`surfaces` names the product surfaces the requirement binds (the vocabulary in `spec/`, see
[spec/README.md](../spec/README.md#layout)); `spec-check norm` rejects an unknown one. On a code review the bot
loads only the requirements of the surfaces the pull request touches plus those naming none — so a requirement about
one screen does not crowd the review of another. Leave it out when the requirement binds the whole product.

The bot takes files from `requirements/all/` and from `requirements/<product>/`, where `<product>` is set
by a variable of the repository under review. Without the variable only `all/` is read. Loading
requirements is enabled by a flag in the bot configuration (see [`bot/README.md`](../bot/README.md)).

## Change rule

- Files change only through a PR titled `req: REQ-n <title>` from a `req/<REQ-n>-<kebab-title>` branch.
- A new requirement is a new file with `status: active`.
- A change is a new file with `supersedes`; in the same PR the old one moves to `status: superseded` with
  `superseded_by`.
- A cancellation is `status: deprecated`.
- The `MUST` text in an active file is never edited: it is replaced by a new requirement.
- When the requirement defines observable computed or behavioural rules, the same PR adds `proposed` norm
  records in `spec/` (see [spec/README.md](../spec/README.md#lifecycle)). A new version lists the records
  whose `basis` cites the superseded REQ under «Norm records to review».

## Link to plans

A plan lists the active requirements in its header (`Requirements: REQ-n, …`) and in section 9 explains
how the change complies with each. A change that needs a requirement to change is not planned until the
product owner releases a new version of the requirement. See [plans/README.md](../plans/README.md).
