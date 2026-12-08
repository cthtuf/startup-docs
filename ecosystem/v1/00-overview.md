# v1 / 00 — Method overview

The method describes how to build AI products on a shared platform: a **thin UI**, a product
**orchestrator** and **independent A2A agents** on top of shared identity, billing, LLM gateway and
observability services. A product is a configuration on the platform, not a separate codebase: new
products start as forks of shared parents and differ in values, not in logic.

This document sets the vocabulary, principles, ports and cross-cutting decisions. Details are in topic
documents 01–11.

## 1. Principles

1. **Thin client.** The UI is only the interface and a BFF: session, proxying, rendering. Business logic,
   access decisions, billing and cognition live on the server (orchestrator, agents, platform).
2. **Agents are independent and shared.** An agent is a separate A2A service with its own state. It does
   not know which orchestrator or which product called it; one agent serves any product of the contour.
3. **An orchestrator without a domain.** The orchestrator plans and routes but holds no domain logic for
   search or calculation: that lives in agents.
4. **Identity only from a verified token.** User, organization, role, product and payer are derived from
   a verified JWT (or a verified API key). The request body, A2A metadata and LLM output are not identity.
5. **Products are equal.** Platform code has no "main" or "legacy" product. A product is required
   wherever something depends on it, and is set by the contour's configuration.
6. **Port, not provider.** Every external system connects through a port with a contract; a provider is a
   reference adapter implementation. Swapping a provider does not change contracts between services.
7. **One state system.** Durable application state and queues live only in PostgreSQL.
8. **References, not data.** Context and files travel along the chain as scoped references; bodies are
   resolved on demand, in windows.
9. **The parent is neutral, the fork is unique.** A domain-neutral improvement always goes to the parent;
   a domain one goes to the fork, behind a seam laid down in advance.
10. **Closed by default.** Missing configuration, policy or contract means "not allowed" or "neutral",
    never "allowed" and never "someone else's brand".

## 2. Components

Neutral names; a fork names them its own way in the company's component map.

| Component | Role | Count |
|---|---|---|
| **ui** | thin chat UI + BFF (OIDC session, AG-UI proxy, REST to the platform) | per product |
| **chat-backend** | orchestrator (A2A host for the UI, A2A client to agents), chat history, projects, file shelves, MCP aggregator | per product |
| **agent** | domain A2A service: search, calculation, generation, checking | shared pool |
| **agent-sdk / agent-host** | agent SDK (auth, billing, A2A forwarding, envelope) and HTTP host (A2A, AG-UI, MCP, task store) | packages |
| **agent-template** | template repository for a new agent | one |
| **a2ui-catalog** | A2UI component catalog: schemas, renderers, models | one |
| **billing-service** | organizations and membership, product subscriptions, runtime state, usage, LLM gateway keys, API keys | per contour |
| **IdP** | OIDC provider: sign-in, tokens, product applications | per contour |
| **LLM gateway** | OpenAI-compatible gateway to models with virtual keys and limits | per contour |
| **widget-backend / widget-ui** | embeddable widget channel: trusted proxy and iframe client | per contour |
| **document corpus** | the product's long-term corpus (search, pages, ACL), if the product needs one | per product |
| **docs / dev** | this repository and the development toolset (component map, skills) | per company |

## 3. Ports and reference implementations

| Port | Contract | Reference implementation | Document |
|---|---|---|---|
| `IdentityProvider` | OIDC: authorization code + PKCE S256, refresh, JWKS, discovery, user attributes, service accounts | Authentik | [02](02-authentication.md) |
| `JwtVerifier` | signature check, `iss` from a trusted list, `aud`/`azp`, `exp`, required claims | agent-sdk | [02](02-authentication.md) |
| `ApiKeyIntrospector` | opaque key → `{active, claims}` with a cache of positive answers | billing-service | [02](02-authentication.md) |
| `BillingEngine` | plan catalog, subscriptions, usage events, invoices, wallets | Lago | [03](03-billing-and-entitlements.md) |
| `BillingRuntimeState` | access state of `(org, product)`: status, balance, features and privileges, LLM key | billing-service `/state` | [03](03-billing-and-entitlements.md) |
| `PaymentGateway` | card binding, charging an invoice, payment webhooks | chosen by the company | [03](03-billing-and-entitlements.md) |
| `LlmGateway` | OpenAI-compatible API, a virtual key per `(org, product)`, 429 retry on the gateway, usage to billing | LiteLLM | [01](01-architecture.md) |
| `TraceSink` | turn tracing in `trace.v1` format, no content by default | Langfuse | [01](01-architecture.md) |
| `TaskStore` | durable A2A tasks with owner `<org_id>:<sub>` | Postgres (`DatabaseTaskStore` from a2a-sdk) | [08](08-state-and-queues.md) |
| `Checkpointer` | graph state of a turn by `thread_id` | `PostgresSaver` (LangGraph) | [08](08-state-and-queues.md) |
| `JobQueue` | queues, retries, delayed start, DLQ | pg-boss (TS), procrastinate (Python) on Postgres | [08](08-state-and-queues.md) |
| `ObjectStorage` | file originals and binary artifacts | S3-compatible storage | [09](09-files-and-artifacts.md) |
| `ContextResolver` | shelf facade: `ls`/`meta`/`content`/`search`, namespace from the JWT | product backend | [09](09-files-and-artifacts.md) |
| `DocumentCorpus` | product corpus: search, pages, originals, ACL by `org_id` | product corpus service | [09](09-files-and-artifacts.md) |
| `AgentRegistry` | the orchestrator's agent list | a file in git in the chat-backend fork | [05](05-agent-registry-and-routing.md) |
| `AuthorizationServerResolver` | which AS to publish in MCP resource metadata (RFC 9728) | JWT issuer = AS | [10](10-mcp-surfaces.md) |

