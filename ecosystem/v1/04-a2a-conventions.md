# v1 / 04 — A2A conventions

How agents describe themselves, what travels in every message and how tasks behave. The agent host
implements these conventions once ([05 §5](05-agent-registry-and-routing.md#5-agent-host)); an agent
fills in its card and writes cognition.

## 1. Agent card

`/.well-known/agent-card.json` is the source of truth about the agent's skills, address and
requirements. An agent is shared between products: the card **MUST NOT** contain a binding to a product.

```jsonc
{
  "name": "…", "url": "…", "protocolVersion": "0.3",
  "securitySchemes": { "bearerAuth": { "type": "http", "scheme": "bearer", "bearerFormat": "JWT" } },
  "defaultOutputModes": ["text/markdown", "text/plain", "application/vnd.a2ui.<catalog>+json"],
  "capabilities": { "streaming": true, "extensions": [ /* showcase/v1, routing/v1 */ ] },
  "skills": [{ "id": "calc-heat", "name": "…", "description": "…" }],
  "x-agent": {
    "auth":    { "required": true },
    "billing": { "type": "metered|llm-tokens|none", "metricCode": "…", "feature": "calc-agent", "privilege": "calc-agent-allowed" },
    "skills": {
      "calc-heat": { "billing": { "type": "metered", "metricCode": "calc_heat", "feature": "calc-agent", "privilege": "calc-heat-allowed" } },
      "calc-air":  { "billing": { "type": "metered", "metricCode": "calc_air",  "feature": "calc-agent", "privilege": "calc-air-allowed" } }
    },
    "skillsIo": { "calc-heat": { "input": { /* JSON Schema */ }, "output": { /* JSON Schema */ } } }
  }
}
```

- The extension block is called `x-agent` (the name is set by the host parameter `cardExtensionKey`; a
  fork **MAY** publish its previous name, readers accept both for a transition period).
- **The host makes the card hybrid**: the agent describes it in A2A 0.3 form, the host adds
  `supportedInterfaces` with JSON-RPC 1.0 and 0.3. 0.3 and 1.0 clients migrate independently of agents.
- **Per-skill billing is additive.** A card without `skills` behaves as before: the agent gate covers all
  skills. A skill without an entry is gated at the agent level. A skill's `feature` **MUST** match the
  agent's `feature` ([03 §5](03-billing-and-entitlements.md#5-features-and-privileges)).

**Two access barriers for a skill:**

1. **The orchestrator's catalog filter** — UX: the planner does not see what was not sold. The filter is
   **fail-open** (card unavailable or without billing — the agent is visible).
2. **The preflight on the agent** — the only barrier protecting money: an agent can be called bypassing
   the orchestrator (MCP, direct A2A). An agent with several skills **MUST** keep a `skill → privilege`
   mapping and call `assertExecutionAllowed` in the skill branch, defaulting to the agent privilege.
   Without the mapping one purchased privilege opens all skills.

## 2. Card extensions

Extensions live in `capabilities.extensions[]` with a URI identifier (`required: false`). The URI is an
identifier, not an address: `https://<schemas-host>/a2a/extensions/<name>/v1`. The SDK accepts a list
of allowed URIs (`acceptedUris`), so a fork can publish its previous URI until readers are updated.

### `showcase/v1` — showcase

The agent describes itself for the "Agents" catalog and the empty chat screen.

```jsonc
{ "uri": "https://<schemas-host>/a2a/extensions/showcase/v1", "required": false,
  "params": {
    "title": "…",                 // required, ≤ 60
    "summary": "…",               // required, ≤ 160
    "computes": "…",              // ≤ 240
    "norms": [{ "code": "…", "title": "…" }],   // ≤ 4, verifiable references to regulations, if any
    "starter": "…", "examples": ["…"], "order": 1,
    "capabilities": [             // ≤ 6: modes of one agent, each is a tile
      { "id": "find", "title": "…", "summary": "…", "starter": "…" },
      { "id": "org-docs", "title": "…", "summary": "…", "skill": "org-docs" }   // the tile gate belongs to the skill
    ],
    "i18n": { "en": { "title": "…", "summary": "…", "capabilities": [{ "id": "find", "title": "…" }] } }
  } }
```

- Normalization is **lenient**: long values are truncated with an ellipsis (in code points), broken
  elements are dropped. A profile without `title`/`summary` is invalid — the agent is not in the catalog
  (this does not stop it from working).
- `capabilities[].id` is a slug `^[a-z0-9][a-z0-9-]{0,39}$`, unique within the agent; the order is the
  array order.
- A tile's `skill` refers to a skill of the same card; only an organization that passes the skill gate on
  top of the agent gate sees the tile. The gate is not stored in the showcase — it is in the card's billing.
- **The catalog unit is the agent.** A mode that needs to be gated separately is made a skill with
  per-skill billing, and the tile refers to it.
- The catalog returns **only what is available** to the organization; an agent with no tiles left drops out.

### `routing/v1` — routing profile

```jsonc
{ "uri": "https://<schemas-host>/a2a/extensions/routing/v1",
  "params": {
    "domains":  ["…"],            // ≤ 12 phrases ≤ 80: what the agent is about
    "intents":  ["engineering_calculation"],   // ≤ 16 codes from the fork's open intent list
    "excludes": ["…"],            // ≤ 12 phrases ≤ 160: what NOT to give the agent
    "i18n": { "en": { "domains": ["…"], "excludes": ["…"] } }
  } }
```

- The intent list is **fork data**, not a closed SDK enum (`normalizeAgentRoutingProfile(value,
  { intents })`). Continuing an open HITL is an orchestrator mode, not an intent.
- An agent without a valid profile does not get into the planner's capability catalog.
- Translations only add phrases to the base; a broken translation is dropped, the profile stays.

## 3. Envelope `metadata.envelope`

The single request context block. It is forwarded along the whole chain together with the JWT
(including agent → sub-agent).

```jsonc
{ "envelope": {
    "tenant": "user:<sub>",
    "product": "<product>",               // a tag, not a billing key
    "channel": "web",                     // web | widget | desktop | mcp
    "app_id": "<product>",
    "thread_id": "th_…",
    "session_id": "…",                    // anonymous widget session
    "context_refs": ["project:p_1", "chat-attachment:f_2"],
    "context_files": [ /* attachment manifest, 09 §4 */ ],
    "intent": { "skill": "calc-heat", "params": { } },
    "locale": "en",                       // 11
    "confirm_mode": "ask",                // ask | auto, 10 §3
    "instructions": "…",                  // widget owner's policy
    "user_instructions": "…"              // user preferences, 11 §6
} }
```

- The envelope key is set by a host parameter (`envelopeKey`, default `envelope`); the parser reads the
  neutral key and the fork's previous one, and the relay writes both during a transition period.
- **The boundary stamps, the chain forwards.** Fields are set by the entry surface (BFF, widget-backend,
  orchestrator, MCP aggregator) from verified data; further down the chain they do not change. Fields
  set only by the server (`user_instructions`, `instructions`, `confirm_mode`) **MUST NOT** be accepted
  from the browser's `forwardedProps`.
- All fields except `tenant`/`channel` are **optional and additive**: an agent that does not support a
  field ignores it, and rollout can happen in any order. The Python host passes only known keys, so a
  new field reaches a Python agent after an SDK bump.
- The envelope is not identity: `tenant` and `product` are checked against the verified token.

## 4. Dual-mode intent

> **DECISION:** an agent has an intent node with two modes. If there is a structured `envelope.intent`
> from the orchestrator or a higher-level agent, the skill schema validates it **without an LLM**. If raw
> text arrives (a direct call) — full LLM classification.

A multi-level system does not pay for repeated classification, while a direct call stays protected.
`intent.params` is validated by the skill's JSON Schema from `skillsIo`. A call to an additional skill is
addressed by `intent.skill`.

## 5. Response format

- The client declares accepted formats in the **native** `params.configuration.acceptedOutputModes`
  (not in the envelope); the orchestrator forwards it downstream in the outgoing call's `configuration`.
- The agent declares what it can do in the card's `defaultOutputModes`/`outputModes`.
- The default is text; A2UI only on explicit request. Enforcement is in the host
  ([06 §3](06-agui-and-ui-protocol.md#3-response-format-output-modes)).

## 6. Tasks, statuses, progress

| Situation | Behaviour |
|---|---|
| human input needed | `input-required` status + an A2UI form; resume is the next message with the same `taskId` |
| the turn is silent for > 20 s | the host publishes a `status-update` `working` with no `message` and no metadata (keepalive); the client resets its idle timer and renders nothing |
| `tasks/cancel` | the host aborts the turn (`AgentRequest.signal`), the task closes as `canceled`; no result is published after cancellation |
| error | `failed` with a machine `code` and a user-facing message |

- Turn progress (cognition node, tool called, reasoning) goes into status metadata under the keys
  `agent/node`, `agent/tool`, `agent/reasoning` (the prefix is a host parameter). The task store does
  **not** persist these keys.
- A cancellation on another agent replica does not stop the turn: the SDK writes `canceled` to the store,
  the turn runs to completion. Long jobs (longer than the turn budget) are moved by the agent to a queue,
  and it answers immediately with a job identifier.
- `AgentRequest.signal` **MUST** be passed into LLM and sub-agent calls.

## 7. Agent checklist

- [ ] card: bearer JWT, `x-agent.billing`, per-skill entries with the same `feature`, `skillsIo`
- [ ] no binding to a product; `defaultOutputModes` declared
- [ ] verify JWT; `billing_org_id` only from the claim; preflight in the skill branch
- [ ] intent is dual-mode; `intent.params` validated by the skill schema
- [ ] the envelope is forwarded to sub-calls; server fields are not accepted from the browser
- [ ] `showcase/v1` (if the agent is in the catalog), `routing/v1` with intents from the fork's list
- [ ] `signal` into LLM and sub-agents; paid skill usage once per `taskId`
- [ ] no secrets or tokens in the body, statuses or logs
