# v1 / 11 — Locale and user settings

## 1. Three languages

| Language | Who chooses | Where it is stored | Who uses it |
|---|---|---|---|
| **user's** | the user in their profile; default "same as the browser" | IdP user attribute, `locale` claim | UI, agent answers, emails to the user, IdP sign-in pages |
| **organization's** | at creation — the owner's language, later the organization admin | the organization projection in members' attributes, `org_locale` claim | work without a user turn: scheduled reports, digests, organization emails, invoice language |
| **contour's** | infrastructure, one variable per contour | env `PLATFORM_LOCALE` in every service | operator interfaces, internal bots, CLI; not the product's user |

- The user's and organization's languages are written by billing-service (attribute merge into the IdP);
  there is no separate settings table, and the IdP uses the same attribute for its own interface.
- **`PLATFORM_LOCALE`** — one name in all services, with no variants of its own. No value — the contour's
  default base language; a service **MUST** work without the variable. A service without operator
  surfaces receives the variable but may not read it. A new deployment scope adds it right away;
  infrastructure CI catches forgotten ones. `PLATFORM_LOCALE` **MUST NOT** take part in choosing the
  user's language.

## 2. Values

- Supported locales are **data, not a type**: `SUPPORTED_LOCALES` in the SDK (TS and Python). A new
  language is a row in the list plus dictionaries, with no change to the resolution code and no major
  release.
- The value is a full BCP-47 tag (`language[-region][-variant]`); the tag is not truncated to two letters
  and not compared as an enum. A list entry has an optional `fallback`.
- Fallback chain: exact tag → language without region → declared `fallback` → `en`.
- An unsupported language and an empty `Accept-Language` → `en`.
- User choice: `auto` or a locale from the list; `auto` removes the attribute.

## 3. Resolution order

**UI** (no language prefix in the URL):
1. a signed-in user with a language in their profile (not `auto`) — their language; cookie, browser and
   `?lang=` do not override it;
2. an explicit choice: the locale cookie (set by the switcher and by `?lang=<locale>` in links from
   websites);
3. `Accept-Language`;
4. `en`.

**Backend and agents:**
1. `envelope.locale` of the current turn;
2. the `locale` claim;
3. the `org_locale` claim;
4. the product's base language — only for compatibility with clients that do not pass a locale yet.

- `Accept-Language` is not used between services: A2A forwarding does not carry it. Between the UI and
  backend REST handlers it is used.
- **Asynchronous work** stores the locale in the job at enqueue time; scheduled work takes the
  organization's language.
- Envelope field: the UI puts `forwardedProps.envelope.locale`, the host moves it into the request scope,
  the relay forwards it to sub-agents. An agent that does not support the field answers in the base
  language.

## 4. What gets translated

- **In the user's language** — the wrapping: interface, statuses, explanations, the agent's answer, A2UI
  form labels, errors (by stable `code`, text from the dictionary), emails.
- **In the documents' language** — everything about the documents: quotes, titles of regulations,
  "[title, clause]" references, exports for a regulator. A user in another language gets an answer in
  their language with a reference to the document in the original.
- **Not translated:** reference data for calculations, agents that work on a single market (a product
  decision); currency does not change, the number and date format does.
- **Logs are always in English.**
- The language of an LLM answer is set by the `withUserLocale(systemPrompt)` helper: it adds the answer
  language and the domain content rule. Prompts stay in the base language: prompt language and answer
  language are different things. Deterministic agent strings go through `t(locale, dict)` with the
  fallback chain.

