# CLAUDE.md — docs-bot (the `bot/` subsystem)

A guide for the agent: what this is, how it is built, where things live and which pitfalls to watch — **so you do not
re-learn the code every session**. Depth and operations are in [`README.md`](./README.md) next to it.

## What it is

An event-driven bot for GitHub or Forgejo (Node.js, ESM, **zero-dep** — only `node:*` plus `git`/LLM over HTTP). The forge is
chosen by `FORGE=github|forgejo` (unset — GitHub); the differences live only in the `forge/` providers (README → "Forge providers").
Three functions:

1. **Component cards** — on a `push` to any repo of the organization it regenerates the card block (`cardMarkers`) in its `README.md`
   from the code and opens a `doc-bot/card` PR; with `card.autoMerge` it merges it right away (`mergeCardPR`) and deletes the branch —
   this needs the App in the bypass list of the org ruleset, otherwise the PR stays open, as before.
2. **PR review** — on `pull_request`/`workflow_run` it runs an LLM review of code or plans (`docs/plans/*.md`) and
   posts `POST /pulls/{n}/reviews`; the `review.command` comment command (default `/docs-review`) forces a re-review.
3. **PR digest** — on a schedule in GitHub Actions (not in the container) it collects the organization's merged PRs, the LLM
   summarizes them into slices (the daily one also has "Testing"), the report goes to Telegram supergroup topics. README → "PR digest".

Deploy lives in the instance infra, with a runtime of your choice: `serverless` (a container, the webhook goes API Gateway → **YMQ** queue)
or `kubernetes` (a pod in the cluster, GitHub sends the webhook straight to the Ingress, the queue is in process memory). One codebase, both entries — `ingest.mjs`.

## File map

