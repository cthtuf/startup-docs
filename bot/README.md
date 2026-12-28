# docs-bot

Event-driven doc-bot. On a merge into any repository of the organization it regenerates the **component card** from
the code and keeps it **in that very repository** — the card block in `README.md` (the full "what/how"
reference; markers — `config.json → cardMarkers`, `docs-bot:card` by default). It opens a `doc-bot/card` PR in the same repo and merges it right away (`card.autoMerge`); if the ruleset does not let the App through, it leaves the PR open and requests a review from whoever merged. The intent in
`docs/ecosystem/v*` it **never rewrites — it only flags**. There is no constant polling; backfill is a manual
`reconcile`.

The forge is **GitHub** (a GitHub App, the default) or **Forgejo** (a bot user), chosen by `FORGE=github|forgejo` (unset —
GitHub). Review, cards and prompts are shared; the differences are hidden in the `forge/` providers (see
"Forge providers").

## Flow map (mermaid)

**Webhook intake → routing by event type** (a shared entry for cards and reviews):

```mermaid
flowchart TD
  GH["GitHub webhook: push / pull_request / workflow_run / issue_comment"] --> GW["API Gateway (cloud_ymq, POST /)"]
  GW -->|"ack 2xx right away"| GH
  GW --> Q[("YMQ queue")]
  Q --> TRG["queue trigger (message batch)"]
  TRG --> SRV["server.mjs · handleQueueEvent"]
  SRV --> SIG{"HMAC signature over the exact bytes?"}
  SIG -->|"no"| DROP["drop without retry"]
  SIG -->|"yes"| EV{"X-GitHub-Event"}
  EV -->|"push"| HP["handlePush → card block, doc-bot/card PR"]
  EV -->|"pull_request / workflow_run"| HRG["handleReviewGate → PR review"]
  EV -->|"issue_comment"| HRC["handleReviewCommand → review.command"]
  HP --> ACK{"2xx?"}
  HRG --> ACK
  HRC --> ACK
  ACK -->|"yes"| DEL["delete the message"]
  ACK -->|"no"| RETRY["redelivery → DLQ after maxReceiveCount"]
```

**The review gate (`reviewGateDecision`) — two triggers, one dedup by head SHA:**

```mermaid
flowchart TD
  E["event"] --> K{"kind?"}
  K -->|"pull_request"| PA{"action ∈ opened / reopened / synchronize / ready_for_review?"}
  PA -->|"no"| SKIP1["skip: not a trigger (labeled, review_requested, edited, …)"]
  PA -->|"yes"| GUARD["repo tracked+enabled? onCommit=true? not a bot sender? head SHA present?"]
  K -->|"workflow_run"| WA{"completed + CI success + name=ciWorkflow? not a bot? head SHA?"}
  WA -->|"no"| SKIP3["skip"]
  WA -->|"yes"| GUARD
  GUARD --> REVIEW["reviewOnePull at the head SHA"]
  REVIEW --> DRAFT{"PR open, not a draft, not bot-authored, head did not move?"}
  DRAFT -->|"no"| SKIP2["skip"]
  DRAFT -->|"yes"| DEDUP{"does a bot review at this head SHA already exist?"}
  DEDUP -->|"yes, and not force"| SKIP4["skip: already reviewed at head"]
  DEDUP -->|"no / force (review.command)"| LLM["LLM verdict → createReview + optional check-run"]
```

## Model
- **Card = README.** The bot owns only the card block (what/how, always fresh from the code).
  The docs repository keeps only the top-level `ecosystem/v*` (human-written) + this bot.
- **Below the block is human context** (intent, invariants, pitfalls). The bot **never touches it**
  (everything outside the markers). Only things that cannot be derived from code live there.
- **CLAUDE.md is a static pointer**, not a copy of the README. The bot **seeds it once** (if the context
  block — `claudeMarkers`, `docs-bot:context` by default — is missing) and never rewrites it again: CLAUDE.md is auto-loaded every session, so
  it is a cheap "read README.md" pointer, and the agent takes the depth from the README on demand.
- Repos whose README is written by a human (a tutorial, a template) are turned off with the `<prefix>CARD=false` variable.

## How it works (async: webhook → queue → worker)
Webhook intake is decoupled from processing — otherwise an LLM regeneration does not fit into GitHub's 10-second
delivery deadline (`context deadline exceeded`). Where the queue lives depends on the runtime
(chosen by the instance infra); both entries live in `ingest.mjs`,
the bot tells them apart by the request itself, there is no env switch.

0. **Intake.**
   - `serverless`: **API Gateway** (the `cloud_ymq` integration, `POST /`, `payload_format_type=request`)
     puts the request (headers + body) into YMQ and **answers GitHub 2xx at once**. The queue trigger calls
     the container with a batch of messages; retries — the YMQ visibility timeout, after 5 failures — the DLQ.
   - `kubernetes` (cluster): GitHub calls the Ingress → pod. A request with `X-GitHub-Event` is checked by
     signature (a wrong one → 401), put into the process queue and gets **202**. The queue is `createInbox`:
     `config.json → ingest.concurrency` workers (2), at most `ingest.maxQueued` waiting (200, then 503),
     retries after `ingest.retryDelaysMs` (60 s, 300 s), after the third failure — a `{at:'dead'}` log line.
     On SIGTERM `/health` returns 503, started work is finished, unstarted work is logged as `{at:'dropped'}`.
     `redeliver.mjs` brings back what was lost (below).
1. `server.mjs → handleMessage`: for every message it checks `X-Hub-Signature-256` over the **exact
   bytes** of the body (honouring `isBase64Encoded`; the gateway queues everything — the signature is the
   guarantee); a loop guard (`sender.type==='Bot'` is ignored), only the default branch of tracked repos; `before`/`after`.
2. `core.mjs → syncRepoRange`: `compare(before…after)` (STATELESS). **The size limit** `config.skip`
   (files/lines) → if exceeded, the bot does not document but writes a comment on the merge commit.
3. **The prompt** (`prompt.md`) + **the card template** (`template.md`; `template.<lang>.md` for other locales) → the LLM returns
   `{readme_card, flags}`. On the first pass (no diff) the input is `gatherBaseline`
   (README + tree + key files).
4. `upsertBlock` inserts/replaces the card block (README); it writes **only if the block changed**.
   CLAUDE.md is a static pointer, seeded once (if there is no context block).
5. `ensurePR` opens/refreshes the `doc-bot/card` PR in the code repo; `requestReviewer` = the merger; flags go into the PR body.

The worker's return = the ACK to the trigger: **2xx** → the message is deleted; **non-2xx** (an LLM/GitHub/network failure) →
redelivery after the visibility timeout, after `maxReceiveCount` → **DLQ**. A bad signature / a non-`push` is not a
processing error: drop without retry (otherwise garbage would spin up to the DLQ). A terminal LLM refusal (`401`/`402`/`403`)
is not retried either — see "LLM unavailable" in "PR review".

## PR review (enabled globally — `config.review.enabled=true`; turn a repo off — `<prefix>REVIEW=false`)

Besides cards, the bot can **review PRs** (`review.mjs`). **Two triggers** (both via
`handleReviewGate`→`reviewGateDecision`):
- **`pull_request`** (`opened`/`reopened`/`synchronize`/`ready_for_review`) — a review on **every commit** in the PR
  (`synchronize` = a new commit was pushed). Enabled by default (`review.onCommit`, default `true`).
- **`workflow_run`** (`completed`, `conclusion=success`) from the repo's CI workflow (name in `review.ciWorkflow`, default
  `CI`) — the legacy "review after green tests" trigger. Kept for backward compatibility; with `onCommit:true`
  it is redundant (the head-SHA dedup absorbs the second pass).

> **Trigger model change** (it used to be **only** `workflow_run` after green CI): now the review starts on
> **any commit** in the PR, without waiting for CI. To bring back CI gating — `review.onCommit:false` in `config.json`
> (global; this knob has no per-repo variable).

The flow (after the gate): resolve the PR (for `pull_request` — straight from the payload; for `workflow_run` — from
`workflow_run.pull_requests[]`, with a head-SHA fallback for forks) → load `REVIEW.md` from the **base branch** (a PR cannot
rewrite its own rules) → the material (the diff + whole changed files from a clone at head, the same size guard as for
cards) + **the PR thread** (the bot's previous reviews, their inline findings and people's replies) → **one** LLM call with the system
prompt — the shared review contract from `review.contractSource` (three lenses, output in the `PLATFORM_LOCALE` language, strict JSON) → verdict processing
(see "Verdict: fewer needless human calls") → `POST /pulls/{n}/reviews` (`approve`/`request_changes`/`comment`)
+ an optional check-run.