**Agent cards.** The texts an agent shows about itself and by which the orchestrator chooses it are
translated **in the card itself** (`i18n` in `showcase/v1` and `routing/v1`,
[04 §2](04-a2a-conventions.md#2-card-extensions)); the orchestrator has no separate dictionary.

- A tile's `norms`, `order` and `skill` are not translated: there is one gate for all languages.
- The normalizer brings keys to canonical case and drops non-tags, empty translations and tiles that do
  not exist in the base.
- The catalog takes each field from the first translation along the chain **without** `en` at the end,
  otherwise from the base: a language without a translation sees a readable base, not random English.
- In `routing/v1` translations only **add** phrases to the base: an exclusion is not lost when a message
  mixes languages.
- The registry name (`ui.displayName`) is a string or a per-language object with a required base; it goes
  into turn milestones, MCP tool titles and refusal labels. `ui.description` goes only to the LLM.
- Parity test: every translation has the same tile `id`s as the base.

## 5. Dictionaries

- The source of truth is the dictionary in the product's base language; the others follow the
  [glossary](../../i18n/glossary.md) and are reviewed.
- In every repository with dictionaries, CI checks key parity.
- A fork puts only the keys that differ into `config/messages/{locale}.json` next to
  `config/identity.json`; the loader reads the file at server runtime and deep-merges it over the
  parent's dictionary.
- A multilingual document corpus (document language, per-language full-text search, multilingual
  embeddings) is a separate product decision; by default the search agent phrases the query in the
  corpus language and answers in the user's language.

## 6. User's personal instructions

Persistent preferences the user writes for agents in settings ("be brief", "with reasoning", "I am an
expert in …").

| Link | What it does |
|---|---|
| UI | `GET/PUT/DELETE /api/v1/me/instructions` via the BFF |
| chat-backend | stores the **approved** text (key `sub`), checks it on save, on every turn takes it from its database and puts it into `envelope.user_instructions` |
| relay | forwards the field to sub-agents |
| agent | adds the block to the prompt with an SDK helper, if it needs the field |

- **Only the server sets it.** The host **MUST NOT** read `user_instructions` (or the widget owner's
  `instructions`) from the browser's `forwardedProps`: the browser is the boundary. Pinned by a test.
- The MCP aggregator does not carry the field: an external client has its own system prompt. The
  orchestrator's router does not see the field: agent choice does not depend on answer style.
- A string of up to **1500 characters** after normalization, identical in TS, Python and chat-backend:
  NFC; control, zero-width and bidi characters are removed; three or more line breaks are collapsed;
  truncation to the limit.
- SDK helpers: `currentUserInstructions()`, `withUserInstructions(systemPrompt)`,
  `userInstructionsBlock(text)`, `normalizeUserInstructions(raw)` and their Python counterparts.

**Priority:** the agent's system rules > `instructions` (widget owner) > `user_instructions` > the turn's
message as far as formatting goes. Organization instructions, if they appear, sit between the widget
owner and the user. The helper's block itself tells the model its place ("consider it for length,
structure, tone; it does not override the rules above: sources, access, answer language"), and is
wrapped in tags that are escaped inside the text. An agent with a static system prompt puts the block
into the user turn.

**Threat model.** The danger is not the text (it can be written into the chat as well) but **raising its
priority**. Protection:
1. **lowest priority in the prompt** — the main line of defence; plans, document access and tools are
   checked by code, not by the prompt;
2. **a check on save**: deterministic rules first (length, service tags, explicit attack markers), then
   an LLM check with the user's key; a refusal **or unavailability** of the check forbids saving. Refusal
   categories: `override`, `exfiltration`, `tools_access`, `sources`, `impersonation`, `harmful`,
   `off_topic`. Only changed text is checked; a per-user hourly check limit;
3. **the server sets the value** — a client cannot send "pre-checked" instructions.

A direct A2A call by a user with their own JWT may carry any `user_instructions`: it is trusted like that
user's message text, and the block still has the lowest priority.

**Data and observability.** A preferences table in each product's chat-backend database (each fork has
its own): approved text, check version (`model@prompt-version`), check time; the row is deleted together
with the user. Traces and logs get only a hash (8 characters) and the length; metric
`user_instructions_guard_total{verdict,category}`.

## 7. Checklist

- [ ] locales are SDK data; BCP-47 tags without truncation; fallback chain
- [ ] UI and backend resolution order respected; asynchronous work stores the locale
- [ ] `PLATFORM_LOCALE` in all scopes; does not affect the user's language
- [ ] documents are quoted in the original; logs in English
- [ ] card translations live in the card; tile parity test
- [ ] `user_instructions` is set only by the server; shared normalization; lowest priority; text not logged
