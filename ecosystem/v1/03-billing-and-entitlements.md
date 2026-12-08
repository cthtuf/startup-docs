# v1 / 03 — Billing and entitlements

The method's billing is the contour's **billing-service** on top of the `BillingEngine` port (reference:
Lago). The service owns organizations and membership, organizations' product subscriptions, access
runtime state, LLM gateway keys and API keys. Consumers (UI, orchestrators, agents) see only the
`BillingRuntimeState` contract and billing-service operations, never the engine.

## 1. Contour and roles

- A contour has **one** billing-service, one `BillingEngine`, one IdP and one LLM gateway. The set of
  the contour's products is defined by the contour **configuration**; billing code **MUST NOT** contain
  product names. A product missing from the configuration is not served by the contour.
- Contours do not share money or personal data: products of different legal entities live in different
  contours. Code and packages stay shared; each contour has its own runtime
  ([07 §2](07-tenancy-products-contours.md#2-contour)).
- Billing-service trusts the OIDC contracts of all products of its contour and no others
  ([02 §1](02-authentication.md#1-one-application-per-product)).

| Port | What it does | Who calls it |
|---|---|---|
| `BillingEngine` | plan catalog (with a product tag), subscriptions, usage events, invoices, wallets | billing-service only |
| `BillingRuntimeState` | access state of `(org, product)` for consumers | UI (via BFF), chat-backend, agents via the SDK |
| `PaymentGateway` | card, charging an invoice, payment webhooks | billing-service only |
| `LlmGateway` (key provisioning) | a virtual key per binding, budget, usage callback | billing-service only |

## 2. The organization is the payer

> **DECISION:** the organization pays. `org_id`, `billing_org_id`, the engine customer, card, wallet,
> invoices, non-payment blocking, members and API keys belong to the organization. An organization has
> no product.

- "Which product the organization came through" is metadata for the default plan and analytics; it
  **MUST NOT** take part in data selection.
- An **organization operation** (card, invoices, wallet, members, API keys, payment webhooks) takes no
  product. If it changes money or access, it marks the states of **all** the organization's products
  as stale.
- Membership and invitations are stored in billing-service and projected into the IdP
  ([02 §2](02-authentication.md#2-claims)).

## 3. Provisioning

- **The first product** — at sign-up: the "user created" event → organization, engine customer, the
  product's pair of subscriptions, an LLM gateway key, the product's default plan and the binding row.
  The sign-up product comes from the contour configuration (an "IdP path → product" map).
- **The second and later ones** — **lazily**, on the product's first `GET /state` without a binding.
  The product comes from the verified token; under an advisory lock the binding is created idempotently
  (`ensure_product_binding`), the engine customer and wallet are reused, the state is re-read. The very
  first answer carries the new product's key.
- The cost of the lazy path: the product trial starts at the first visit to the product; when the engine
  or the gateway fails, `/state` returns a **fail-closed** state and writes a
  `lazy_product_provisioning_failed` event, which **SHOULD** have an alert.
- The method rejects an IdP webhook for every new product application (the eager option): it requires an
  IdP rule per product to save one network round trip.

## 4. Binding `(org, product)`

> **DECISION:** everything that depends on the product is read from the binding row, not derived from
> the product name or the sign-up order.

The binding (PK `(org_id, product)`) holds:
- the engine's pair of subscriptions — `licensed` (plan features) and `metered` (quota and consumption) —
  and their external ids;
- the LLM gateway key and its `user_id` (`llm_user_id`);
- trial and plan;
- overage: a flag and a ceiling (only the condition "overage is enabled when a card is bound" stays at
  the organization level);
- provisioning state.

The engine customer, card and wallet are shared per organization. There is **one** LLM token metric;
products' tokens are separated by which metered subscription the event landed on.

**The external id scheme** of new subscriptions is the same for all products: metered
`{billing_org_id}:{product}`, licensed `{billing_org_id}:{product}:licensed`. A subscription's external
id in the engine is immutable, so inherited ids without a suffix are not renamed and live only as
binding data.

**Routing usage from the gateway.** The gateway callback puts the key's `user_id` into the usage event.
Usage finds the binding by `llm_user_id`, not by matching `user_id` against a subscription's external
id: keys are not reissued, the "key → binding" link is stored explicitly.

A **product operation** (state, plan change, cancellation, trial conversion, usage, overage) **MUST**
address the `(org, product)` pair:
- no product — `422`;
- no binding — fail-closed "not provisioned" for `/state`, `404` for plan operations;
- an engine plan belongs to **exactly one** product (product tag); a plan without a tag is a catalog
  error, the service neither shows nor sells it;
- the settings of every product of the contour (default plan, trial) **MUST** be in the configuration;
  there are no plans hardcoded.

### How billing knows the product

The product comes only from a verified source; a `product` query parameter is only cross-checked, and a
mismatch gives `403`.

| Caller | Product source |
|---|---|
| user JWT (UI, chat-backend, agents via the SDK) | verified `iss`/`aud` → product |
| application service token (agents, product services) | a "token → product" map in the configuration; every token except the gateway's is bound to a product |
| LLM gateway (usage) | the product of the binding found by `llm_user_id` |
| UI BFF (internal token + user bearer) | `iss` of the user bearer; the UI does not pass `product` itself |
| engine and payment gateway webhooks | organization events — no product; subscription events — the binding's product by external id |

A call with only the internal token and no user bearer is an operator call; the product is passed
explicitly in it.

## 5. Features and privileges

> **DECISION:** a feature is what is sold (a subscription grants a feature); a privilege is what is
> allowed inside what was bought. **An agent has one feature — itself; an agent's skill is a privilege
> inside that feature.**

- Creating a feature per skill **MUST NOT** happen: an organization would buy one agent several times,
  and the agent gate would stop gating anything. A separate feature per skill only if the skill is sold
  as a separate catalog item (a product owner decision).
- **Every** agent shown in a product has its own feature. An agent with no requirement in its card is
  visible to everyone — that is a hole, not a default.
- Feature and privilege codes are declared in the SDK contract as two flat lists (they generate
  `BillingFeatureCode` and `BillingPrivilegeCode`). The "privilege ⊂ feature" nesting is set only by the
  plan catalog and the `{feature, privilege}` pair in the agent card; they **MUST** match, otherwise the
  check will not find the privilege and the agent will silently refuse despite formally granted access.
- A privilege is looked up **inside the matching feature** (`hasRequiredAccess`).

**Product state = the union of features of all its subscriptions.** `/state` collects the features of
all the organization's active licensed subscriptions with the product's tag, including purchasable
modules (add-ons), not just the pair from the binding. When the same feature comes from several
subscriptions, the larger value wins (max / OR / union by privilege type; for an integer one `-1` beats
any ceiling).

**Disabling an agent for one organization** — override the privilege on its subscription in the engine.
Such an override lives on the subscription and disappears on a plan change.

## 6. Integer limits and a missing feature

An integer privilege (`max-*`) is read the same way by all consumers:

| In state | Means |
|---|---|
| no privilege or a non-integer value | unlimited + warn log |
| `-1` (any negative) | unlimited |
| `0` | access granted, adding not allowed |
| positive | the limit |
| `stale: true` | the answer is valid |

What the **absence of the feature itself** means is decided by its contract; there are exactly two
semantics:

| Pattern | No feature in state | Example |
|---|---|---|
| **fail-open** | no limit | `org-limits` (`max-users`, `max-api-keys`) |
| **fail-closed** | no access | the organization document corpus feature (section and search closed) |

A new feature with a limit is created after one of the two patterns, and its plan names the one chosen.
Mixing semantics within one feature **MUST NOT** happen. `assertExecutionAllowed` suits only paid
agents: it also refuses on a zero token balance. A section or a limit that does not depend on the
balance reads `features[]` itself.

## 7. Runtime state and preflight

```jsonc
// GET /customers/by-billing-org/{billing_org_id}/state   (product — from the verified token)
{
  "billingOrgId": "…", "product": "<product>",
  "entitlementStatus": "active",            // active | blocked | not_provisioned | …
  "remainingTotalTokens": 12345,
  "features": [{ "code": "calc-agent", "privileges": [{ "code": "calc-heat-allowed", "value": true }] }],
  "llmKey": "…",                            // the binding's key; never logged
  "stale": false
}
```

```ts
const state = await ctx.assertExecutionAllowed({
  feature: BillingFeatureCode.CalcAgent,
  privilege: BillingPrivilegeCode.CalcHeatAllowed,
});
```

- The SDK takes `billing_org_id` **only** from the verified claim; there is no fallback to the A2A payload.
- A refusal is `BILLING_DENIED` with an **explanation**: `MISSING_FEATURE` / `MISSING_PRIVILEGE` /
  `NO_TOKENS` / `BLOCKED` / `NOT_PROVISIONED` / `UNAVAILABLE`. The user sees exactly what is missing and
  what to do (enable, top up, contact the administrator), not "access unavailable".
- A billing failure (`state = null`) is fail-closed for the **execution gate** and fail-open for the
  catalog **showcase** (the agent is visible; execution will still be closed by the preflight).
- Anti-spoofing: billing-service checks `billing_org_id` from the claim against the requested resource.

## 8. Usage

| Call type | Who sends usage | Link |
|---|---|---|
| LLM tokens | LLM gateway → billing-service | the key's `llm_user_id` → binding → metered subscription |
| paid skill (calculation, generation) | the agent itself via the SDK (`reportUsage`) | binding from the verified token, `transaction_id = taskId` (idempotency) |

- An agent **MUST** publish usage only for a successfully executed paid action and only once per `taskId`.
- A usage event carries `product` and the trace id for attribution; cost breakdown by product is built
  from subscriptions, not from event tags.

## 9. System organization

Not all spend belongs to customers: embeddings, background service calls and the documentation reviewer
call the LLM gateway with **system keys**.

- All system keys are owned by **one system organization of the contour**: an IdP service account with
  no sign-in, `org_id` is its UUID. The contour's infrastructure creates it and hands it to the services.
- It is an IdP account, not a "manual" engine customer: reconciling engine customers against IdP users
  deletes customers without a match. The system account **MUST NOT** be deleted.
- The system organization's plan has zero price, tokens are only counted; it is not in the showcase.
- Internal spend is broken down by service via key aliases in the gateway.

## 10. Money and wallet

- **One organization — one card and one wallet** across all products of the contour.
- Top-up (prepaid): a package is a one-off invoice (add-on); payment goes through `PaymentGateway`; on
  "paid", billing-service credits the wallet as **already paid** (in the reference — `granted_credits`,
  not `paid_credits`, otherwise the engine issues a second invoice) and refreshes the snapshot.
- **The engine wallet is not a real-time gate**: it is debited at invoicing. Real-time admission is
  built on the billing-service snapshot (`remainingTotalTokens`, `entitlementStatus`); the
  "wallet → entitlement" sync is event-driven.
- A widget owner pays for the anonymous users of their widget: `widget_id` is metadata for limits
  (per-session limit, owner's daily/monthly budget, rate limit) and attribution, **not** a separate
  customer or a separate dimension ([07 §4](07-tenancy-products-contours.md#4-channels)).

## 11. State cache

- State is served from the `(org, product)` snapshot until it is marked stale. An engine subscription
  webhook immediately resets the cache of its subscription; the engine customer TTL is insurance
  against a lost webhook.
- A plan catalog change does **not** reset organization snapshots. After applying the catalog, before
  rolling out a gate that relies on the new feature, you **MUST** force-refresh the snapshots, otherwise
  the gate sees a state without the feature and closes the agent for everyone.
- The SDK keeps an LRU state cache with a short TTL; `stale: true` is a valid answer.
- The cache **MUST** live in Postgres or in process memory, not in a separate key-value store
  ([08 §1](08-state-and-queues.md#1-the-rule)).

## 12. Checklist

- [ ] product from a verified source; `422` without a product, fail-closed without a binding
- [ ] a new plan tagged with exactly one product; product settings in the contour configuration
- [ ] a skill is a privilege inside the agent's feature; the pair in the card matches the catalog
- [ ] the missing-feature semantics (fail-open / fail-closed) is chosen and recorded in the plan
- [ ] paid skill usage once per `taskId`; LLM usage only through the gateway
- [ ] after a catalog change — refresh snapshots before rolling out the gate
- [ ] a billing refusal explains the reason
