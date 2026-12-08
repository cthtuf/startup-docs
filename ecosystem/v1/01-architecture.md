# v1 / 01 — Architecture

## 1. Component map

```mermaid
flowchart TB
    UA((User of<br/>product A))
    UB((User of<br/>product B))
    EXT((External assistant<br/>MCP client))

    subgraph contour[Contour]
      IDP["IdP (OIDC)<br/>application A · application B<br/>shared JWKS"]
      subgraph prodA[Product A]
        uiA["ui A (BFF)"]
        cbA["chat-backend A<br/>orchestrator + history"]
      end
      subgraph prodB[Product B]
        uiB["ui B (BFF)"]
        cbB["chat-backend B"]
      end
      subgraph agents[Shared agent pool]
        ag1["search agent"]
        ag2["calculation agent"]
        agN["…"]
      end
      subgraph platform[Platform]
        bill["billing-service<br/>organizations · (org, product) · /state"]
        llm["LLM gateway"]
        eng["BillingEngine"]
        trace["TraceSink"]
      end
    end

    UA -->|sign in to app A| IDP
    UB -->|sign in to app B| IDP
    UA --> uiA -->|"AG-UI, Bearer JWT(app A)"| cbA
    UB --> uiB -->|"AG-UI, Bearer JWT(app B)"| cbB
    EXT -->|"MCP, Bearer"| cbA
    cbA & cbB -->|"A2A, forward of the same JWT"| ag1 & ag2 & agN
    ag1 & ag2 & agN -.->|"verify JWT (JWKS)"| IDP
    ag1 & ag2 & agN -->|"preflight / usage (org, product)"| bill
    ag1 & ag2 -->|"LLM, key (org, product)"| llm
    llm -->|usage| bill
    bill --> eng
    cbA & ag1 & ag2 -.->|trace.v1| trace
```

Every node on the path of a user request **MUST** verify the JWT itself. The orchestrator and agents
are stateless with respect to the user session: they receive a valid Bearer or answer `401`.

## 2. Request flow

```mermaid
sequenceDiagram
  participant U as Browser
  participant B as ui (BFF)
  participant O as chat-backend (orchestrator)
  participant A as agent
  participant S as billing-service
  participant L as LLM gateway
  U->>B: message (session cookie)
  B->>B: fresh access token (refresh if needed)
  B->>O: AG-UI run, Bearer JWT, forwardedProps.envelope
  O->>O: verify JWT, envelope, planning
  O->>A: A2A message/stream, same JWT, metadata.envelope
  A->>A: verify JWT
  A->>S: GET /state (org, product) — preflight
  S-->>A: BillingRuntimeState (features, balance, LLM key)
  A->>L: LLM call with the (org, product) key
  L-->>S: usage (asynchronous)
  A-->>O: deltas, statuses, A2UI (if requested)
  O-->>B: AG-UI events
  B-->>U: stream
```

## 3. Layers and their responsibilities

| Layer | MUST | MUST NOT |
|---|---|---|
| **ui (BFF)** | keep the OIDC session on the server; pass downstream only a valid access token; proxy AG-UI; render A2UI from the catalog | keep tokens in the DOM/JS; make access decisions; contain business logic, billing or prompts |
| **chat-backend** | verify the JWT; stamp the envelope at the boundary; build tools from the registry and cards; filter by plan; store threads, projects, shelves | contain domain search or calculation logic; read agents' graph state |
| **agent** | verify the JWT; run the billing preflight; execute cognition; publish usage for paid skills; declare skills, schemas and requirements in the card | trust identity from the payload; know which product or orchestrator called it |
| **platform** | issue verifiable identity, access state and LLM keys; account for consumption | be called from the browser bypassing the BFF |

## 4. Surfaces other than chat

The thin UI carries **only the chat**. Other user surfaces (document back office, product account area,
operator console) are separate applications at their own address that:

- **MUST** use the same IdP SSO session; a JWT is never passed through a URL;
- **MUST** check access on the server against the verified JWT (`org_id`, `org_role`, `platform_role`);
- **MUST** get the product chrome (name, logo, header items, addresses) from the fork's identity
  ([07 §6](07-tenancy-products-contours.md#6-product-identity)); there must be no default brand;
- **MAY** be opened from the chat by redirect; sources in chat answers open in a UI side panel, which the
  BFF fills by calling the owning service with the user's Bearer.

## 5. LLM gateway (`LlmGateway`)

- All application LLM calls **MUST** go through the gateway with the virtual key of the `(org, product)`
  binding, which the agent gets from billing runtime state. The key comes from state, not from env.
- **Only the gateway retries 429**: it sees the provider's `Retry-After`. A client **MUST NOT** retry
  a 429 — a 429 that reached it means the gateway has already waited and given up.
- The client timeout **MUST** exceed the gateway's worst case including its retries (see
  [06 §6](06-agui-and-ui-protocol.md#6-timeouts-heartbeat-and-cancellation)).
- Internal (non-customer) spend — embeddings, background calls, the reviewer — uses the keys of the
  **system organization** ([03 §9](03-billing-and-entitlements.md#9-system-organization)).
- If a model provider returns the answer in a non-standard field (for example, `reasoning_content` with
  an empty `content`), the gateway adapter normalizes it, not each agent.

## 6. Observability (`TraceSink`)

- **Correlation** — W3C `traceparent`, which the SDK propagates along the chain UI → orchestrator →
  agent → LLM. No custom tracing headers are introduced.
- **Turn format** — `trace.v1`: `service`, `environment`, `app_id`, `product`, `turn_id`, `session_id`
  (= `thread_id`), `agent_id`, `skill`, `outcome`. The format belongs to the method; the tracing provider
  is a `TraceSink` adapter.
- **Content** (prompts, answers, user text) **MUST NOT** go into the trace by default; it is enabled by
  an explicit environment flag with masking. Personal settings and secrets — only hash and length.
- Agent host **metrics** use a prefix set by a parameter (default `agent_`): requests, duration, tasks,
  billing refusals, auth refusals. Renaming the prefix breaks series history, so a fork may keep its own.
- **Logs** — always in English, with no tokens, keys or file bodies.
- Cost attribution: usage events carry the organization, product and trace id, so cost per request,
  organization and product is visible.

## 7. Deployment

- Every product service is deployed **from its own fork** even with zero code diff: deployment is tied
  to the repository's CI/CD (namespace, image, secrets), and a shared image does not go into someone
  else's namespace ([07 §5](07-tenancy-products-contours.md#5-clean-parent-and-forks)).
- Product configuration edited by someone other than an infrastructure engineer (persona, registry,
  identity) lives as **fork files in git**, not as CI variables or runtime secrets.
- Runtime secrets are mounted last and **MUST NOT** override product configuration.
- Services with long turns roll out with `RollingUpdate`, `maxUnavailable: 0` and
  `terminationGracePeriodSeconds` no shorter than the longest turn; the old pod waits for active turns
  to finish.

## 8. What we reuse before adding

Before a new field, status, table, endpoint or flag, a plan **MUST** check the canon's existing
mechanisms:

| Need | Check first |
|---|---|
| pass request context to an agent | an envelope field `metadata.envelope` ([04 §3](04-a2a-conventions.md#3-envelope-metadataenvelope)) |
| state between agent turns | `taskState` in the task store ([05 §6](05-agent-registry-and-routing.md#6-agent-contract)) |
| gate a capability by plan | a privilege inside the agent's feature ([03 §5](03-billing-and-entitlements.md#5-features-and-privileges)) |
| show an agent in the catalog | `showcase/v1` in the card ([04 §2](04-a2a-conventions.md#2-card-extensions)) |
| store a file or a result | shelves and artifacts behind the facade ([09](09-files-and-artifacts.md)) |
| background work | a queue on Postgres ([08 §4](08-state-and-queues.md#4-queues)) |
| a product difference | a fork configuration file or a parent seam ([07 §5](07-tenancy-products-contours.md#5-clean-parent-and-forks)) |
