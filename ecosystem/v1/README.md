# v1 — the method's canon (frozen)

A full snapshot of the method's architecture. Changes only through a new delta version
([versioning rule](../README.md#versioning-rule)).

| Document | Covers |
|---|---|
| [00-overview](00-overview.md) | Principles, components, ports and reference implementations, identifiers, key decisions, glossary |
| [01-architecture](01-architecture.md) | Component map, request flow, layer responsibilities, LLM gateway, observability, deployment, "what we reuse" |
| [02-authentication](02-authentication.md) | One OIDC application per product, claims, resource server rules, JWT forwarding, BFF session, API keys, operator |
| [03-billing-and-entitlements](03-billing-and-entitlements.md) | Paying organization, `(org, product)` binding, provisioning, features and privileges, limits, runtime state, usage |
| [04-a2a-conventions](04-a2a-conventions.md) | Agent card, `showcase/v1` and `routing/v1` extensions, envelope, dual-mode intent, tasks and statuses |
| [05-agent-registry-and-routing](05-agent-registry-and-routing.md) | Orchestrator, agent registry, tools and routing, agent host and contract, cognition, adding an agent |
| [06-agui-and-ui-protocol](06-agui-and-ui-protocol.md) | AG-UI, A2UI, output modes, HITL, timeouts and cancellation, client tools, UI foundation |
| [07-tenancy-products-contours](07-tenancy-products-contours.md) | Product as configuration, contour, request axes, channels, parent and forks, product identity, sync |
| [08-state-and-queues](08-state-and-queues.md) | PostgreSQL only, task store and checkpointer, context by reference, queues, state in a multi-agent system |
| [09-files-and-artifacts](09-files-and-artifacts.md) | Shelves, facade, ingest and manifest, project tier and corpus, agent artifacts |
| [10-mcp-surfaces](10-mcp-surfaces.md) | Two MCP surfaces, `confirm_mode`, OAuth for MCP, call history, MCP Apps, tool contract |
| [11-i18n-and-user-settings](11-i18n-and-user-settings.md) | Three languages, resolution order, card translations, dictionaries, personal instructions |