| file | role | key symbols |
|---|---|---|
| `server.mjs` | entry point: HMAC over the exact bytes, routing by the provider's event header, sweep behind a flag, SIGTERM → drain | `handleQueueEvent`, `handleMessage`, `handleSweepJob`, `processEvent`, `dispatch`, `handlePush`, `pickHeader` |
| `forge/index.mjs` / `forge/github.mjs` / `forge/forgejo.mjs` / `forge/common.mjs` | forge providers: chosen by `FORGE`; GitHub — the REST/App code (API calls, App token, claims, card PRs); Forgejo — `/api/v1`, `.diff`, `new_position`, statuses, `bot/settings.json`, in-memory lock | `createForge`, `createGithubForge`, `createForgejoForge`, `parseUnifiedDiff`, `verifyHmac`, `isBotUser` |
| `sweep.mjs` | walk of open PRs without a bot review on head → a synthetic `pull_request` into the queue | `sweepTargets`, `sweepJob`, `runSweep` |
| `ingest.mjs` | HTTP entry of both runtimes + the process queue (retries, `{at:'dropped'/'dead'}`) | `createRequestHandler`, `createInbox`, `webhookJob` |
| `redeliver.mjs` | redelivery of App webhooks (`--failed-since` / `--ids`) | `selectFailed`, `selectByIds` |
| `review.mjs` | the whole PR/docs review path (plans, ecosystem, requirements, spec) + approval of fork syncs | `reviewGateDecision`, `commandGateDecision`, `handleReviewGate`, `handleReviewCommand`, `reviewOnePull`, `syncApproveOnePull`, `normalizeEvent`, `mapVerdictToGithub`, `escalateFindings`, `verifyHumanCall`, `formatPriorThread`, `applyDeterministic`, `docKindsOf`, `specBasisCheck` |
| `ac.mjs` | plan header, the acceptance-criteria table, test tags and e2e `covers`, the plan merge gate, AC coverage of a checkout — the patterns `tools/spec-check` mirrors | `parsePlanHeader`, `parseAcTable`, `planGate`, `acCoverage`, `planRefOf`, `scanAcTags` |
| `norm.mjs` | the norm slice of a code review: `spec-binding.yaml` at head, record ids from the diff's labels, the touched records at the pinned docs SHA — the label patterns `tools/spec-check` mirrors | `parseBinding`, `touchedCandidates`, `sliceRecords`, `selectNorm`, `renderNormSection`, `loadNormSlice` |
| `publish-map.mjs` | MAP publishing: the last step of `.github/workflows/spec-map.yml` — a service's `spec-check map` output → a `doc-bot/spec-map-<service>` PR in the docs repo (card path) | `publishPlan`, `allowedPath`, `readOut` |
| `base-merge.mjs` | the "the push only merged the base into the approved head" decision on top of REST (fail-closed) | `baseMergeDecision`, `approvedAnchor`, `walkBaseMerges`, `onlyApprovedLines`, `baseMergeApproveBody` |
| `core.mjs` | LLM + marker blocks + material from the clone + cards (the forge — through the provider) | `makeLlm`, `LlmError`, `llmErrorReason`, `syncRepoRange`, `gatherBaseline`, `gatherReuseIndex` |
| `repo-settings.mjs` | repo settings from `<vars.prefix>*` variables (+ `vars.fallbackPrefixes`), walking the installation's repos | `resolveRepoMeta`, `loadRepoMeta`, `listOrgRepos`, `cardEnabled`, `isSyncBranch`, `sameOrg` |
| `effective.mjs` | table of effective settings per repo (read-only) | — |
| `clone.mjs` | ephemeral `git clone` at head for grounding (URL and auth from the provider); a diff of two SHAs for Forgejo | `withRepoClone`, `diffCommits` |
| `telemetry.mjs` | OTLP/HTTP JSON spans + logs → Grafana Cloud (Tempo + Loki), no SDK; `console.*` and `fetch` bridges | `span`, `currentSpan`, `flush`, `installConsoleBridge`, `installFetchTracing` |
| `reconcile.mjs` | card backfill over all repos of the organization (`workflow_dispatch`, `mode=reconcile`) | — |
| `digest.mjs` / `digest-collect.mjs` / `digest-notify.mjs` | PR digest to Telegram (`digest.yml`) | `collect`, `searchMerged`, `enrichPull`, `sendMessage` |
| `digest-core.mjs` | the pure digest core | `computeWindow`, `classifyPull`, `collapseItems`, `buildDigestInput`, `parseDigestJson`, `sliceBlocks`, `chunkBlocks`, `advanceState`, `markSent` |
| `dryrun.mjs` | local card preview without writing | — |
| `i18n.mjs` / `messages.mjs` | output language `PLATFORM_LOCALE` (en\|ru, default en): the string dictionary, prompt placeholders | `t`, `fillPrompt`, `verdictLines`, `VERDICT_PREFIX`, `resolveLanguage` |
| `config.mjs` | config loading: `config.json` + the fork's `config.local.json` (deep merge), `org`/`stateRepo` from env, `brand()`, prompt placeholders | `CONFIG`, `loadConfig`, `deepMerge`, `brand`, `cardBlockName`, `promptPlaceholders` |
| `config.local.example.json` | an example fork file (all instance values); the template has no `config.local.json` | — |
| `config.test.mjs` / `review.test.mjs` / `repo-settings.test.mjs` / `telemetry.test.mjs` / `ingest.test.mjs` / `redeliver.test.mjs` / `llm.test.mjs` / `i18n.test.mjs` / `digest.test.mjs` / `ac.test.mjs` / `norm.test.mjs` / `req-frontmatter.test.mjs` / `forge.test.mjs` / `sweep.test.mjs` | **offline** unit tests of the pure logic (`base-merge.mjs` is in `review.test.mjs`); the first import is `test-env.mjs` — tests run on the template defaults | — |
| `config.json` | neutral defaults: thresholds, `review.*` / `card.enabled` / `card.autoMerge`, `ingest.concurrency`, `vars.prefix`, `brand` | — |
| `*.md` prompts | `prompt.md` (card) / `plan-review-prompt.md` (6 lenses + the ecosystem / requirement / norm-record sections) / `verify-prompt.md` (findings skeptic) / `verify-human-prompt.md` (human-call skeptic) / `template.md` (`template.ru.md` for `ru`) — each is `COPY`'d in the `Dockerfile`; the code-review prompt is `contract.md` from `review.contractSource`, loaded on every review (unset → code review is skipped); instance values are `{{ECOSYSTEM}}`/`{{ORG}}`/`{{PRODUCT}}`… placeholders from the config | — |

