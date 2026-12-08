# v1 / 07 — Products, contours, channels, forks

## 1. Product as configuration

> **DECISION:** a product is a **configuration on the shared platform**, not a separate codebase.
> Product = the contour's OIDC application + forks of `ui` and `chat-backend` (+ forks of the parents it
> needs) + agent registry + identity + plans tagged with the product.

| What | Where it is set |
|---|---|
| the product's OIDC contract | contour configuration (list of products) |
| name, logo, addresses, legal details, documents | the fork's `config/identity.json` (§6) |
| orchestrator persona | a file or configuration variable of the chat-backend fork (partial JSON over a neutral default) |
| which agents are available | the chat-backend fork's `config/remote-a2a.json` ([05 §2](05-agent-registry-and-routing.md#2-agent-registry-agentregistry)) |
| plans, features, default plan | the engine catalog with the product tag + billing-service product settings ([03 §4](03-billing-and-entitlements.md#4-binding-org-product)) |
| interface strings that differ | the fork's `config/messages/{locale}.json` ([11 §5](11-i18n-and-user-settings.md#5-dictionaries)) |
| domain agents | separate repositories or forks of agent parents |

The products of a contour are **equal**: there is no "main" product in code or data. Example: "Product A"
and "Product B" share the IdP, billing, LLM gateway and agent pool; each has its own UI, orchestrator,
registry and plans; the calculation agent serves both and does not know which one called it.

## 2. Contour

A **contour** is an isolated platform instance: cluster, IdP, billing-service, `BillingEngine`, LLM
gateway, observability and the set of products from configuration.

- The contour boundary is **runtime and money**, not development. Contours do not call each other at
  runtime; code (parents and forks) and packages stay shared. The same service image serves all
  contours, and changes roll out to them as one version.
- Products of **different legal entities** **MUST** live in different contours: different legal entities
  do not share a billing entity, and a shared IdP would mean one legal entity processing the personal
  data of another's customers.
- Products of one legal entity **SHOULD** live in one contour: shared SSO and organization wallet.
- A contour restricted from external calls (a customer's isolated environment) is the same method
  without outbound calls: the customer's own IdP, local models behind the same `LlmGateway` port, no
  external telemetry ([10 §8](10-mcp-surfaces.md#8-isolated-contour)).

## 3. Three request axes

> **DECISION D9:** a request's identity is three independent dimensions.

| Axis | Values | Source | Affects |
|---|---|---|---|
| `tenant` | `user:<sub>` / organization / widget owner | verified token | who pays |
| `product` | a product slug of the contour | verified `iss`/`aud` | registry, plans, binding, identity |
| `channel` | `web` \| `widget` \| `desktop` \| `mcp` | token type or entry surface | auth model, limits, context, accounting in history |

## 4. Channels

### `web`
Thin UI, user JWT, the user's organization pays ([02 §5](02-authentication.md#5-session-in-the-thin-ui-web-channel)).

### `widget` — an embeddable widget, the owner pays
The owner (a regular customer organization) embeds an iframe; end users are anonymous.

```mermaid
sequenceDiagram
  participant Br as Browser (iframe)
  participant WB as widget-backend (proxy)
  participant O as orchestrator / agent
  Note over WB: the widget's service key is stored only here
  Br->>WB: AG-UI, own session (opaque, bound to origin)
  WB->>WB: origin allowlist, rate limit, session limit, owner budget
  WB->>O: AG-UI, Bearer <service key>, envelope.session_id, envelope.instructions
  O->>O: verify → tenant = owner → owner's billing
  O-->>WB: SSE
  WB-->>Br: SSE
```

- When a widget is created, widget-backend issues an **IdP service account per widget**; its key lives
  only on widget-backend. An IdP token **MUST NOT** reach the browser.
- The iframe ↔ widget-backend session is widget-backend's own mechanism, valid only against it.
- The anonymous session is `envelope.session_id`; anonymous users' personal data is not persisted.
- The owner's context (instructions, catalog) is injected **by the server** by `widget_id` once per
  thread, not from the iframe's JS. Memory is only the `(widget_id, session_id)` namespace + the
  widget's read-only context ([08 §3](08-state-and-queues.md#3-context-by-reference)).
- Abuse protection: per-session limit, rate limit by session and origin, owner budget; when the budget
  is reached the widget degrades instead of draining the wallet. The admission gate is the billing
  snapshot, not the wallet.
- Usually "widget = agent": a widget is bound to one agent.

### `desktop` — a desktop client
Device flow or loopback PKCE; environment tools are AG-UI client tools
([06 §7](06-agui-and-ui-protocol.md#7-client-tools-desktop-channel)). The user's organization pays.

### `mcp` — an external assistant
The channel is determined by the **entry surface** (`/mcp`); there is no separate token. Calls are
written to history as separate threads ([10 §5](10-mcp-surfaces.md#5-mcp-calls-in-history)).

## 5. Clean parent and forks

> **DECISION:** a **clean parent** (upstream) carries only domain-neutral code shared by all products
> and is not deployed as a product itself. A **product fork** carries only what is unique to the
> product. Domain-neutral always goes up, domain-specific always goes down behind a seam.

What is unique to a fork comes in three kinds:

1. **Environment values** — OIDC contract, databases, buckets, hosts, namespace. Zero code diff.
2. **Fork files that do not exist in the parent** — `config/identity.json`, `config/remote-a2a.json`,
   `config/messages/*`. The parent holds only `*.example.json` samples, so syncing never conflicts on
   them. Committing such a file to the parent is a review error.
3. **Adaptation commits** — only behind extension seams the parent laid down in advance.

**A fork extends its parent; it does not diverge from it.** A fork may override or add a module, but
then:
- it develops and tests the overridden part itself: the parent is not responsible for it;
- the extension **MUST** be described in the fork's `README.md` (which modules, why, how to resolve
  conflicts on sync) — this is input for the sync tool, which otherwise stops on every sync;
- a domain module lives behind a module boundary and uses the parent's shared mechanisms (storage, task
  store, queues), not its own copies. A large new domain **SHOULD** live as a separate agent with its own
  database, not in the orchestrator fork.

Deployment always happens **from the fork**, even with zero diff: the fork's CI/CD sets the namespace,
image and secrets.

## 6. Product identity

The parent does not know whose it is. Name, addresses, rights holder, documents and analytics come from
a **fork configuration file**.

1. **No configuration — neutral.** A parent without the file shows a neutral name with no legal details,
   documents or analytics. Someone else's brand is worse than neutral.
2. **Broken configuration — we don't start.** The file is validated against a schema at startup; an
   extra field is also an error; the error lists field names without values. The failure shows up at
   rollout, not as a half-empty page.
3. **Read at runtime.** For SSR services identity is read per request, not at build time; only the
   public subset is passed to the client.
4. **Session recording** (session replay) is not enabled by any product; the schema has no field for it.
5. **Internal interfaces are not indexed**: `robots.txt` `Disallow: /`, `noindex`, `X-Robots-Tag`.

| Field | Required | Purpose |
|---|---|---|
| `productName` | yes | `<title>`, OG, header, logo `alt` |
| `wordmark`, `description`, `shortDescription`, `keywords` | no / yes / no / no | header, metadata |
| `siteUrl`, `publicUrl` | yes | the product website, the address of this surface |
| `logoUrl`, `logoDarkUrl`, `ogImageUrl` | no | `https://` or a root path `/…`; `logoDarkUrl` only together with `logoUrl` |
| `docs` | no | up to 12 `{title, href}` links |
| `privacyPolicyUrl`, `termsUrl`, `supportEmail` | no | legal and support |
| `company` | no (the whole block) | rights holder: name, registration numbers, address, contacts |
| `analytics` | no | the product's analytics counter identifier |

URLs — only `http(s)` without login and password; for logos — no `http:`, `//host`, `javascript:`,
`data:`. Static websites keep the same field names in the build data file. The billing product
(`APP_ID`) is a separate variable, not part of the brand.

## 7. Syncing forks

Sync is `git merge upstream/<branch>` into a fork branch (merge, not rebase), a PR and review.

| Change class | Who wins on conflict |
|---|---|
| plumbing: CI/CD, `REVIEW.md`, chart, namespace, image, host, TLS | the fork |
| brand and persona: identity, theme, orchestrator persona | the fork |
| an extension described in the fork's README | per the README entry |
| real parent logic | **stop → a human**; the merge is not "forced through" |
| the parent added an environment key | wire it into the fork's plumbing |

The inventory of "parent → fork" pairs (repository, branch, deployment scope) is the company's component
map, not something hardcoded in tools.

## 8. Checklist

- [ ] product-specific things live in fork files and values; the parent holds only samples
- [ ] no configuration — neutral; broken — does not start
- [ ] the fork's extensions are described in its README
- [ ] products of different legal entities are in different contours
- [ ] widget: key only on the server, owner budget, per-session memory
- [ ] the `mcp` channel is determined by the surface, not the token