- **Three lenses (not a line-by-line code review — linters/tsc/CI catch that):** test adequacy / conformance to
  `docs/ecosystem`+the card+the architecture / dead ends. The contract is the
  `skills/dev-self-review/references/contract.md` file of the dev plugin; the `dev-self-review` skill reads the same file.
  The bot loads it on every review (`review.contractSource` = `{repo, path, ref}`, `ref:null` — the default
  branch); if it fails to load or has no `## Output` / `"verdict"` → an error and a queue retry, no review runs without
  rules. Changing the rules is a PR in the contract repo, no image rebuild needed. **Source not set**
  (`contractSource:null`, the template default) — no code review: the PR is skipped with the reason
  `review.contractSource not configured`, plan review still works. The per-repo overlay is `REVIEW.md` in the repo itself.
- **Product requirements** (`review.requirements`, **off by default**). With `enabled:true` and
  `review.requirements.repo` set, on every code and plan review the bot reads
  `requirements/all/` and `requirements/<product>/` from that repo (default
  branch), where `<product>` is the `<prefix>PRODUCT` variable; without it only `all/`. A code repo may point at
  another requirements repo with `<prefix>REQUIREMENTS_REPO` (one instance, several products' docs repos). Only files
  with `status: active` go into the prompt, the product ones first, then `all/`, within `maxBytes` (24000; the rest — a
  `[truncated: N requirements omitted]` line). The `PRODUCT REQUIREMENTS` section comes right after the `REVIEW.md` overlay;
  no requirements — "(none for this repo)". A load failure does not fail the review (unlike the contract): the review runs
  without the section. The load outcome is the `review.requirements` attribute (`error`/`none`/a number) on the `review.material` span.
  The file format is described in `requirements/README.md` of the requirements repository.
  **Selection by surface:** when the repo under review maps its paths to surfaces (`surfaces:` of its
  `spec-binding.yaml`, spec/README.md), a code review keeps only the requirements whose `surfaces` meet the PR's (those
  its changed files fall under, plus a `Surfaces: a, b` line of the PR body — it only adds) and those naming no
  surface. Test paths and lockfiles are neutral; a changed file no surface claims, no map or an unreadable one → every
  requirement (the attribute `review.surfaces`: the selection, `all (unmapped N)`, `all (no map)`, `error`).
- **Acceptance-criteria coverage** (`review.acCoverage`, on by default; `ac.mjs`). A code PR that names its plan —
  `Implements plans/<slug>.md (<plan PR url>)` in the body, as `dev-implement` writes it — gets a check without the LLM:
  the plan is read from the default branch of the repo in that URL (else `acCoverage.plansRepo`, else
  `requirements.repo`); for every row of its acceptance-criteria table whose `Verified by` names this repo, the head
  checkout must carry the tag `ac: <slug>#AC-n`; an `e2e:` case that lives in this repo must list the AC in `covers`;
  a tag of this plan for an AC the table lacks is reported too. Any of these → `request_changes` with a fixed
  line, applied after the skeptics. The rows and the result also go to the LLM (`ACCEPTANCE CRITERIA` section).
  No plan link, no table or a load failure → no check (`review.ac` span attribute: `ok`/`missing`/`skipped`/`error`).
  Other repos of the plan are `dev-gate`'s job (`spec-check ac`). Conventions — `plans/README.md`, «Acceptance criteria».
- **Norm slice** (`review.norm`, on by default; `norm.mjs`). A code PR of a repo with `spec-binding.yaml` at its root
  (spec/README.md «Service binding») gets the norm records it touches: label candidates are taken from the diff — the
  hunks and, in the head clone, the decorators of the Python function around each changed line, `spec:` tags and the
  binding's record keys — and intersected with the record ids of the bound domains, read from the docs repo **at the
  pinned `docs.sha`**; the principles those records cite come along. The `NORM (touched records)` section is capped at
  `review.norm.maxBytes` (16000) on whole records; it informs the norm lens of the contract, it does not block by itself.
  No binding → no section; a failure → `(unavailable: …)` and the review runs (`review.norm` span attribute: count or `error`).
- **MAP and matrix** are not the bot's: they live in the service repo (`spec/MAP.<domain>.md`, `spec/matrix.json`),
  the developer regenerates them with the code and the reusable workflow `.github/workflows/spec-check.yml` only
  verifies them (spec/README.md § MAP and matrix). Nothing writes into the docs repo from a service's CI. The norm
  slice skips them (`GENERATED_PATTERN` in `norm.mjs`, mirrored in spec-check): they quote record ids, they are not labels.
- **Autonomy:** `approve` (no findings ≥`minConfidence` and no sensitive paths touched) /
  `request_changes` (inline comments) / `comment`+`@mention` of the owners from `ownersFile` (base CODEOWNERS) —
  only for a genuine question for a human (checked by a separate pass, see below).
- **Loops (closed by construction):** the `pull_request` trigger accepts **only** 4 "content" actions
  (`opened`/`reopened`/`synchronize`/`ready_for_review`) — our own `requestReviewers` emits `review_requested`
  (ignored), our own approval — `pull_request_review` (not subscribed); the card `[skip ci]` commits live in the
  `doc-bot/card` branch and produce no PR events; bot-sender/bot-authored PRs are skipped; dedup by an existing bot review at
  this head SHA (if both `synchronize` and `workflow_run` arrive for one commit — **only the first** is published).
- **Gate model:** `checkName:null` = Soft (approval-as-review only, works without new permissions).
  For Hybrid set `review.checkName:"docs-review"` (needs the App permission **Checks: write**) — the bot
  additionally sets a required check.
- **Reasoning model for review:** `REVIEW_LLM_MODEL` — a separate (strong) model (e.g. **DeepSeek-v4-pro**).
  A review is a judgement task, so reasoning is on: `review.reasoningParams` (default
  `{"reasoning_effort":"high"}`) is passed through into the request body; `review.temperature:null` **omits**
  the temperature (DeepSeek ignores it in thinking mode, Qwen degrades at ~0). `parseReviewJson` strips
  leaked `<think>…</think>`/```json fences. Run LiteLLM with `drop_params:true`. For Qwen —
  `reasoningParams:{"chat_template_kwargs":{"enable_thinking":true}}` (+ vLLM `--reasoning-parser`).
- **Streaming with thinking:** the review path uses `stream:true` (see `makeLlm` in `core.mjs`), so providers that
  require streaming for thinking models (e.g. the DashScope managed platform for Qwen-thinking: `400 "enable_thinking
  must be set to false for non-streaming calls"`) work too. DeepSeek and self-hosted Qwen (vLLM `--reasoning-parser`)
  return reasoning either way.
- **On/off:** enabled on **all** repos of the organization. Turn one repo off — the `<prefix>REVIEW=false` variable
  in it; all at once — the same variable at the organization level (see "Per-repo settings"). No redeploy.
  A full kill switch — turn off the bot deploy in the instance infra.
- **Fork sync PRs** (head branch `sync/upstream-*`, opened by the `dev-sync-forks` skill) are by default
  **approved without the LLM** (`review.syncApprove`, default `true`): this is code already reviewed upstream. The bot
  posts `APPROVE` at the head SHA with the `review.syncApprove` body ("Upstream sync into a fork … " + the approve verdict line) (+ a check-run
  `success`, if `checkName` is set). The decision is made **by the branch prefix only** — a deliberate decision of the
  owner: the team is trusted, the bot does not look at the sync content (incl. conflict resolution in the merge commit), that is
  the self-check of the `dev-sync-forks` skill. Early exits (closed / draft / bot author / head moved / already reviewed this
  SHA) and the atomic claim are shared with the review. To bring back the old skip — `<prefix>REVIEW_SYNC_APPROVE=false`; a full
  LLM review of every sync — `<prefix>REVIEW_SYNC=true`. An explicit review command in such a PR is always a full review.
- **A base merge into an approved PR** (`base-merge.mjs`) the bot
  approves by itself, without the LLM and in seconds. The case: a PR was approved at commit A, a neighbouring PR was merged into `main`, the developer
  pressed "Update branch" or ran `git merge origin/main` — a new head H. The check runs over REST, fail-closed —
  any doubt (including a GitHub failure inside the check) gives a regular full review:
  1. the bot's last review is `APPROVED` at A (no bot `REQUEST_CHANGES`/`COMMENT` after it);
  2. from H to A along first parents there are at most 5 steps, and each step is a merge with two parents, where the second
     parent is already in the base (`GET /git/commits/{sha}`, `GET /compare/{base}...{P}` → `behind`/`identical`);
  3. every changed line of the `P...H` diff is already in the approved `P...A` (`+`/`-` lines per file, without
     context and `@@`, like `git patch-id`). A file without a `patch` (binary or large), ≥ 300 files — a full review.
  Then — `APPROVE` at H with the body "Only a merge of base `P` into the approved `A`, no code beyond what was approved."
  + the approve verdict line, with `review.mode=base-merge` in the trace. Early exits and the claim are shared with the review.
  Automatic triggers only: the review command and the `plan` mode (the `docs` repo) always get a full review. Turn it off in a
  repo — `<prefix>REVIEW_BASE_MERGE_APPROVE=false`. **Limit:** an edit that only moved already
  approved lines to another place in the file is not seen by the line check; the strict variant (`git merge-tree` on a clone
  with history) — if the REST variant ever gives a false approval.