**There is no repo list.** The bot serves every repo of the `cfg.org` organization; overrides are GitHub Actions variables
`<vars.prefix>*`, `DOCS_BOT_*` by default (repo → organization → `config.json`), read on every webhook (`loadRepoMeta`) and put into
`cfg.repos = { [repo]: meta }` in the old shape — `resolveReviewCfg`/`syncRepoRange` read them as before.
`403` on variables → defaults + a warning; `5xx` → throw → retry. The table is in README → "Per-repo settings".

## Architecture model — "pure core + I/O shell"

This is the main key to navigation. **Pure functions** (no network/token/LLM) make the decisions and are covered by
offline tests; **I/O functions** only orchestrate them and talk to the network.

- Pure (tests — `review.test.mjs`, `repo-settings.test.mjs`): `resolveRepoMeta`, `isSyncBranch`, `reviewGateDecision`, `commandGateDecision`, `normalizeEvent`,
  `resolveReviewCfg`, `mapVerdictToGithub`, `parseReviewJson`, `parseVerifyJson`, `applyVerifyResult`,
  `setVerdictLine`, `effectiveVerdict`, `isFinding`, `escalateFindings`, `parseHumanVerifyJson`,
  `applyHumanVerifyResult`, `formatPriorThread`, `priorThreadSection`,
  `ownersForPaths`, `isPlanPR`, `buildReviewUserMessage`, `heuristicPlanDocs`, `syncApproveBody`,
  `parseRequirementFile`, `selectActiveRequirements`, `renderRequirementsSection`, `planGateFindings`, `acFindings`,
  `applyDeterministic`, `docKindsOf`, `buildPlanReviewUserMessage`, `specRecordsOf`, `specBasisCheck`, `specBasisSection`, `namedTexts`; everything in `ac.mjs` except `scanAcTags` (tests — `ac.test.mjs`); everything in `norm.mjs` except `loadBinding`/`loadNormSlice` and the pure part of `publish-map.mjs` (tests — `norm.test.mjs`).
- I/O (throw on **transient** failures → the queue retries; terminal conditions → `{ignored}`/`{skipped}`):
  `handleReviewGate`, `handleReviewCommand`, `reviewOnePull`, `syncApproveOnePull`, `handlePush`, `syncRepoRange`.

Contract rule: a terminal refusal = return an `{ignored/skipped}` object; a transient one (network/LLM/broken model
JSON) = **throw**, so the message is redelivered (the head-SHA dedup prevents a duplicate review).

## Flow 1 — intake and routing

```mermaid
flowchart TD
  GH["GitHub webhook"] --> GW["serverless: API Gateway (cloud_ymq)"]
  GW -->|"ack 2xx"| GH
  GW --> Q[("YMQ")] --> SRV["server.mjs · handleMessage"]
  GH --> ING["kubernetes: Ingress → ingest.mjs (HMAC → 202)"]
  ING --> IB[("createInbox · process queue")] --> SRV
  SRV --> SIG{"HMAC ok?"}
  SIG -->|"no"| DROP["drop, no retry"]
  SIG -->|"yes"| EV{"event (X-GitHub-Event / X-Forgejo-Event → forge.normalizeEvent)"}
  EV -->|"push"| HP["handlePush → card block"]
  EV -->|"pull_request / workflow_run"| HRG["handleReviewGate"]
  EV -->|"issue_comment"| HRC["handleReviewCommand"]
```

## Flow 2 — the review gate (`reviewGateDecision`)

**Two triggers, one dedup by head SHA** (see README → "PR review"):

```mermaid
flowchart TD
  E["event"] --> K{"kind?"}
  K -->|"pull_request"| PA{"action ∈ opened/reopened/synchronize/ready_for_review?"}
  PA -->|"yes"| G["org repo? review on? onCommit (except sync)? not a bot? head SHA?"]
  K -->|"workflow_run"| WA{"completed + CI success + name=ciWorkflow?"}
  WA -->|"yes"| G
  G --> S{"branch sync/upstream-* and review.sync off?"}
  S -->|"no"| R["reviewOnePull"] --> D{"already reviewed this head SHA?"}
  D -->|"no / force"| LLM["LLM verdict → createReview + check-run"]
  S -->|"yes, syncApprove"| SA["syncApproveOnePull → APPROVE without LLM (+ check-run success)"]
  S -->|"yes, syncApprove off"| SK["skip"]
```

