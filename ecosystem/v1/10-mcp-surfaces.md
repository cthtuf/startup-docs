# v1 / 10 — MCP surfaces

How an external AI assistant calls a product as a tool. Assistant catalogs all require the same
artifact — a public remote MCP server over HTTPS with OAuth — so no per-assistant integration is written.

## 1. Two surfaces

> **DECISION D14:** over MCP a product exposes two different things with different contracts. They must
> not be mistaken for duplicates.

| | **A. The agent's direct MCP** | **B. The orchestrator's aggregator** |
|---|---|---|
| Where | `<agent-host>/mcp`, the host's `mcp` option | `<product-host>/mcp` in chat-backend |
| Tools | structured, with the skill schema | one generic `{query}` tool per registry agent (+ user integrations) |
| Call | one-shot: full input → result, incomplete → structured error | free text; the agent parses it and asks follow-up questions |
| Our LLM planner | not involved | not involved: the external assistant has its own model |
| For whom | a partner with its own orchestration | a consumer catalog: one entry point per product |

- The aggregator does not build a tool per skill: schemas eat the external assistant's context, and
  input complexity is better kept in the agent. A precise call is surface A.
- Low-level corpus tools are a third, internal surface (M2M by allowlist) and are not exposed outside.

## 2. What to expose

- **The orchestrator (B) is submitted to consumer catalogs**: the assistant asks a question in natural
  language and gets an answer with links to the primary source. A set of low-level tools in a catalog is
  excessive, and the assistant starts choosing wrongly.
- The public A2A card (`/.well-known/agent-card.json`) is an integration for a partner with its own
  multi-agent system, **not** a distribution channel.
- Artifact requirements: Streamable HTTP over HTTPS; a stable `/mcp` path on the product domain; OAuth
  with RFC 9728 discovery; a `title`, a description and annotations on every tool; a permanent host
  (temporary tunnels are forbidden).

## 3. `confirm_mode`

`envelope.confirm_mode ∈ {ask, auto}` is a human gate before an action with effects (a charge, a write,
an external call).

- **Default `ask`** (fail-safe): an action with effects is not performed without confirmation.
- **The boundary stamps, the chain forwards.** The entry surface sets the mode; further down it travels in
  the envelope unchanged.
- **The aggregator (B) is a machine call, always `auto`.**
- `auto` is a permission, not an obligation: an agent with side effects may still ask under `auto`.
- This is **not** A2A `configuration.blocking` (that one is about transport). The input form (structured
  `data` or text) and `confirm_mode` are independent axes.

Status mapping in MCP: on B `input-required` and `failed` → `isError: true`, the agent's text goes into
`content`; on A `isError` only on `failed`.

> **OPEN: paid calls via MCP.** There is no human confirmation over MCP (`auto`) and no elicitation (the
> server is stateless). An explicit "get the paid result" action is a decision for each product.

## 4. Authorization

**The discovery chain (RFC 9728)** — every step is mandatory:

```
1. client → GET /mcp without a token
2. server → 401 + WWW-Authenticate: Bearer resource_metadata="https://<host>/.well-known/oauth-protected-resource"
3. client → GET that URL (root and path-suffixed variants)
4. server → 200 { resource, authorization_servers: [...], bearer_methods_supported: ["header"] }
5. client → GET <authorization_servers[0]>/.well-known/openid-configuration
6. client → authorization_code + PKCE S256 → token → repeat step 1
```

| Break | Symptom |
|---|---|
| `401` without `WWW-Authenticate` | the client considers the server closed |
| `resource_metadata` on another host | metadata does not match `resource`, refusal |
| AS without `openid-configuration` | the flow cannot be built |
| no PKCE `S256` | some clients will not connect |

- The host produces the challenge and the metadata (`mcpChallengeGuard`). Which AS to publish is decided
  by the `AuthorizationServerResolver` port (default: JWT issuer = AS; something else if the provider
  separates issuer and AS).
