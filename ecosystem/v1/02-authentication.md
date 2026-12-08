# v1 / 02 — Authentication and identity

The `IdentityProvider` port (OIDC) issues tokens; the `JwtVerifier` port verifies them in every service.
The reference IdP implementation is Authentik; everything below is stated in OIDC terms and does not
depend on the provider, except where explicitly marked "reference".

## 1. One application per product

- Every product of a contour is a **separate OIDC application** with its own `client_id`. A user is
  global in the contour's IdP: the SSO session is shared by all products of the contour, and that is the
  intended behaviour.
- Product contract: `issuer`, `jwks_url`, `audience`. With an issuer per application (reference: the
  path `…/application/o/<product>/`) the issuer identifies the product unambiguously; with a shared
  issuer the product is distinguished by `aud`/`azp`.
- A **shared** JWT consumer (billing, any service called by orchestrators of several products) **MUST**
  trust the contracts of **all** products of its contour and **MUST NOT** trust any others. A product
  service from a fork **MAY** trust the single contract of its product.
- Symptom of a violation: the second product's token is rejected by a strict `iss`/`aud` check, and the
  user sees "no access under the subscription". The root cause is auth, not billing.

## 2. Claims

```jsonc
{
  "iss": "https://<idp-host>/<path-of-app>/",
  "aud": "<product>-web", "azp": "<product>-web",
  "sub": "<user uuid>",                 // user: actor and audit
  "org_id": "<org uuid>",               // organization: access boundary and payer
  "org_role": "OWNER",                  // OWNER | EDITOR | USER
  "billing_org_id": "<billing customer id>",
  "platform_role": "operator",          // platform operators only
  "locale": "en", "org_locale": "en",   // user and organization language, see 11
  "exp": 0, "iat": 0, "email": "…", "name": "…"
}
```

| Claim | Invariant |
|---|---|
| `sub` | differs between members of one organization |
| `org_id` | the same for all members of an organization; for migrated single-user organizations the value may equal `sub` — that is data compatibility, not semantics |
| `org_role` | a role, not an ownership identifier |
| `billing_org_id` | shared by the organization's members |
| `platform_role` | declares the platform scope instead of a tenant scope; names no organization |

**Where claims come from.** Membership and roles have their source of truth in billing-service (member
and invitation tables). Billing-service writes a **projection** (`org_id`, `billing_org_id`, `org_role`,
locales) into the IdP user attributes, and the IdP scope mapping reads only that projection. IdP groups
take no part in issuing organization claims. The projection is written in three places: owner sign-up,
joining by invitation, role change (table and projection in one transaction).

**An invitation** is an IdP object with fixed attributes (`org_id`, `billing_org_id`, `org_role`,
`invitation_id`) on the product's invitation flow. One address **MUST NOT** have two active memberships
or two live invitations; billing-service's unique indexes enforce this. Removing a member deletes their
IdP account.

## 3. Resource server rules

1. **MUST** verify the signature, `iss` (from a trusted list), `aud`/`azp` and `exp` before reading any
   claims. Claims from the body, query, A2A metadata or LLM output are not identity.
2. `sub` is the actor and audit; `org_id` is the data ownership boundary.
3. For a user flow, a missing valid `org_id` is a refusal. New domain logic **MUST NOT** substitute
   `sub` for `org_id`.
4. Two members with the same verified `org_id` get shared org-scoped access; a different `org_id` does
   not.
5. A service account or API key gets only the explicitly configured client policy and **MUST NOT**
   inherit a user's organization scope automatically.
6. The resource server itself sets the required claims (`requiredClaims`, SDK default: `sub`, `org_id`,
   `billing_org_id`). The operator gate checks `platform_role`, not the presence of `org_id`.
7. Before enabling a new org-scoped feature you **SHOULD** check fresh tokens of the owner and an invited
   member of one organization: different `sub`, the same `org_id`, the expected `org_role`. Tokens and
   claim values are not written to logs or reports.

Responses: `401` (`-32001` in A2A) — re-authentication needed; `403` — authenticated but lacking rights
or provisioning (a message, no re-login).

## 4. Forwarding along the chain

UI → orchestrator → agent → sub-agent: downstream calls carry **the same** user access token. Every node
verifies it itself. A node **MUST NOT** mint its own token "on behalf of" the user and **MUST NOT** send
an expired token downstream.

```
JwtVerifier(issuers=[…], jwks_urls=[…], audiences=[…], required_claims=[…])
claims = verifier.verify(token)       # invalid → AuthError → 401 / -32001
```

SDK configuration (neutral names; a fork may read its old names with a `NEW ?? OLD` chain):

```
AGENT_OIDC_ISSUERS     = <product issuer or a list of trusted ones>
AGENT_OIDC_JWKS_URLS   = <jwks or a list>
AGENT_OIDC_AUDIENCES   = <product>-web[,…]
AGENT_AUTH_REQUIRED    = true
```

> **OPEN: a separate audience for agents.** By default agents accept the product audience. Separating
> "the right to call agents" from "the right to sign in to the UI" is possible with a separate agent
> audience in the token for agent calls. The method recommends starting with the product audience.