- **`pull_request`** — a review on **every commit** (`synchronize`), enabled by `review.onCommit` (default `true`).
  ONLY 4 actions are accepted; everything else (incl. `review_requested` from our own `requestReviewers`) is
  ignored — that is the loop guard.
- **`workflow_run`** — the legacy "after green CI"; with `onCommit:true` it is redundant (the dedup absorbs it).
- **`<review.command> <context>`** (`commandGateDecision`) — a forced re-review bypassing the dedup; the threshold
  `commandMinAssociation` **= `NONE` (any user)**; bot comments are ignored anyway.

## Flow 3 — from the LLM answer to the verdict (fewer needless human calls)

An analysis of a month of reviews showed that about half ended with "human decision required", most of them needlessly. Hence the chain in `reviewOnePullSpanned`:

```mermaid
flowchart TD
  T["gatherPriorThread — on EVERY review: bot reviews + inline findings and replies + the PR conversation"] --> L["LLM review"]
  L --> E{"comment + finding ≥ minConfidence? (code: blocker/major; plan: any inline)"}
  E -->|"yes"| RC["escalateFindings → request_changes, verdict line rewritten, the question kept as a 'remains after the fixes' line"]
  E -->|"no"| V
  RC --> V["verifyBlockingFindings (verify-prompt.md) — only on request_changes; all refuted → comment"]
  V --> H{"still comment?"}
  H -->|"yes"| HV["verifyHumanCall (verify-human-prompt.md): genuine?"]
  HV -->|"no"| AR["approve (no findings) / request_changes (findings) + 'call for a human withdrawn by the check: …'"]
  HV -->|"yes / failure / garbage"| C["comment + @mention of the owners"]
  H -->|"no"| P["post"]
```

- The bot changes the verdict → `setVerdictLine` rewrites the verdict line (`Verdict: …`, or its ru-locale equivalent); the line and the verdict must not disagree.
- Both skeptics run on the cheap `verifyLlm`. The findings verify throws on an LLM failure (queue retry, as before);
  the human-call check is **fail-open without a throw** (error/garbage → `comment` stays).
- The PR description (`pr.title`+`pr.body`, ≤6000 characters, `prDescriptionOf`) is seen by both the main reviewer (code and plan) and the human-call skeptic: the contract treats decisions recorded in the description as settled and asks to put evidence there (`terraform plan` output, the paired PR for a catalog bump).
- The review result carries `llmVerdict`/`escalated`/`humanCall`/`thread` (and the `review.pull` span attributes).

## Invariants and pitfalls (do not break them when editing)

- **Loop protection is by construction.** Do not subscribe the bot to `pull_request_review`/`check_run`; on
  `pull_request` accept only the "content" actions. Our own card commits go to the `doc-bot/card` branch +
  `[skip ci]` and produce no PR events. Always skip bot-sender/bot-authored PRs.
- **HMAC is over the EXACT bytes** of the body (`isBase64Encoded` is honoured). Do not parse-and-rebuild the body before the check.
- **A direct webhook and a YMQ message have one format.** `webhookJob` wraps a direct webhook into the same request JSON
  (base64 body) the gateway produces, so a single `handleMessage` works from there. Do not add a second processing path.
- **The kubernetes runtime queue is in memory.** A pod restart loses what was not started — it is in the `{at:'dropped'}` log, bring it
  back with `redeliver.mjs --ids` (GitHub) or wait for the sweep (`sweep.enabled` / `BOT_SWEEP`; Forgejo has no redelivery). Keep the pod's `terminationGracePeriodSeconds` above the longest job (currently 660 s).