General rule for ports: the parent (upstream SDK or service) holds the interface, the neutral logic
around it (cache, error mapping, format), a no-op or reference adapter and a **conformance test suite**;
an adapter that knows the provider may live in a fork.

## 4. Identifiers

| ID | What | Source |
|---|---|---|
| `sub` | user (actor, audit) | JWT claim |
| `org_id` | organization — the access boundary and the payer | JWT claim |
| `org_role` | role in the organization: `OWNER` \| `EDITOR` \| `USER` | JWT claim |
| `billing_org_id` | the organization's billing customer | JWT claim |
| `platform_role` | platform operator: `operator` \| `operator_service` | JWT claim |
| `product` | product = the contour's OIDC application (`client_id`) | verified `iss`/`aud` or a service-token → product map |
| `channel` | delivery channel: `web` \| `widget` \| `desktop` \| `mcp` | token type or entry surface |
| `tenant` | who pays for the request: `user:<sub>` / `org:<org_id>` / widget owner | derived from the token |
| `thread_id` = A2A `contextId` | conversation; the end-to-end correlation key | chat-backend |
| `taskId` | A2A task (agent turn, HITL) | agent |
| `(org_id, product)` | the organization's subscription to a product (binding) | billing-service |

## 5. Key decisions

> **DECISION D1 — Agent SDK.** Auth (JWKS), billing (preflight, usage), A2A forwarding and the envelope
> live in one SDK for TS and Python; the agent host (A2A, AG-UI, MCP, task store) is a shared package.
> Agents write only cognition. → [05](05-agent-registry-and-routing.md)

> **DECISION D2 — Forward a single user JWT.** The same user JWT travels the whole chain UI →
> orchestrator → agent → sub-agent; every node verifies it on its own. → [02](02-authentication.md)

> **DECISION D3 — Billing identity from claims.** `org_id` and `billing_org_id` come only from the
> verified token. → [03](03-billing-and-entitlements.md)

> **DECISION D4 — The agent registry is a file in git.** The orchestrator's agent list is a versioned
> file in the chat-backend fork, changed through PRs; skills and schemas come from the agent card.
> → [05](05-agent-registry-and-routing.md)

> **DECISION D5 — The organization pays, products are equal.** The payer is the organization; everything
> product-specific addresses the `(org, product)` pair; the product is required.
> → [03](03-billing-and-entitlements.md)

> **DECISION D6 — The agent runtime is OSS.** Cognition on `deepagents` + the LangGraph library, serving
> on our own thin host. No proprietary server or graph orchestration platform is used.
> → [05](05-agent-registry-and-routing.md)

> **DECISION D7 — Dual-mode intent.** A structured intent in the envelope is validated without an LLM;
> raw text is classified. The envelope is forwarded along the chain. → [04](04-a2a-conventions.md)

> **DECISION D8 — AG-UI for all channels.** Interactive cards are two-way HITL through
> `interrupt`/resume; end-to-end streaming; client tools go through AG-UI. → [06](06-agui-and-ui-protocol.md)

> **DECISION D9 — Three request axes.** `tenant` × `product` × `channel` are independent.
> → [07](07-tenancy-products-contours.md)

> **DECISION D10 — Context by reference.** Conversation state is the checkpointer and chat-backend
> history; context travels as `context_refs` and is resolved at the agent. → [08](08-state-and-queues.md)

> **DECISION D11 — Typed skill I/O.** Every skill carries input and output JSON Schemas in the agent
> card. → [05](05-agent-registry-and-routing.md)

> **DECISION D12 — PostgreSQL only.** Application state and queues live in Postgres; applications do not
> use separate brokers or key-value stores. → [08](08-state-and-queues.md)

> **DECISION D13 — The client chooses the format.** The client declares `acceptedOutputModes`; the
> default is text; A2UI only on explicit request. → [06](06-agui-and-ui-protocol.md)

> **DECISION D14 — Two MCP surfaces.** The agent's direct MCP (structured tools) and the orchestrator's
> aggregator (one tool per agent) are different contracts. → [10](10-mcp-surfaces.md)

## 6. Glossary

| Term | Meaning |
|---|---|
| A2A | agent↔agent protocol: card, JSON-RPC `message/send`/`message/stream`, tasks and statuses |
| AG-UI | chat event stream protocol UI ↔ orchestrator/agent |
| A2UI | a declarative description of UI components in the payload; the client renders it from a catalog |
| MCP / MCP Apps | tool protocol for external assistants / its extension with `ui://` UI resources |
| BFF | the server side of the thin UI: session, tokens, proxy |
| contour | an isolated platform instance (IdP, billing, LLM gateway, cluster) with its own set of products |
| clean parent | a domain-neutral upstream repository that is not deployed as a product itself |
| fork | a product repository that differs from its parent in values, configuration files and seams |
| binding | an organization's subscription to a product `(org, product)` with everything that depends on the product |
| feature / privilege | what is sold (an agent) / what is allowed inside what was bought (a skill, a limit) |
| envelope | `message.metadata.envelope` — the shared request context block, forwarded along the chain |
| skill | a unit of agent capability in the card; each has an input and output schema |
| shelf | context storage behind the facade: ephemeral (conversation attachments), project, output (artifacts) |
| HITL | human-in-the-loop: a turn pauses until a human answers |
| boundary | the surface through which a call entered the system; it stamps the envelope fields |

## 7. Outside the method

- Specific providers of the payment gateway, cloud, DNS and cluster — the company's choice.
- Document corpus, OCR, indexing and converters — implementations of the `DocumentCorpus` and ingest ports.
- Plans, prices, feature catalogs of specific products — fork configuration.
- Domain agents of specific products — forks and their plans.