- **LLM unavailable.** `makeLlm` throws an `LlmError` with a class: `401`/`402`/`403` (key, balance, model access) —
  terminal, a retry will not help; `429`, `5xx`, timeout, network — transient. Terminal: the message
  is acknowledged (no queue retries), and the PR gets **one** comment per (PR, head):
  "Review not done: the LLM is unavailable (`402 Insufficient Balance`). Retry: `<review.command>`" (in the bot language) with the marker
  `<!-- <brand.marker>:llm-unavailable -->` (`docs-bot` by default; the `develop` skill reads it, `shipit.sh` →
  exit code 7) and a hidden `<!-- <brand.marker>:head=<sha> -->` line for dedup. Transient — a queue retry as before, and on the **last attempt**
  (YMQ: `ApproximateReceiveCount` ≥ `config.json → ingest.maxReceiveCount`, 5 by default — the same number as the
  queue's `maxReceiveCount` in the instance infra, change them together; kubernetes: the attempt after all
  `ingest.retryDelaysMs`) — the same comment instead of a silent DLQ. In the trace — `bot.outcome=llm_unavailable`.
  A terminal error in the card path is not retried either (no comment there, only a log line).

  **After the LLM recovers** the missed reviews do not come back by themselves. The order:
  1. open PRs with the marker comment — the review command in each (a full review of the current head);
  2. webhooks that went to the DLQ or `{at:'dead'}` before the comments appeared (or cards) — `redeliver.mjs`
     (below, "Webhook redelivery") with `--failed-since=<failure start>` or `--ids` from the log. There will be no double
     review — the head-SHA dedup.

### PLAN review (`review.mode:"plan"` — for the `docs` repo)

The same engine (`handleReviewGate`/`reviewOnePull`) reviews not only code but also **plans** — PRs in `docs`
created by the `dev-plan`/`dev-bugfix-plan` skills (the `docs/plans/<slug>.md` file). This is reuse, not
a second engine: the `rc.mode` fork (`code` by default | `plan`) changes only the **material** and the **system
prompt**; everything else (the `pull_request`/`workflow_run` triggers, guards, dedup, `mapVerdictToGithub`,
`createReview`, check-run) is shared — so plan PRs are also reviewed on every commit.

- **Detecting docs PRs (`docKindsOf`):** four kinds — **plan** (`plans/<slug>.md`, top-level, NOT
  `plans/<slug>/reviews/*`; or a `plan/`/`bugfix-plan/`/`bugfix/` head branch), **ecosystem** (`ecosystem/**/*.md`,
  deletions included), **requirement** (`requirements/<product>/REQ-n.md`) and **spec** (`spec/**`: records, vocabularies,
  the format and its profiles; NOT legacy `MAP.<service>.md` / `matrix.<service>.json` copies of the former publishing). In `plan` mode the bot
  reviews a PR if it has at least one kind; other PRs (bot code, workflows, images) are left alone — on the review command
  the bot says so in a PR comment (`review.notDocsPr`) instead of only a log line. A mixed PR gets one review across all kinds.
- **Material (`gatherPlanMaterial`):** from a clone at head — the changed plans / ecosystem docs / requirements in full;
  the `ecosystem/*` docs they cite (+ the core `planReview.coreDocs`; for an ecosystem edit — `ecosystem/README.md`
  and the README/CHANGELOG of the version folder — the freeze rule); for an ecosystem, requirements or spec edit — **the plans index**
  (`plans/*.md`: path — title, `planReview.maxPlansIndexBytes`). For requirements — the other active requirements
  of the same product and `all/` from the same repo at base (regardless of `review.requirements.enabled`, which controls
  only mixing requirements into plan and code reviews). For spec (`gatherSpecMaterial`, forge reads, no clone) — the changed
  spec files at head and at base, the other record files of the touched `<product>/<domain>` at head, and a deterministic
  **SPEC BASIS** section: the `req:` of the changed records against the requirements mirror at head (`loadRequirements`, as
  the plan merge gate; best-effort). Plus the repo's `REVIEW.md` from base (the fork lens) and
  **`components.md`** from `planReview.componentsRepo` (best-effort: unset / missing → "no map", the review does not fail).
- **Rules per kind** (`plan-review-prompt.md`): plan — the six lenses below; ecosystem — the same lenses on the new text +
  the freeze rule, no contradiction with the active docs, plans that rely on what changed; requirement — the form
  (`id/title/status/domain`, a testable MUST, `supersedes` pairs), conflicts with other requirements and with the ecosystem,
  divergence from what already exists (`components.md`) and is planned. Whether a requirement is the right business call is the
  owner's decision, not a finding. spec — meaning, not format (`spec-check norm` in CI owns the format): (a) an `active` record's
  definition/statement, deletion or status change cites a `decision:` or comes as a supersede, else `request_changes`;
  (b) `basis` REQs exist and are active (the SPEC BASIS facts); (c) no contradiction with active requirements or records;
  (d) a pure format migration (texts byte-identical, only the layout moved) is approved without nitpicks. An oversized
  spec PR gets the usual «prompt too large — a human is needed» comment.
- **Six lenses (`plan-review-prompt.md`, output in the `PLATFORM_LOCALE` language):** (1) conformance to the ecosystem/architecture v2;
  (2) domain separation (logic in the right layer; fork → generalizable code upstream); (3) **reuse-over-reinvent**
  (the main one — extend what exists rather than breed new things; a silent addition = `request_changes`);
  (4) **Occam's razor** (as simple as possible); (5) **but not simpler than necessary** (do not lose the needed seams of
  auth/billing/A2A/migrations); (6) the big picture / dead ends. Plus the false-positive contract (no nitpicking of
  prose; drop `<minConfidence`; doubt → escalation, not a block).
- **Plan merge gate** (`review.planGate`, on by default; `ac.mjs` → `planGate`). For every plan file of the PR the
  header `Requirements:` are looked up in this repo's `requirements/` **at the PR's base** (the default branch — merging
  the `req:` PR is what activates a requirement) with `loadRequirements` (`<prefix>PRODUCT` + `all/`, or every product
  directory when the variable is unset). A REQ that is missing or not `active` → `request_changes` with a fixed line,
  without the LLM and after the skeptics; a plan marked `Kind: hotfix-followup` or `Behaviour: undefined — question to
  owner <url>` gets the same line as a note instead. The result is also given to the LLM (`PLAN MERGE GATE`). A GitHub
  failure throws (queue retry): the gate never passes on missing data. Span attribute `review.plan_gate`.
- **Enabling:** variables of the `docs` repo — `<prefix>REVIEW_MODE=plan` (and `<prefix>CARD=false`).
  Material tuning — the global `config.planReview` (`coreDocs`/`maxFileBytes`/`maxTotalBytes`/`componentsPath`).

### Verdict: fewer needless human calls

An analysis of a month of reviews showed that about half of them ended with "human decision required" (the
`comment` verdict), and most of those calls were needless. Three causes — the bot saw the PR thread only on the review command,
`comment` went out unchecked, fixable findings went to a human instead of the author. Hence:

- **The thread on every review.** `gatherPriorThread` collects the bot's previous reviews (with state and commit), the PR's inline
  comments (bot findings and the replies under them) and the PR conversation — on **every** code and plan review, not only on
  the review command. In chronological order, the freshest within `review.priorThreadBytes`; best-effort (an API failure →
  a review without the thread). The model message gets a `PRIOR REVIEW & DISCUSSION` section with the rule: a point already
  answered in the thread with a decision/reference (a merged plan, the owner's reply) or already fixed is not raised again; on a
  re-review judge the delta first.
- **Finding ⇒ `request_changes` (deterministic, `escalateFindings`).** If the model returned `comment` but among the
  inline comments there is a finding ≥`minConfidence` with `severity` `blocker`/`major` (plans have no severity — for a
  plan a finding = any inline comment above the threshold), the verdict becomes `request_changes`, `ambiguous`
  is cleared, the last summary line is the `request_changes` verdict line; the model's question for a human
  (if any) stays as a "A question for a human remains after the fixes: …" line before the verdict line. It runs **before** verify —
  these findings face the skeptic like any `request_changes`.
- **Adversarial verify (`verify-prompt.md`)** — as before, see below; if all findings are refuted,
  the verdict → `comment` (the verdict line is rewritten too).
- **The human-call check (`verify-human-prompt.md`, `verifyHumanCall`).** A remaining `comment` gets one more
  cheap `verifyLlm` call: the same material (with the thread) + the PR description + summary + `needs_human_reason` +
  findings. The skeptic answers `{"genuine": bool, "why": "<in the output language>"}`. A genuine question is a decision outside the author's
  authority and the merged plan (product/money/tariffs, task scope, an external consumer of a contract without a paired change,
  an irreversible data loss, a departure from the canon unanswered by the docs/plan/thread, a personal-data-protection ↔ functionality trade-off, a change of
  the authority model), phrased as a question with options. Not genuine — merely touching a sensitive
  path, a fixable finding, a decision already recorded (merged plan / PR description / reply in the thread), a hypothesis without
  file:line, a retelling of the plan's open questions (the owner merging the plan is the decision). Not genuine → `approve`
  (no findings) or `request_changes` (findings), `ambiguous=false`, and before the verdict line a "The call for a human was withdrawn
  by the check: <why>" line. Fail-open: an error or an unparsable answer — `comment` stays. Knob `review.verifyHuman`
  (default `true`); `review.verify:false` turns off both skeptic passes.

The bot rewrites the verdict line itself every time it changes the verdict (`setVerdictLine`), so the line and the verdict never
disagree. The review result (the `review.pull` log/span) carries `llmVerdict`, `escalated`, `humanCall`
(`genuine`/`dismissed`), `thread` — they show how many human calls were withdrawn.

### Review quality (grounding enrichment)
- **REUSE INDEX (code review, the reuse lens):** the diff shows only changed files, so a duplicate in an
  UNchanged file is invisible. `gatherReuseIndex` (`core.mjs`) extracts the identifiers the PR **introduces**
  (declarations on `+` lines + kebab/snake literals), `git grep`s them across the whole clone **excluding the changed
  files**, and feeds the model '"X" already exists here: file:line'. Cheap, no index/agent. Knob `review.reuseGrep`.
- **Heuristic plan-review docs:** `heuristicPlanDocs` loads `02-authentication`/`03-billing`/
  `04-a2a-conventions` when a plan **mentions** auth/billing/A2A, even if it forgot to cite them (a frequent
  junior-author miss). `coreDocs` stays thin (00/01) so a small UI plan is not inflated.
- **Context budgets are raised:** code ~300 KB / plan ~400 KB (`review.maxTotalBytes` separate from `clone.*`, so as
  not to inflate cards). The limit is not the model window (DeepSeek has 1M tokens) but money + latency + "lost in the
  middle"; a curated selection (grep + relevant docs) matters more than raw volume.
- **Adversarial verify pass (`verify-prompt.md`):** on a `request_changes` verdict with findings — a **second**
  LLM call (a skeptical reviewer) that tries to **refute** them; refuted ones are removed, and if ALL
  blockers fail to hold → `request_changes` → `comment`+ambiguous, then the human-call check judges it
  (above). It cuts false positives — the main trust killer. +1 call only when there is something to block on.
  Fail-open (a verify failure → the original review). Knob `review.verify`.
- **Re-review via a comment:** `<review.command> <extra context>` (`/docs-review` by default) in a PR → `handleReviewCommand` forces a re-review
  at the current head (bypassing the dedup), pasting in the request text (the RE-REVIEW REQUEST section); the PR thread
  (`gatherPriorThread`) is now fed to every review, not only to the command. Guards:
  bot comments are ignored (loop), plus `author_association ≥ commandMinAssociation` (**default `NONE` — any
  user can issue the command**; the repos are private, so "any" = anyone with access to the repo. To tighten —
  set e.g. `COLLABORATOR`). Requires the App subscription to the **`issue_comment`** event. Knobs
  `review.command`/`commandMinAssociation`/`priorThreadBytes`.

## Contents
| file | role |
|---|---|
| `server.mjs` | queue worker (HTTP): parsing the YMQ trigger batch, HMAC over the exact bytes, `push` handling; `GET /`,`/health` → `ok`; sweep behind a flag. |
| `reconcile.mjs` | backfill (`workflow_dispatch`, `mode=reconcile`): a card PR in every repo of the organization (except `<prefix>CARD=false`); state in `stateRepo@doc-bot/state`. |
| `core.mjs` | LLM, marker blocks, material from the clone, card sync — every forge call goes through the provider. |
| `forge/index.mjs` | provider choice by `FORGE` (`github` by default / `forgejo`), required env check. |
| `forge/github.mjs` | GitHub provider: REST, App JWT (RS256) + installation token, Actions variables, the review lock in the state branch. |
| `forge/forgejo.mjs` | Forgejo provider: REST `/api/v1`, the bot user's token, `.diff` split per file, `new_position`/`old_position` review comments, the thread from `reviews/{id}/comments`, statuses instead of check-runs and commit comments, `bot/settings.json`, an in-memory lock. |
| `forge/common.mjs` | webhook HMAC, the bot check (`type=Bot` / `[bot]` / `BOT_LOGIN`). |
| `forge.test.mjs` / `test-fixtures/forgejo/` | offline provider tests on Forgejo fixtures; the review core with both providers on the same scenarios. |
| `sweep.mjs` / `sweep.test.mjs` | walk of open PRs without a bot review on head (flag `sweep.enabled` / `BOT_SWEEP`); offline tests. |
| `review.mjs` | PR review: gate `pull_request` (every commit)/`workflow_run` (CI) → LLM verdict → `POST /pulls/{n}/reviews`+check-run; the `mode` fork code/plan (see "PR review" / "PLAN review"); the "LLM unavailable" comment. |
| `base-merge.mjs` | the "only a base merge into the approved head" decision on top of REST (reviews, commit parents, compare); tests are in `review.test.mjs`. |
| `ingest.mjs` / `ingest.test.mjs` | webhook intake for both runtimes: a YMQ envelope or a direct webhook → the process queue (`createInbox`), graceful shutdown; offline tests. |
| `redeliver.mjs` / `redeliver.test.mjs` | redelivery of unprocessed App webhooks (`--failed-since` / `--ids`); offline tests of delivery selection. |
| `review.test.mjs` | offline unit tests of the review logic (gate/mapping/dedup/CODEOWNERS, base merge, LLM unavailable), `npm run test:review`. |
| `llm.test.mjs` | offline tests of `makeLlm`: stream, timeout, `LlmError` class by status, `npm run test:llm`. |
| `prompt.md` / `plan-review-prompt.md` / `verify-prompt.md` / `verify-human-prompt.md` / `template.md` | card prompt / plan review (six lenses) / adversarial verify (the refuting skeptic) / the human-call check (is it a genuine question) / card structure. A new prompt — add a `COPY` to the `Dockerfile`. The code-review prompt is not in the image — it is `contract.md` from `review.contractSource`. Instance placeholders (`{{ECOSYSTEM}}`, `{{ORG}}`, `{{PRODUCT}}`…) are filled in by `fillPrompt` from the config. |
| `config.json` | neutral template defaults: markers, thresholds, `review.*` / `card.enabled`, the variable prefix `vars.prefix`, `brand`. **There is no repo list anywhere** — the bot works with all repos of the organization, overrides are `<prefix>*` variables (see "Per-repo settings"). |
| `config.mjs` / `config.test.mjs` | config loading: `config.json` + the fork's `config.local.json` (deep merge), `org`/`stateRepo` from env if unset; `brand()` and prompt placeholders; merge tests and the "no instance names in `bot/`" guard. |
| `config.local.example.json` | an example fork file: the full set of values of one instance. The template has no `config.local.json` (see "Setting up a fork"). |
| `test-env.mjs` | the first import in offline tests: `BOT_CONFIG_LOCAL=none`, so tests run on the template defaults, in a fork too. |
| `repo-settings.mjs` / `repo-settings.test.mjs` | parsing repo settings (repo → organization → `config.json`) from GitHub variables or from `bot/settings.json` (Forgejo); the loaders are in the providers; offline tests. |
| `effective.mjs` | read-only: a table of effective settings across all repos and where each value came from (`doc-sync.yml`, `mode=effective`). |
| `dryrun.mjs` | local preview of the card block without writing. |
| `eval.mjs` | review eval: the code reviewer on a set of real PRs with known verdicts, nothing written (see «Review eval»). |
| `digest.mjs` / `digest-collect.mjs` / `digest-core.mjs` | digest of merged PRs (`digest.yml`): collection by an org-wide search → LLM slices → the archive and the queue in `doc-bot/state` (see "PR digest"). |
| `digest-notify.mjs` | sending the digest queue to Telegram supergroup topics (a job on `ubuntu-latest`). |
| `digest-{ecosystem,tasks,marketing,qa}-prompt.md` / `digest.test.mjs` | slice prompts / offline digest tests. |
| `i18n.mjs` / `messages.mjs` / `i18n.test.mjs` | the bot output language (`PLATFORM_LOCALE`): the `en`/`ru` dictionary, `{{OUTPUT_LANGUAGE}}` in prompts; offline tests. |
| `template.ru.md` | card structure for `PLATFORM_LOCALE=ru` (the same sections, Russian headings). |

Deploy lives in the instance infra; one of two runtimes, the code and image are shared:
- `serverless` — a container + API Gateway + a message queue with a DLQ and a trigger + a certificate, the host CNAME pointing at the gateway;
- `kubernetes` — a Deployment behind an ingress controller, DNS and certificate like the other services of the cluster.

The bot host is the same in both modes, the App's Webhook URL does not change on a switch. The image is built by
`.github/workflows/docs-bot-image.yml` (only in the repo with `DOCS_BOT_HOME=true`) or by the infra from the `bot/` hash.

### Webhook redelivery (`redeliver.mjs`)

GitHub does not retry a failed delivery by itself, and the kubernetes runtime queue lives in the pod's memory. The script asks
GitHub to send the events again on behalf of the App:

```bash
# everything that did not arrive after moment T0 (a DNS switch, the pod was down, the queue was full)
GITHUB_APP_ID=… GITHUB_APP_PRIVATE_KEY=… node bot/redeliver.mjs --failed-since=2026-11-12T10:00:00Z --dry-run
# specific events from {at:'dropped'} / {at:'dead'} log lines (GUID = X-GitHub-Delivery)
GITHUB_APP_ID=… GITHUB_APP_PRIVATE_KEY=… node bot/redeliver.mjs --ids=<guid>,<guid>
```

GitHub keeps the delivery log for 3 days. A redelivery does not cause a double review — the head-SHA dedup cuts it off.
After an LLM failure (balance, key) — first the review command in PRs with the marker comment, then redelivery of the
rest since the failure started (see "LLM unavailable" in "PR review").

### Sweep (`sweep.mjs`) — lost events without redelivery

Forgejo has no redelivery API, and the kubernetes runtime queue loses what was not started when the pod restarts. Every
`sweep.intervalMs` (15 minutes) the sweep walks the organization's repos with review enabled and queues open PRs without a
bot review on the current head — as a synthetic `pull_request/synchronize` event; from there the path is shared (gate,
dedup, lock). Works with both providers: `config.json → sweep.enabled` or env `BOT_SWEEP=true`. Kubernetes runtime only.
The cost is API requests on every pass (repos × open PRs); PRs the bot deliberately skips (a non-docs PR in a `plan` repo,
a code review without a contract) are walked again on every pass.

## Forge providers (`forge/`)

A fork picks its forge with configuration (env and `config.local.json`), not by patching `bot/`. With `FORGE` unset the
bot is the GitHub App bot, exactly as before. The core gets a provider object
(`createForge()` in `forge/index.mjs`) and calls its methods with the same signatures `(token, full, …)`; answers come in
GitHub's shape (`filename/status/patch`, a review's `state`, a comment's `line/side`). The provider also gives the webhook
header names, signature verification, event normalisation, the clone URL and git auth header, `webUrl(kind, …)` for links
to people. The plan merge gate, AC coverage and norm slice readers also go through the provider;
The digest is GitHub only.

| | GitHub (`FORGE=github`, default) | Forgejo (`FORGE=forgejo`) |
|---|---|---|
| auth | App JWT → installation token per repo; `GH_TOKEN` in Actions scripts | the bot user's static token `FORGE_TOKEN` (`Authorization: token`) |
| webhook | `X-GitHub-Event`, `X-Hub-Signature-256` (`sha256=…`) | `X-Forgejo-Event`, `X-Forgejo-Signature` (bare hex); `synchronized` → `synchronize` |
| PR files | `pulls/{n}/files` with `patch` | `pulls/{n}.diff` split per file (`parseUnifiedDiff`) |
| inline comment | `line` + `side` (+ a `start_line` range) | `new_position` / `old_position`, no range — the last line |
| prior thread | `pulls/{n}/comments` | `reviews/{id}/comments` of every review with comments |
| check-run / commit comment | check-run / commit comment | a commit status `POST /statuses/{sha}` |
| branch / file / PR by branch / merge | refs / `PUT contents` / `pulls?head=` / `PUT merge` | `POST /branches` / `POST` (create) and `PUT` (update) / `GET /pulls/{base}/{head}` / `POST merge {Do}` |
| repo settings | Actions variables `<prefix>*` | `bot/settings.json` in `stateRepo` (default branch), the same names |
| review lock | a create-only file in `doc-bot/state` | in process memory (one replica, `Recreate`) |
| base merge without the LLM | yes (`base-merge.mjs`) | no — `compare` without merge-base and patch; always a full review |
| push diff for the card | `compare` with patch | commits — the `compare` API, the diff — `git diff` of two SHAs from a depth-1 clone |
| mirrors | — | events and repo walks of mirror repos are ignored |
| redelivery | `redeliver.mjs` | none — the sweep |
| digest | yes | no: `listMergedPulls` throws "not supported" |

**The bot knows itself** by `type=Bot` / the `[bot]` suffix (GitHub) or by the `BOT_LOGIN` login (Forgejo, required): the
loop guard (incl. the push from a card merge), the review dedup by `commit_id`, skipping the bot's PRs and the bot's
signature in the thread rely on it. The verdict markers and `<!-- <brand.marker>:llm-unavailable -->` are the same for both.

**An instance on Forgejo** (env):

| variable | what | example |
|---|---|---|
| `FORGE` | provider | `forgejo` |
| `FORGE_URL` | the Forgejo API from inside the cluster (and the clone) | `http://forgejo.<ns>.svc.cluster.local` |
| `FORGE_PUBLIC_URL` | the address for links to people (optional) | `https://git.example.com` |
| `FORGE_TOKEN` | the bot user's token (`write:repository`, `write:issue`, `read:organization`, `read:user`) | from a Secret |
| `FORGE_WEBHOOK_SECRET` | the org webhook secret | from a Secret |
| `BOT_LOGIN` | the bot user's login | `review-bot` |
| `BOT_ORG` / `BOT_STATE_REPO` | organization and state repo — on Forgejo they win over the fork's `config.local.json` | `acme` / `acme/docs` |
| `BOT_CONTRACT_REPO` | the code-review contract repo (path from `review.contractSource.path`) | `acme/dev-kit` |
| `BOT_COMPONENTS_REPO` | the repo with `components.md` for plan review | `acme/dev-kit` |
| `BOT_SWEEP` | sweep of open PRs (`true` for Forgejo — there is no redelivery) | `true` |

`BOT_LOGIN`, `BOT_CONTRACT_REPO`, `BOT_COMPONENTS_REPO`, `BOT_SWEEP` work for a GitHub instance too, but it does not set
them — the behaviour is unchanged. The Forgejo org webhook: type Forgejo, JSON, events Push, Pull Request (with
Synchronized), Issue/PR Comment; the address is the bot's service in the cluster.

**`bot/settings.json`** in the state repo (Forgejo) — the same names as the variables:

```json
{ "vars": { "DOCS_BOT_REVIEW": "true" },
  "repos": { "web": { "DOCS_BOT_BRANCH": "dev" }, "docs": { "DOCS_BOT_CARD": "false", "DOCS_BOT_REVIEW_MODE": "plan" } } }
```

`vars` is the organization layer, `repos.<repo>` the repo layer. No file — the `config.json` defaults; broken JSON — the
defaults and a warning in the log. The path is `config.json → settingsPath`.

**Deploy shape on Forgejo.** The `kubernetes` runtime only (the same image, `node server.mjs`): a Deployment with **one
replica** and strategy `Recreate` — the review lock is in memory, two pods could review one head twice — and
`terminationGracePeriodSeconds` above the longest job. A ClusterIP Service in front of it; the Forgejo org webhook points at
that Service from inside the cluster, so no Ingress is needed. `FORGE_TOKEN` and `FORGE_WEBHOOK_SECRET` come from a Secret,
the rest of the env and an optional `config.local.json` (`BOT_CONFIG_LOCAL`, e.g. a mounted ConfigMap) from config.
Set `BOT_SWEEP=true`: with no redelivery the sweep is how events lost on a restart come back. The bot user needs write
access to the repos it reviews and carries cards to, and must be on the merge whitelist of protected branches if
`card.autoMerge` is on. The GitHub Actions workflows (`doc-sync.yml`, `digest.yml`, `spec-check.yml`) are GitHub-side and
are not used by a Forgejo instance; `reconcile.mjs` and `effective.mjs` run by hand with the same env.

## PR digest (`digest.yml`)

A report on the organization's merged PRs in slices: **Ecosystem** (for developers), **Tasks** (for the head and the PM),
**Marketing** (for the marketer), and in the daily one also **Testing** — what to re-check by hand, in which product and
how; its items show PR links in Telegram too. The LLM does not retell PRs but generalizes them into tasks and changes. Telegram gets a
one-screen overview: a "Key point" in 1–2 sentences, a few one-sentence items, no links on items; at the bottom a
"Details" link to the archive `.md`, with the same slices plus PR links and the full list of input PRs. The preview
(`send=false`) shows both the Telegram view and the archive version.

```mermaid
flowchart LR
  CRON["digest.yml (CD_RUNNER)"] --> S["Search API: org:<org> is:pr is:merged merged:window"]
  S --> N["digest-core: selection → syncs/rollouts → input"]
  N --> L["LiteLLM: ecosystem / tasks / marketing / testing (day only)"]
  L --> A[("doc-bot/state: bot/digest/{daily,weekly}/*.json|.md, state.json")]
  A --> T["notify (ubuntu-latest) → Telegram, a topic per slice"]
```

- **Stateless collection.** No webhooks needed: GitHub is the source of truth, the bot keeps only the `state.daily.to` /
  `state.weekly.to` mark. The window is from the mark minus `digest.overlapMin` to the run, duplicates from the overlap are cut by
  `state.daily.ids`. A failure → the mark did not move → the next run collects the window again.
- **An empty day** — no report, no message, the mark moves.
- **Weekly** — a summary of the window's daily reports plus PRs after the last daily one.
- **The `pending` queue.** `notify` sends reports in order and marks the topics sent. Not sent (Telegram,
  GitHub-hosted minutes) → stays in the queue, the next run sends it without duplicating topics already sent.
- **Visibility.** The search sees only the repos the App is installed in. A new repo without the installation silently drops out of the report.
- **Dates** are in the `DIGEST_TZ` time zone (IANA name, default `UTC`; set it in the fork's bot environment — `digest-core.mjs → TZ`).

**Manual run:** Actions → `digest` → `period` (day|week), `since`/`until` (ISO, optional), `send=false` —
a preview in the job summary without writing or sending.

**Telegram setup (one-time):** a bot at @BotFather → the `TELEGRAM_BOT_TOKEN` secret in the repo where the bot lives
(`DOCS_BOT_HOME=true`); a supergroup with topics enabled, the bot added to the group (if members may not
write — as an admin with the right to post). The group and topics are **Actions variables** of the same repo (Settings → Secrets and
variables → Actions → Variables), changed without a code edit. From a topic link `t.me/c/1234567890/5` you get
the group `-1001234567890` and the topic `5`:

| variable | what |
|---|---|
| `DIGEST_TG_CHAT_ID` | supergroup id |
| `DIGEST_TG_TOPIC_ECOSYSTEM` | topic of the "Ecosystem" slice |
| `DIGEST_TG_TOPIC_TASKS` | topic of the "Tasks" slice |
| `DIGEST_TG_TOPIC_MARKETING` | topic of the "Marketing" slice |
| `DIGEST_TG_TOPIC_QA` | topic of the "Testing" slice (daily only) |

One topic may take several slices: each goes as a separate message with its own header. To
split the slices across topics, just change a variable. If a variable is unset, `notify`
fails naming it, and the report stays in the queue.

**Knobs (`config.json → digest.*`):** `overlapMin` · `minRolloutRepos` (from how many repos identical PRs count as a rollout)
· `maxInputChars` · `llmParams` (turns DeepSeek thinking off by default: a digest needs no reasoning, and with it
the call does not fit into a 60 s gateway timeout) · `ecosystemContext` (the basis of the "Ecosystem" slice) · `planRepo` (`<org>/<repo>` of plans: `<repo>#NNN` links and the titles
of their PRs; `null` — no plans) · `products` (repo prefixes → product, otherwise `fallback`; `names.<lang>` — product
names in that output language, e.g. `names.ru`) · `telegram.messageLimit` · `telegram.maxRefsPerItem` (links per item in Telegram, 0 by default) ·
`telegram.maxItems.{day,week}.{ecosystem,tasks,marketing}` (how many slice items to show in Telegram, the rest — "N more" in the footer). The model is the repo variable
`DIGEST_LLM_MODEL`, otherwise the `LLM_MODEL` secret.

## Setup GitHub App
- **Webhook URL**: `https://<bot host>/`; **secret** = the webhook secret from the instance infra.
- **Repository permissions**: `Contents: Read and write`, `Pull requests: Read and write`, `Metadata: Read`.
  For the Hybrid review gate (`review.checkName`) add `Checks: Read and write` (otherwise the check-run is silently
  skipped — the Soft model).
  `Variables: Read` — reading the `<prefix>*` variables (without it the bot runs on the `config.json` defaults and writes
  a warning to the log).
  (Write is needed on the **code repos** — the bot writes blocks there; the App is installed on the whole organization — "All repositories".)
- **Events**: `Push` (cards) + **`Pull request`** (review on every commit —
  `opened`/`reopened`/`synchronize`/`ready_for_review`) + `Issue comment` (the review command from any user)
  + `Workflow run` (the legacy "review after green CI" trigger; can be left unsubscribed if `Pull
  request` is enough). `Pull request review` — not needed.
- Note the App ID, generate a private key (PEM). **Install** on the organization with "All repositories" — then
  a new repo comes under the bot by itself, without setup.
- Card auto-merge (`card.autoMerge`) requires the App to be in the bypass list of the organization ruleset; otherwise the card PR
  stays open, the reviewer being whoever merged.

## Per-repo settings — `<prefix>*` variables

The prefix is `config.json → vars.prefix` (`DOCS_BOT_` by default). A fork that changed the prefix lists the old one
in `vars.fallbackPrefixes`: such variables keep being read (after the variables with the main prefix of the same
layer; a repo variable still beats an organization variable).

There is no repo list: the bot serves **every** non-archived repo of the organization. GitHub Actions variables only
override behaviour. The order: **repo variable → organization variable → `config.json` → code**. They are read on
every webhook (two requests), an edit takes effect at once — no commit or redeploy. A PR cannot change variables,
so it cannot turn its own review off.

| variable (with the default prefix) | values | default | what it does |
|---|---|---|---|
| `DOCS_BOT_REVIEW` | `true`/`false` | `true` | PR review in the repo |
| `DOCS_BOT_REVIEW_MODE` | `code`/`plan` | `code` | `plan` — review of the docs repo: plans, ecosystem, requirements, spec |
| `DOCS_BOT_REVIEW_SYNC` | `true`/`false` | `false` | a full LLM review of fork `sync/upstream-*` PRs |
| `DOCS_BOT_REVIEW_SYNC_APPROVE` | `true`/`false` | `true` | with `…REVIEW_SYNC=false`: approve `sync/upstream-*` PRs without the LLM (`false` — skip) |
| `DOCS_BOT_REVIEW_BASE_MERGE_APPROVE` | `true`/`false` | `true` | approve without the LLM a push that only merged the base into the approved head (`false` — a full review) |
| `DOCS_BOT_PRODUCT` | product slug | — | with `review.requirements.enabled`: besides `requirements/all/` read the `requirements/<product>/` requirements |
| `DOCS_BOT_REQUIREMENTS_REPO` | `owner/name` | `review.requirements.repo` | the repo whose `requirements/` code and plan reviews read (with `review.requirements.enabled`); also the fallback plans repo of the acceptance-criteria check |
| `DOCS_BOT_CONTRACT_REPO` | `owner/name` | `BOT_CONTRACT_REPO`, else `review.contractSource.repo` | the repo the code-review contract is read from (path and ref stay `review.contractSource.path`/`ref`) |
| `DOCS_BOT_COMPONENTS_REPO` | `owner/name` | `BOT_COMPONENTS_REPO`, else `planReview.componentsRepo` | the repo `components.md` is read from for plan review (path stays `planReview.componentsPath`) |
| `DOCS_BOT_CARD` | `true`/`false` | `true` | card block sync (`doc-bot/card` PR) |
| `DOCS_BOT_BRANCH` | branch name | the repo's default branch | the working branch for the card and the digest (only if ≠ the default) |
| `DOCS_BOT_NARRATIVE` | comma-separated paths | — | ecosystem docs the card flags discrepancies against |

Separate from these settings is the **`DOCS_BOT_HOME=true`** variable in the repo where the bot lives: it enables
`digest.yml`, `doc-sync.yml` and `docs-bot-image.yml` (in the template and in forks without it they do not run).

- Booleans accept `true/false/on/off/1/0/yes/no`. An unparsable value is ignored with a warning, the decision
  is taken from the next layer.
- `…REQUIREMENTS_REPO` lets one bot instance serve several products whose requirements live in different docs repos:
  set it (with `…PRODUCT`) on each code repo, or once on the organization. Order: **repo variable → organization
  variable → `review.requirements.repo`**; a value that is not `owner/name` is ignored with a warning. Reviews of a docs
  repo itself (plans, requirements, spec) always read that repo's own `requirements/` and ignore it.
- `…CONTRACT_REPO` / `…COMPONENTS_REPO` let one bot instance serve several docs repos, each with its own contract and
  component map. For them the order is **repo variable → organization variable → instance env (`BOT_CONTRACT_REPO` /
  `BOT_COMPONENTS_REPO`) → `config.json`**; a value that is not `owner/name` is ignored with a warning. The bot reads
  the repo with a token for that repo (GitHub: the App must be installed on its owner). No access to the contract
  repo fails the review like a missing contract (logged with the repo, retried by the queue); no access to the
  components repo only drops the component map.
- `401/403` on reading variables (no `Variables: Read` permission) → defaults + a warning, the bot does not stop;
  `5xx`/network → an exception and a queue retry.
- Every decision is logged as a `{"at":"settings", meta, sources, warnings}` line: `sources` says which
  layer decided (`repo`/`org`). A summary across all repos — `doc-sync.yml` with `mode=effective` (or
  `GH_TOKEN=… node bot/effective.mjs [repo …]`).

## Review queue and recovery

For direct webhooks on a single replica, set `BOT_REVIEW_QUEUE_DB_PATH` to a file on a private persistent
volume and run the bot with Node 24. The bot acknowledges review events after storing them. Webhooks,
CI, and sweep share one review slot per repository and PR. Repeated delivery for the same head keeps
the existing task and its retry schedule. When Forge confirms a newer head, the queue replaces any
waiting task and cancels the worker for the old head. A request already sent to the model may have
consumed tokens before the cancellation arrived.

Malformed model output is retried immediately within the affected part. A dependency outage uses
the normal queue retry schedule, and a confirmed insufficient-balance response pauses the review model.
The direct queue checkpoints completed parts and reuses them on retry or on an explicit review command
after an incomplete review with the same inputs. The SQLite file contains review results and must remain
private. Keep the database and WAL on the same volume. A command issued after a completed review can
request another review at the same head.

For YMQ workers, set `BOT_REVIEW_STATE_REPO` to a private repository accessible by every worker, and
optionally `BOT_REVIEW_STATE_BRANCH` to an existing writable branch (defaults to the configured state branch).
The shared state stores only scheduling metadata and gives the active head a lease, so workers discard
stale deliveries and cancel superseded model calls. YMQ still owns delivery and redelivery. Completed-part
checkpoints are currently available for the direct SQLite queue. YMQ workers keep their original
execution path until the shared state repository is configured.

## Telemetry — traces and logs in Grafana Cloud

The bot may live outside the cluster, where the log collector does not see it. So `telemetry.mjs` itself
sends OTLP/HTTP JSON to the Grafana Cloud OTLP gateway: spans to Tempo, logs to Loki. Telemetry uses no SDK.
Without `OTEL_EXPORTER_OTLP_ENDPOINT` everything is off (no-op), the `console` output (platform logs) always stays.
The service name is `OTEL_SERVICE_NAME`, otherwise `config.json → brand.userAgent` (`docs-bot` by default).

**What is written.** One trace per queue message:

```
queue.message        github.event/repo/action/pr/delivery, ymq.receive_count, queue.last_attempt, bot.outcome
├─ settings.load
├─ review.base_merge review.base_merge, review.base_merge.reason   (why it was not approved without the LLM)
└─ review.pull       github.pr, git.sha, review.mode (code|plan|sync|base-merge), review.skipped | review.verdict,
   │                 review.llm_verdict, review.escalated, review.human_call, review.thread, review.outcome, llm.error_status
   ├─ review.claim → review.thread → review.material (review.prompt_chars, review.requirements; git.clone, GET api.github.com …) → review.llm (llm.chat)
   └─ review.verify (llm.chat) → review.verify_human (llm.chat, review.human_call) → review.post → review.release
```

`bot.outcome=llm_unavailable` — the LLM refused for good, a marker comment was left in the PR (see "PR review").
On refusal `llm.chat` carries `llm.error_status` and `llm.error_terminal`.

Every HTTP call inside a trace (GitHub, LiteLLM) is a CLIENT span `METHOD host` with `url.path` and
`http.response.status_code` (query and headers are not written). An exception is an `exception` event with the stack on
the span where it happened. Every `console.*` line goes to Loki with the `trace_id`/`span_id` of the current span.
`ymq.receive_count > 1` means a retry after a failed attempt.

**Where to look** (Grafana Cloud, data sources `grafanacloud-traces` / `grafanacloud-logs`):

```
{ resource.service.name = "docs-bot" && status = error }            # TraceQL: failed attempts
{ resource.service.name = "docs-bot" && span.github.pr = 189 }      # all attempts for a PR
{service_name="docs-bot"} | detected_level="error"                   # LogQL: errors
```

**Alerts.** Recommended Grafana log rules (the instance sets them up; routing is its infra):

| rule | severity | for | query (LogQL) | what it catches |
|---|---|---|---|---|
| `DocsBotLlmErrors` | `warning` | 5m | A: `sum(count_over_time({service_name="docs-bot"} \|~ "LLM -> (401\|402\|403)" [15m])) or vector(0)`; C: the same for `LLM -> 5[0-9][0-9]`; condition `$A > 0 \|\| $C > 3` | the bot gets a key, balance or access refusal from the LLM gateway (one is enough: a terminal error is one line per event) or a series of `5xx` |
| `LlmProviderOutOfBalance` | `critical` | 5m | `sum(count_over_time({service_name="<LLM gateway>"} \|~ "(?i)insufficient.?balance" [15m])) > 0` | the provider ran out of balance — all models on it go down, not only the bot |

- `408` (the LiteLLM gateway timeout) is not in `DocsBotLlmErrors` — that is background noise, not an LLM refusal. The bot's
  client timeout is written as `LLM -> timeout` and the rule does not count it either.
- `413` (the request body is over the limit of the ingress/proxy in front of the LLM) is terminal: a retry hits it again, so the
  PR comment comes at once, without queue delays. It should not happen at all: the request is capped by `review.maxPromptBytes`
  (bytes of the JSON body, default 600000; above it the reuse index and then the file bodies are dropped, and if even the diff
  does not fit — a "needs a human" comment without an LLM call), reuse-index lines are cut at 300 characters. If `413` still
  shows up, the budget has drifted from the ingress limit (LiteLLM's `proxy-body-size`): consider adding `413` to the rule.
- **Reviewer tools** (`review.tools`, `tools.mjs`; code review). The reviewer may call functions before it answers:
  `get_requirement(id)` and `search_requirements(query)` over every active requirement of the product (not only those
  in the prompt), `read_docs(path)` over the product docs repo (the plan a PR implements), `read_file(path, lines)`, `grep(text, path)` and `list_dir(path)` over a clone of the PR head (no
  escape from it). The prompt carries the requirements that fit `review.requirements.maxBytes` in full and an INDEX
  (`id — title`) of the rest, so none is out of reach. A bounded loop: at most `maxRounds` (6) tool rounds and
  `maxTotalBytes` (120000, never past `maxPromptBytes`) of results, each cut at `maxResultBytes` (16000); then the
  answer is asked for in JSON mode. The skeptic (verify) gets what the reviewer fetched, so a finding grounded on a
  fetched requirement is judged on the same text. Needs an OpenAI-compatible `tools` API behind the LLM gateway; a
  client without it, or `enabled: false`, → one plain call as before. Span attribute `review.tool_calls`.
- **Deferred by plan** (`applyDeferred`). A requirement the plan a PR implements EXPLICITLY leaves to a later slice is
  not a blocker in this PR: the reviewer marks the comment `"deferred": "<plan path> § <slice>"` (quoting the plan
  line), the bot posts it as a 🗓️ note with severity minor, and a `request_changes` that rested only on such comments
  becomes `approve` (`comment` if a human question remains). Without that line in the plan a violated requirement is a
  finding as usual.
- **Review in parts** (`review.parts`, `chunks.mjs`). A code PR whose diff is over `maxDiffChars` is split into parts
  of at most that size — files in path order, a file over the limit on hunk boundaries — up to `review.parts.max` (6)
  parts. Each part is a request of its own (the same rules, requirements and norm; the bodies of its own changed files;
  a `REVIEW IN PARTS` section with the PR's whole file list), reviewed and verified like a whole PR, at most
  `review.parts.concurrency` (3) at a time. A synthesis request then writes the review of the whole PR from the parts'
  summaries and findings, adding only findings that span parts; the verdict is the worst one. Files GitHub sent without
  a patch get it from git (a depth-1 fetch of the merge base and the head). Cost: parts + 1 reviewer calls. Span
  attribute `review.parts`; `review.parts.enabled: false` → one request, as before.
- **Coverage fails closed** (`review.coverage`). A changed file the bot did not see — its patch cut by `maxDiffChars`, or no
  patch from the forge for a file that changes lines (GitHub drops the patch of a large file) — turns the verdict into
  `request_changes` with the list of those files: the bot never approves what it has not read. With review in parts,
  unseen means beyond `review.parts.max` parts or without a patch even from git. Lockfiles, binaries,
  snapshots and minified bundles are excluded by a built-in list; `review.coverage.ignore` (CODEOWNERS-style globs) adds a
  repo's own generated paths; a pure rename does not count. `review.coverage.failClosed: false` keeps only the note.
  Requirements cut by `review.requirements.maxBytes` are a note, not a block (with reviewer tools none is cut off:
  they are in the index). Span attributes `review.unseen_files`,
  `review.requirements_omitted`.
- If something was dropped from the context to fit the limit (the reuse index, whole file bodies), the review body gets a
  note — the review ran on the diff.
- The review command gets 👀 as soon as it is accepted and always gets an answer: an "LLM unavailable" note for the same head
  does not silence a repeated command.
- The rule relies on the `LLM -> <code>` text: both the `LlmError` message and the
  `docs-bot: LLM unavailable …` line produce it (a terminal refusal is not retried by the queue — one line per event).

**Variables** (set in the instance infra): `OTEL_EXPORTER_OTLP_ENDPOINT`,
`OTEL_EXPORTER_OTLP_HEADERS` (`Authorization=Basic <base64(instanceId:token)>`), `OTEL_RESOURCE_ATTRIBUTES`
(`service.version` = the image tag), optionally `OTEL_SERVICE_NAME`. The token is a separate access policy with the scopes
`logs:write` + `traces:write`.

## Output language — `PLATFORM_LOCALE`

The bot writes reviews, PR comments, README cards, the CLAUDE.md pointer and the digest in the environment's language.
The value is the `PLATFORM_LOCALE` env: `en` or `ru`; missing or garbage → `en` (the default).
Only `i18n.mjs` reads it.

- **Where from:** in the cluster and in the serverless container — env from the instance infra;
  the digest and reconcile in GitHub Actions — the `PLATFORM_LOCALE` variable of the bot repo or the organization.
  A fork that wants Russian output sets `PLATFORM_LOCALE=ru`.
- **Prompts** are written in English, the answer language in them is the `{{OUTPUT_LANGUAGE}}` placeholder, the plan-review
  verdict lines are `{{VERDICT_APPROVE}}` / `{{VERDICT_REQUEST_CHANGES}}` / `{{VERDICT_COMMENT}}`. `fillPrompt` fills them in
  on load, including in the shared review contract. The same goes for instance values from the config
  (`{{ECOSYSTEM}}`, `{{ORG}}`, `{{PRODUCT}}`, `{{PRODUCT_ITEMS}}`, `{{PRODUCT_TITLES}}`, `{{PRODUCT_NAMES}}` (product names in the output language),
  `{{FALLBACK_PRODUCT}}`, `{{SHARED_PACKAGES}}`, `{{FORK_REPOS}}`, see `config.mjs → promptPlaceholders`).
- **The card template** is `template.md` (English) for `en` and `template.<lang>.md` for other locales (`template.ru.md`).
- **Bot strings** are the `messages.mjs` dictionary (`en` and `ru`); the brand pieces (card block name, bot signature, docs repo, skills
  plugin) `t()` takes from `config.json → brand`. The verdict lines and the
  `<!-- <brand.marker>:llm-unavailable -->` marker are parsed by `shipit.sh` and the `develop` / `dev-respond-review` skills:
  the English ones (`Verdict: no changes required.` / `Verdict: changes required — see comments.` /
  `Verdict: human decision required.`) and the Russian ones (`ru` locale) — do not change them; if you do, change the parsers in the dev plugin too.
- Logs and error texts are not translated: they are always in English.

## Secrets
**Bot container** (env from the instance infra): `FORGE` (default `github`); for GitHub — `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`; for Forgejo — the variables from "Forge providers";
`LLM_BASE_URL` (→ LiteLLM), `LLM_MODEL`, `LLM_API_KEY`, optionally `REVIEW_LLM_MODEL`, `REVIEW_VERIFY_MODEL`,
`PLATFORM_LOCALE`, `OTEL_*`, `BOT_CONFIG_LOCAL` (the path to `config.local.json`, if it is not in the image).
**GitHub (the bot repo, `DOCS_BOT_HOME=true`)** for reconcile and the digest: secrets `DOCS_BOT_APP_ID`,
`DOCS_BOT_PRIVATE_KEY`, `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY`. The digest also needs `TELEGRAM_BOT_TOKEN` (secret),
`DIGEST_TG_CHAT_ID` and `DIGEST_TG_TOPIC_*` (variables) and, optionally, `DIGEST_LLM_MODEL` (variable). Image build —
see "Setting up a fork".

## Bring-up
Deploy lives in the instance infra (registry → image → container or pod → domain and certificate).
Check: `curl https://<bot host>/health` → `ok`; GitHub App → Advanced → Recent Deliveries.

## Backfill / initial seed
The `doc-sync` workflow (`workflow_dispatch`) → `node bot/reconcile.mjs`: it walks all repos, opens a
`doc-bot/card` PR in each (regenerates the card block in the README, seeds the context pointer block in CLAUDE.md
if it is missing), and saves the state to `stateRepo@doc-bot/state`.

## Local dry-run (no writes)
```bash
GH_TOKEN=… LLM_BASE_URL=… LLM_MODEL=… LLM_API_KEY=… \
  node bot/dryrun.mjs <repo> [baseline | baseSha] [headSha]
```

### Review eval

`eval.mjs` runs the code reviewer on real PRs whose right verdict is known and scores it — the way to measure a
change to the reviewer before it ships. Nothing is written: every forge call off a read list is recorded, not made,
and the PR's earlier reviews and comments are hidden (they would leak the verdict); a closed or draft PR is reviewed
as if open, so the cases are closed draft PRs with a seeded defect (the live bot skips drafts) and merged PRs.

```bash
GH_TOKEN=… BOT_CONFIG_LOCAL=<fork>/bot/config.local.json LLM_BASE_URL=… LLM_API_KEY=… REVIEW_LLM_MODEL=… \
  node bot/eval.mjs --cases <fork>/eval/review-cases.json --out after.json
# the same cases without the change being measured:
  node bot/eval.mjs --cases … --set review.tools.enabled=false --set review.parts.enabled=false --out before.json
```

A case: `{ "id", "repo", "pr", "expect": "request_changes" | "approve", "mention": [...], "forbid": [...], "note" }` —
`mention` strings must all occur in what the bot would post. The summary line: `caught`/`defects` (seeded defects
blocked), `falseBlocks`/`clean` (clean PRs blocked), `errors`, `seconds`. Cases are product data: they live in the
fork, next to its requirements.
`baseline` — a preview of the initial full card. Prints the card block + flags, writes nothing.

## Idempotency / loops
- The bot writes to the `doc-bot/card` branch (not the default) → its commits do not trigger processing; plus the loop guard
  on a bot sender (`type=Bot` / `[bot]` / `BOT_LOGIN`); plus writing only when the block changed.
- Commits are marked `[skip ci]`; reconcile is `workflow_dispatch` only (no cron).
- A repeated delivery is safe (the same range → the same result) — this is also the insurance against queue retries
  (at-least-once): a processing failure is redelivered, after `maxReceiveCount` attempts → DLQ.

## Setting up a fork

The bot is a template tool: the code in `bot/` is shared and **not edited** in a fork (it is updated by a sync from upstream).
Everything that belongs to one instance (organization, markers, variable prefix, contract and
requirements sources, digest products) the fork puts into one file of its own.

1. **`bot/config.local.json`** — copy `config.local.example.json` and fill in your values. The file
   is merged over `config.json` (objects — key by key, arrays and strings — as a whole), so it is enough to
   list only the differences. What is usually set:

   | key | why | if unset |
   |---|---|---|
   | `org` | the organization whose repos the bot serves | `BOT_ORG`, in Actions — the repo owner; the server does not start without it |
   | `stateRepo` | the repo with the `doc-bot/state` branch (review claims, reconcile state, digest archive) | `BOT_STATE_REPO`, in Actions — the repo itself |
   | `cardMarkers` / `claudeMarkers` | block markers in README / CLAUDE.md (changing them means rewriting the blocks in all repos) | `docs-bot:card` / `docs-bot:context` |
   | `vars.prefix` / `vars.fallbackPrefixes` | the prefix of repo setting variables, old prefixes | `DOCS_BOT_`, `[]` |
   | `brand.*` | bot signature, tag in titles, the `llm-unavailable` marker, User-Agent, ecosystem name, `docsRepo`, `skillsPlugin`, package and fork examples in prompts | neutral values |
   | `review.command` | the re-review command in a PR comment | `/docs-review` |
   | `review.contractSource` | `{repo, path, ref}` of the code-review contract | code review is skipped |
   | `review.requirements.repo` | the repo with `requirements/` (per code repo: `<prefix>REQUIREMENTS_REPO`) | the requirements section is skipped |
   | `review.acCoverage.plansRepo` | the plans repo when a code PR body names the plan without a URL | `review.requirements.repo`; neither → no AC check |
   | `planReview.coreDocs` / `componentsRepo` | the core ecosystem docs and the component map for plan review | `ecosystem/README.md` / no map |
   | `digest.planRepo` / `digest.products` | the plans repo and the digest products | no plans / everything is the `fallback` |

   The file goes into the image (`COPY config*.json`); without an image — the path in the `BOT_CONFIG_LOCAL` env. Offline tests
   do not see it (`test-env.mjs`), so they pass in a fork too.
2. **Actions variables** in the bot repo: `DOCS_BOT_HOME=true` (enables the digest, reconcile and the image build),
   `CD_RUNNER` / `CI_RUNNER` (a JSON array of runner labels; without them — `ubuntu-latest`), `PLATFORM_LOCALE`,
   `DIGEST_LLM_MODEL`, `DIGEST_TG_*`; for the image build — `DOCS_BOT_REGISTRY` (registry host),
   `DOCS_BOT_IMAGE` (the full image name without a tag, e.g. `<registry>/<namespace>/docs-bot`), `DOCS_BOT_REGISTRY_USERNAME`.
3. **Secrets** in the bot repo: `DOCS_BOT_APP_ID`, `DOCS_BOT_PRIVATE_KEY`, `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY`,
   `TELEGRAM_BOT_TOKEN`, `DOCS_BOT_REGISTRY_PASSWORD` (the password or key of the registry service account).
4. **GitHub App** — see "Setup GitHub App"; install it on the organization from `org`.
5. Container deploy — in the instance infra (see "Secrets").