- **The forge only through the provider.** A new API call is a method in `forge/github.mjs` and `forge/forgejo.mjs`
  with one signature `(token, full, …)` and a GitHub-shaped answer; the core (`review.mjs`, `core.mjs`, `server.mjs`,
  the `gather*` helpers of the plan gate, AC and norm) builds no URLs and does not know which forge is behind it. The
  core scenarios run against both providers in `forge.test.mjs`. The bot knows itself by `isBotUser` (`type=Bot` /
  `[bot]` / `review.botLogin` ← `BOT_LOGIN`, required for Forgejo). `publish-map.mjs` and the digest are GitHub only.
- **`REVIEW.md` is taken from the BASE branch** — a PR cannot rewrite its own review rules.
- **Deterministic checks have the last word.** The plan merge gate (plan PRs) and AC coverage (code PRs) are computed
  without the LLM, shown to it as facts and applied by `applyDeterministic` AFTER both skeptics — they cannot be refuted.
  The gate reads the mirror at the plan PR's base and throws on a GitHub failure (never passes on missing data); AC
  coverage is best-effort like the requirements. The patterns live only in `ac.mjs`; `tools/spec-check/spec_check/ac.py`
  mirrors them and `ac.test.mjs` fails on drift.
- **The norm slice informs, it does not block.** A code PR of a repo with `spec-binding.yaml` gets a `NORM (touched
  records)` section: label candidates from the diff (hunks + the enclosing Python decorators in the head clone), intersected
  with the record ids at the PINNED docs SHA, plus the principles they cite, capped at `review.norm.maxBytes`. The norm
  lens of the contract judges against it. Any failure → `(unavailable: …)`, the review runs. The label patterns live only
  in `norm.mjs`; `spec_check/labels.py` mirrors them and `norm.test.mjs` fails on drift.
- **Requirement front matter is flat, not YAML** (`parseRequirementFile`). `spec_check/frontmatter.py` is its port;
  both parse `tools/spec-check/tests/fixtures/req-frontmatter/` against one `expected.json` (`req-frontmatter.test.mjs`
  and the pytest). Change the parser → change both and the expected JSON.
- **The `alreadyReviewed` dedup** is by `commit_id === headSha` among the bot's reviews. A force (the review command) bypasses it.
- **Broken/empty JSON from the LLM = throw** (transient), NOT `skipped`. Reasoning models leak
  `<think>…</think>` and `json` code fences — `parseReviewJson`/`parseVerifyJson` strip them.
- **The review LLM is a reasoning model** (`REVIEW_LLM_MODEL`, e.g. DeepSeek-v4-pro), `stream:true`,
  `temperature` is omitted. Run LiteLLM with `drop_params:true`.
- **The `docs` repo: `<prefix>CARD=false`** (no card) + `<prefix>REVIEW_MODE=plan` (reviews only docs PRs — `docKindsOf`: plans,
  `ecosystem/`, `requirements/`, `spec/` without the generated MAP/matrix; the review command on any other PR gets a `review.notDocsPr` comment).
- **Telemetry does not change control flow.** `span()` rethrows the error as is; an export failure is written to
  the raw `console` and does not fail the message. `flush()` goes BEFORE the trigger answer (after the answer the container is frozen).
  Wrap a new review step in `span('review.<step>', …)`; HTTP calls and `console.*` land in the trace by themselves.
- **A base merge into an approved head is approved without the LLM** (`autoReviewOnePull` → `baseMergeOnePull`, the decision is in
  `base-merge.mjs`): the bot's last review is APPROVED at A, from H to A there are only base merges (≤ 5), no lines beyond
  the approved ones. Fail-closed: any doubt → a full review. Automatic triggers only; the review command and `mode=plan` get
  a full review. The switch is `<prefix>REVIEW_BASE_MERGE_APPROVE=false`.
- **LLM unavailable — do not stay silent.** `makeLlm` throws `LlmError {status, terminal, reason}`; `401/402/403` are terminal.
  `reviewOnePull` on a terminal failure or on the queue's last attempt (`lastAttempt` from `server.mjs`) writes one
  comment per (PR, head) with the `<!-- <brand.marker>:llm-unavailable -->` marker (a contract with the `develop` skill) and
  returns `{outcome:'llm_unavailable'}` instead of throwing. The error message starts with `LLM -> <code>` — the
  `DocsBotLlmErrors` alert watches for it (README → "Telemetry"), do not change the format.