## 5. Session in the thin UI (`web` channel)

> **DECISION:** token management is the responsibility of the thin UI's BFF. The orchestrator and agents
> keep no session.

- The BFF keeps the refresh and access tokens in an **encrypted httpOnly cookie**; claims are read from
  the access token, not stored as a copy.
- Access expires (skew ~60 s) and there is a refresh → `refresh_token` grant; new tokens go into the session.
- Refresh revoked or expired → tokens are removed from the session, the route answers `401`.
- On `401` the client sends the browser to `login?prompt=none&next=<path>`: a live SSO session returns
  a code with no UI; a `login_required` / `interaction_required` / `consent_required` answer →
  interactive sign-in.
- Logout **MUST** revoke the refresh token at the IdP (RFC 7009), not just clear the cookie.
- `next`/`returnTo` — only a relative application path (open-redirect protection).

```mermaid
sequenceDiagram
  participant C as Client
  participant B as ui (BFF)
  participant K as IdP
  participant O as chat-backend
  C->>B: request
  B->>B: valid access (refresh if needed)
  alt token present
    B->>O: Bearer <access>
    O-->>C: response
  else no token
    B-->>C: 401
    C->>B: login?prompt=none&next=<path>
    B->>K: authorize(prompt=none)
    alt SSO alive
      K-->>B: code → callback → session
      B-->>C: 302 next
    else no SSO
      K-->>B: error=login_required
      B-->>C: 302 interactive sign-in
    end
  end
```

| Guard point | Checks | No valid session |
|---|---|---|
| UI middleware | cookie decryption, `sub` | page → `302 /login?next=`; API → `401` |
| BFF proxy to the orchestrator | fresh access | `401`, no anonymous request downstream |
| BFF billing routes | authentication vs provisioning | `401` / `403` |
| client | BFF response status | `401` → silent re-auth |

## 6. Bearer types

| Channel | Token | Specifics |
|---|---|---|
| `web` | user JWT (code + PKCE) | §5 |
| `widget` | widget service key, kept only on widget-backend | no IdP token reaches the browser; the anonymous session is `metadata.envelope.session_id` ([07 §4](07-tenancy-products-contours.md#4-channels)) |
| `desktop` | user JWT via device flow or loopback PKCE | desktop client with client tools ([06 §7](06-agui-and-ui-protocol.md#7-client-tools-desktop-channel)) |
| `mcp` | user JWT or API key | the channel is determined by the entry surface ([10](10-mcp-surfaces.md)) |

## 7. API keys (`ApiKeyIntrospector`)

- A user issues an opaque API key in the UI. The key is verified by **introspection** in billing-service
  (reference: a `POST` with the key and a service token, answer `{active, claims}`), with positive answers
  cached by `sha256(key)` for up to an hour.
- `org_id` and `billing_org_id` are resolved **fresh** from the IdP on introspection, not baked into the key.
- The SDK builds a `CompositeVerifier`: looks like a JWT → `JwtVerifier`, otherwise →
  `ApiKeyIntrospector`. The key's synthetic `iss`/`aud` are set by options (neutral default
  `urn:agent-sdk:api-key` / `agents`); domain logic **MUST NOT** compare `iss` against them.
- Plan limits on the number of keys — the `max-api-keys` privilege of the `org-limits` feature
  ([03 §6](03-billing-and-entitlements.md#6-integer-limits-and-a-missing-feature)).

## 8. Platform operator

An operator is a legitimate subject without an organization: they serve the whole contour (product
metrics, support cases). The `platform_role` claim declares the platform scope.

| Value | Who | How it is granted |
|---|---|---|
| `operator` | a person | membership in the IdP platform operators group |
| `operator_service` | a service account | an account attribute |

- An operator **MUST NOT** get `org_id`, `org_role` or a membership row: the organization invitation
  path would fabricate a fake organization. The operators group lives outside the organization groups
  namespace.
- The role is allowed only under these conditions: the admin surface is on a separate port outside the
  public ingress; there is a network policy template that can be enabled; **every** content read is
  written to an append-only log; the read policy is a variable with a **closed code default**, and a
  relaxation is a signed product value with a removal marker.
- A read record made by a service account honestly states that no person is named.

## 9. Sign-up and provisioning

- Sign-up is the product's IdP enrollment flow. The "user created" event (IdP webhook → billing-service)
  creates the organization, the billing customer and the binding to the sign-up product
  ([03 §3](03-billing-and-entitlements.md#3-provisioning)).
- The sign-up product is derived from the application the user came through (reference: the user's path
  in the IdP), using a "path → product" map in the contour configuration.

## 10. Checklist

- [ ] the service verifies the JWT before reading claims; trusted contracts — all products of the contour (for a shared service)
- [ ] `org_id` is the data boundary, `sub` is audit; no substitution of `sub` for `org_id`
- [ ] the same valid token goes downstream; no own token is minted "on behalf of"
- [ ] tokens never leave the BFF server; logout revokes the refresh token
- [ ] the API key is verified by introspection; the organization is resolved fresh
- [ ] operator access — only with a read log and a closed policy default