- Bearer — `CompositeVerifier`: a user JWT via JWKS or an API key via introspection
  ([02 §7](02-authentication.md#7-api-keys-apikeyintrospector)). Billing is the same as for calls from
  the UI.
- AS requirements: `authorization_code` + `refresh_token`, PKCE `S256`, public OIDC metadata, a stable
  `issuer`.
- CORS: the host **MUST** let the `OPTIONS` preflight through without a challenge, otherwise browser
  inspectors cannot connect.

**Client registration** — the mode is chosen by the **AS capabilities**, verified by a request:

1. The AS declares `client_id_metadata_document_supported: true` **and** `none` in
   `token_endpoint_auth_methods_supported` → CIMD (preferred by catalogs).
2. Otherwise there is an **open** `registration_endpoint` → DCR. A token-protected DCR is
   indistinguishable from a missing one for a catalog client.
3. Otherwise — a pre-registered client agreed with the platform (negotiations and lead time, plan ahead).

> **The three-party rule for scopes.** A scope is declared in `scopes_supported` only if it is both
> **issued** by the AS and **checked** by the guard. Any party without the other two is a defect.
> Introduce access separation in this order: scope in the AS → check in the guard → declaration in the
> metadata. Until then, `scopes_supported` is not returned at all (an "empty scope list" regression test).

## 5. MCP calls in history

Every executed aggregator `tools/call` is written to chat-backend history as a thread with
`metadata.channel = 'mcp'` (question, answer, tool, outcome).

- **Accounting does not change the result.** A write failure is only a log entry: an error instead of
  the answer would make the assistant repeat the call, and a paid tool would charge twice.
- **One call — one thread**: the transport has no sessions.
- **The owner is only the verified `sub`**; without it nothing is written.
- **This is not a chat:** user chat lists and counters do not include such threads; support cases and
  activity metrics do. `tools/list` and discovery write nothing.

## 6. MCP Apps only for external clients

> **DECISION:** MCP Apps (`ui://` UI resources) are needed **only by external** MCP hosts. The product's
> own interfaces do not host MCP Apps: in the chat feed, A2UI draws forms and reports.

- No separate interface is written for MCP Apps. The A2UI catalog publishes **one universal view** ("an
  A2UI surface inside an MCP App", single-file HTML). An agent on surface A declares it on its tool and
  returns the same A2UI stream as in the chat. Catalog components are the only source of forms.

| Result field | For whom | What we put there |
|---|---|---|
| `content` | the model and hosts without UI | a short text: what was opened, the outcome |
| `structuredContent` | the model (hosts without UI pass it instead of `content`) | only compact data for the model |
| `_meta["a2ui"]` | the view only | the A2UI stream and document state |

- The view sends form actions through an **app-only tool** (`_meta.ui.visibility: ["app"]`); the model
  does not see it and cannot call it. The server is stateless: document state travels to the view and
  back; the outcome for the model goes through `ui/update-model-context`.
- **Hosts cache the `ui://` resource:** the view address **MUST** include a content hash, otherwise after
  a rollout the host shows the old HTML.
- The aggregator (B) returns no UI resources: it is the generic `{query}`.

## 7. Published tool contract

A published tool is a **public API**: its name, schema and behaviour are visible to third-party
integrations.

| Field | Requirement |
|---|---|
| `name` | a machine name, stable forever after publication |
| `title` | a **required field of the manifest type** (the code does not compile without it); returned both at the top level and in `annotations.title`; describes the user's task; not equal to `name`, no duplicates — enforced by a test |
| `description` | when the tool is appropriate and the result format; the model reads it |
| `annotations` | `readOnlyHint` or `destructiveHint` on **every** tool; `idempotentHint`, `openWorldHint` where applicable |

- The set and the names are reviewed **before** publication; internal names from code are checked for
  meaning to an external consumer. Renaming after publication breaks other people's integrations.
- "Read-only" is decided one by one: a paid calculation charges money, and a search may write to a query
  log.

## 8. Isolated contour

If a product's customer cannot send data outside, the MCP server is deployed **inside** their contour for
the customer's local assistant: not a single outbound call (telemetry, licenses); discovery points to the
customer's AS; the product's access separation **MUST** reach the MCP response, otherwise the connector
is a hole bypassing access control.

## 9. Readiness check

```
GET /.well-known/agent-card.json                         → 200
GET /mcp                                                 → 401 + WWW-Authenticate: Bearer resource_metadata="…"
GET /.well-known/oauth-protected-resource                → 200, resource = the real host
GET <authorization_servers[0]>/.well-known/openid-configuration → 200
```

Then — MCP Inspector over all published tools under the reviewer's test account.

- [ ] surfaces A and B are not mixed; B is submitted to the catalog
- [ ] `confirm_mode` is stamped by the boundary; B — `auto`
- [ ] the RFC 9728 chain passes; PKCE `S256`; the registration mode is chosen from the AS's actual metadata
- [ ] `scopes_supported` is empty or follows the three-party rule
- [ ] every tool has a `title` and `readOnlyHint`/`destructiveHint`
- [ ] calls are written to history, a write failure does not change the result
- [ ] the MCP Apps view is addressed by a content hash