- **Instance values live only in the config.** Organization, markers, prefixes, command, contract and
  requirements sources, products — `config.json` (neutral defaults) + the fork's `config.local.json`. The code and prompts of `bot/`
  carry no company or product names — the guard in `config.test.mjs` checks it.
- **Output language only via `i18n.mjs`.** Text for people (reviews, comments, cards, digest) is a key in
  `messages.mjs` in both languages (en is the default, ru a supported locale), in a prompt — `{{OUTPUT_LANGUAGE}}`. The ru
  verdict lines stay byte for byte: `shipit.sh` and the dev-plugin skills parse them and the `llm-unavailable` marker, and the English `Verdict: …` too.
- **`sync/upstream-*` PRs are approved without the LLM** by default (`review.sync:false` + `review.syncApprove:true`;
  variables `<prefix>REVIEW_SYNC` / `<prefix>REVIEW_SYNC_APPROVE`): the code was already reviewed upstream.
  The decision is by the head branch prefix only (not by the title: sync titles differ, the branch is one); this is a deliberate
  owner decision — the team is trusted, the bot does not check the sync content. Early exits, dedup and claim are the same
  as for a review. `syncApprove:false` → the old skip; `sync:true` → a full LLM review; the review command is always a full review.

## Knobs (config.json → `review.*`; per repo via variables — only `enabled`/`mode`/`sync`/`syncApprove`/`baseMergeApprove`/`product`)

`enabled` · `mode`(code|plan) · **`onCommit`**(default true — a review on every commit; false = CI only) ·
`ciWorkflow` · `reviewFile` · `checkName`(null=Soft / "docs-review"=Hybrid, needs Checks:write) ·
`minConfidence` · `maxComments` · `verify`(off = both skeptics) · **`verifyHuman`**(default true — the
human-call check) · `priorThreadBytes`(thread budget, default 24000) · `command` · **`commandMinAssociation`**(default NONE=anyone) ·
`sync`(default false) · **`syncApprove`**(default true — approve syncs without the LLM) · `syncBranchPrefix` ·
**`baseMergeApprove`**(default true — approve base merges without the LLM) ·
`reuseGrep` · budgets `maxFileBytes`/`maxTotalBytes`/`reuseIndexBytes` · **`maxPromptBytes`** (default 600000 — a hard cap on the LLM request body in bytes; above it the reuse index and then the file bodies are dropped) ·
**`requirements`**(`{enabled:false, repo, path, maxBytes}` — product requirements into the prompt; the product is `<prefix>PRODUCT`, a load failure does not fail the review).

## Tests / checks

```bash
node --check bot/review.mjs && node --check bot/server.mjs   # syntax
node bot/review.test.mjs                                     # offline logic (no network/token/LLM needed)
node bot/digest.test.mjs                                     # offline digest logic
node bot/config.test.mjs                                     # config.json + config.local.json, placeholders, brand guard
node bot/repo-settings.test.mjs                              # <prefix>* variables (fetch stubbed)
node bot/telemetry.test.mjs                                  # OTLP spans/logs (export stubbed)
node bot/ingest.test.mjs                                     # webhook intake, process queue, drain
node bot/redeliver.test.mjs                                  # choosing deliveries to redeliver
node bot/llm.test.mjs                                        # makeLlm: stream, timeout, LlmError class
node bot/i18n.test.mjs                                       # PLATFORM_LOCALE: dictionary, prompts, en/ru verdict lines
node bot/ac.test.mjs                                         # AC table, tags, covers, plan merge gate; spec-check pattern parity
node bot/norm.test.mjs                                       # norm slice, MAP publishing; spec-check label parity
node bot/req-frontmatter.test.mjs                            # requirement front matter; spec-check parser parity
node bot/forge.test.mjs                                      # github|forgejo providers, the review core on both (Forgejo fixtures)
node bot/sweep.test.mjs                                      # sweep of open PRs without a review on head
```
Changing a pure gate/mapping function — **first edit/add a case** in `review.test.mjs`; it catches
contract regressions without the network.
