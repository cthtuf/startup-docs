# v1 / 05 — Orchestrator, agent registry and agent runtime

## 1. Orchestrator

A product's orchestrator lives in chat-backend and plays four roles:

- **host for the UI** — accepts AG-UI (and A2A) with the user's Bearer, streams events;
- **planner** — decides which agents and skills to call;
- **A2A client** — calls agents from the registry, forwarding the same JWT and envelope;
- **response assembler** — text and A2UI back to the UI.

The orchestrator **MUST NOT** contain domain search or calculation logic. The orchestrator is the same
runtime as an agent, in a coordinator role: its tools are agents from the registry, not domain functions.
It is usually `billing.type = none` itself: the agents it calls are the ones that charge; the planner's
own LLM calls go through the LLM gateway with the binding's key.

Each product has its own orchestrator and its own registry; the agent pool is shared.

## 2. Agent registry (`AgentRegistry`)

> **DECISION:** the registry is a versioned file `config/remote-a2a.json` in the chat-backend fork;
> changes go through PRs. The file is reviewed, kept in history and rolled back together with the code.

- It is read at startup. A path variable (`REMOTE_A2A_CONFIG_PATH`) changes the path only for tests and
  local runs.
- An inline variable (`REMOTE_A2A_CONFIG`) is an **emergency override** and **MUST NOT** stay set
  permanently: two live copies of the registry drift apart, and production silently loses agent skills.
  The registry source is visible in the startup log; a set variable raises a warning.
- The parent holds only a sample (`config/remote-a2a.example.json`), so a fork's sync never conflicts on
  the registry.

```jsonc
{
  "enabled": true, "defaultProtocolVersion": "0.3", "discoveryTimeoutMs": 5000,
  "agents": [{
    "id": "calc",
    "agentCardUrl": "http://calc-agent.<ns>.svc:8080/.well-known/agent-card.json",
    "skillId": "calc-heat",                       // optional override of the primary skill
    "preferStreaming": true, "streamReasoning": true, "required": false, "category": "calculation",
    "streamIdleTimeoutMs": 60000, "requestTimeoutMs": 300000,
    "ui": { "displayName": { "ru": "…", "en": "…" }, "shortName": "…", "description": "…" },
    "resources": { "report": "/api/report" },
    "hooks": { "project.delete": "/api/projects/{projectId}" }
  }]
}
```

| Field | Purpose |
|---|---|
| `id` | stable id; the basis of tool names `agent_<id>` and `agent_<id>__<skillId>` |
| `agentCardUrl` | the card is the source of truth for skills, address and security |
| `skillId` | primary skill override; unset — the first one in the card |
| `ui.*` | the label in the interface (a string or a per-language object with a required base language) and the description fallback for the planner |
| `resources` | `resourceId` → path of the agent's REST handler for the `agent-resource` proxy |
| `hooks` | subscription to lifecycle events (§4) |
| timeouts, flags | operational parameters, subject to the timeout rule ([06 §6](06-agui-and-ui-protocol.md#6-timeouts-heartbeat-and-cancellation)) |

**What the registry does not and will not contain:** skills and their schemas, billing requirements, a
per-agent `enabled` flag. Skills come from the card, I/O from `x-agent.skillsIo`, the gate from
`x-agent.billing`.

## 3. Registry → tools → routing

1. At startup the orchestrator prefetches cards (TTL cache).
2. Each skill → a planner tool: the primary `agent_<id>`, additional ones `agent_<id>__<skillId>`;
   arguments come from the skill's `skillsIo` (D11).
3. Routing follows the card's `routing/v1`; an agent without a valid profile does not get into the
   capability catalog. Registry texts are not cosmetic: `ui.description` goes to the planner as a fallback.
4. **Plan filter**: an agent whose requirement the organization does not pass is hidden from the planner;
   a skill — by `x-agent.skills[id].billing`. The same filter trims the `GET /api/agents/catalog`
   showcase: what the plan does not grant is visible neither to the planner nor to the user.
5. The call is an A2A client forwarding the JWT and envelope; `confirm_mode` and `acceptedOutputModes`
   follow the rules in [04](04-a2a-conventions.md) and [10](10-mcp-surfaces.md).

Parallel calls to the same agent within one `contextId` **MUST** be serialized or go in a sub-context
`ctx#<taskId>` ([08 §5](08-state-and-queues.md#5-state-in-a-multi-agent-system)).

## 4. Lifecycle hooks

chat-backend owns the project entity. An agent with its own project data subscribes in its registry entry:

- `DELETE /api/projects/:id` → permission check → `DELETE <origin><path>` to every subscriber with the
  user's JWT → soft-delete of the project;
- any non-2xx answer, network error or timeout (30 s) aborts the deletion: `502
  {error: "project_delete_hook_failed", agentId}`, the project is untouched;
- the agent's handler is idempotent (nothing to delete — `204`);
- an unknown event or a path without `{projectId}` is a configuration parse error at startup.

A subscription is a product decision, so it lives in the fork's registry, not in the agent card.

## 5. Agent host

> **DECISION:** all agents and orchestrators run on one host from the SDK (TS and Python). Transport,
> auth and billing are in the host; cognition is in the agent.

The host provides out of the box:

| Route / function | What |
|---|---|
| `/.well-known/agent-card.json` | discovery, hybrid card 0.3 + 1.0 |
| `/a2a/v1` | A2A JSON-RPC behind a JWT guard: 1.0 (`SendMessage`, `SendStreamingMessage`, `A2A-Version` header) and 0.3 (`message/send`, `message/stream`) |
| `/agui` | AG-UI SSE |
| `/mcp` (optional) | MCP Streamable HTTP with an OAuth challenge ([10](10-mcp-surfaces.md)) |
| `/api/v1/health`, `/api/v1/version`, `/metrics` | operations |
| JWT guard | `AgentContext.fromRequest` → request scope with claims and state |
| task store | `TaskStore` on Postgres, server-side turn state ([08](08-state-and-queues.md)) |
| checkpointer seam | `createCheckpointer({ databaseUrl })` for agents with a graph |
| helpers | envelope, locale, instructions, `publishArtifact`, shelf resolvers, `TraceSink` |

A single point of evolution: durable state, the A2A version, observability and HITL arrive in the host
instead of being rewritten in every agent.

## 6. Agent contract

```ts
const handler: AgentHandler = {
  async run({ input, ctx, emit, signal }) {
    // ctx is a verified AgentContext: claims, billing state (preflight already passed for the agent gate)
    const step = (input.taskState?.step as number) ?? 0;     // previous turn's state from the task store
    if (step === 0) {
      return { status: 'input-required',
               followup: { component: 'ChoiceCard', props: { /* a2ui-catalog */ } },
               state: { step: 1 } };                          // the host persists it to the task store
    }
    return { status: 'completed', message: '…', a2ui: [/* … */], result: {} };
  },
};
```

`run` receives a normalized `AgentInput` and a verified `AgentContext` and returns an `AgentResult`
(`status` + `message`/`a2ui`/`followup`/`result`/`state`). Multi-turn: the next message with the same
`taskId` brings the previous state in `input.taskState`. The contract is the same for A2A 0.3 and 1.0
clients.

## 7. Cognition and runtime

> **DECISION D6:** cognition is `deepagents` + the LangGraph library (OSS); serving is our own host. No
> proprietary server or graph platform is used (vendor lock-in). The canonical nodes are implemented as
> middleware and subagents, not as a hand-assembled graph.

| Node | Mechanism | Don't write it yourself |
|---|---|---|
| **intent** | `before_agent` middleware, dual-mode ([04 §4](04-a2a-conventions.md#4-dual-mode-intent)) | a separate graph node |
| **work** | `create_deep_agent(tools, subagents)` | a ReAct loop |
| **critic** | a subagent with `response_format`: "done / rework / clarify"; runs according to the agent's policy, not on every request | your own retry loop |
| **respond** | `after_agent` middleware: result → text + A2UI (if requested) | your own formatter |
| memory, threads | checkpointer by `thread_id` | your own session store |
| HITL | `interrupt()` + resume, or `input-required` + `taskState` | your own pause mechanism |
| streaming | `stream_events` / `stream(subgraphs=True)` | your own SSE engine |

Identity in the graph comes from `context_schema`/config, where the host guard puts it, not from graph
server fields.

**The template repository** for a new agent: `server` (host creation), `graph`, `intent`, `tools`,
`critic`, `a2ui`, `card` (card + `x-agent` + `skillsIo`), `settings`; `evals/`, `tests/`, `chart/`, CI.
The durable task store is on in the template by default; without `DATABASE_URL` in production the agent
does not start.

**Testing:**

| Level | What it covers |
|---|---|
| unit | tools, intent on fixtures, mapping to A2UI |
| A2UI contract | the agent's payload is valid against the catalog schemas (strict) |
| eval | quality of intent / critic / answer on scenarios; regression gate in CI |
| E2E | a real user JWT: preflight, usage, forwarding, A2A round trip |

## 8. Adding an agent

1. Scaffold from the template repository; name the closest reference agent to copy the shape from
   (calculation with a HITL form, delegation, search).
2. Cognition: intent → work → critic → respond; `skillsIo` for every skill.
3. Billing: the agent's feature, skill privileges, a usage metric (if paid), codes in the SDK contract,
   a plan catalog with the product tag ([03 §5](03-billing-and-entitlements.md#5-features-and-privileges)).
4. Card: `x-agent`, `showcase/v1`, `routing/v1`, `defaultOutputModes`.
5. Deployment: service, runtime secret (billing service token, database), ingress with a timeout above
   the turn budget and buffering off, metrics.
6. A PR with an entry in `config/remote-a2a.json` of every product that needs the agent; roll out
   chat-backend.
7. E2E case: the agent is visible in the catalog of an organization with the plan and invisible without
   it; the call passes the preflight; usage is counted.

Changing the agent's environment variable prefix is done atomically everywhere (chart, CI, helpers,
settings), otherwise the rollout breaks halfway.

## 9. Evolving towards a dynamic registry

When there are many agents — a separate registry service (agents register their card at startup, health
probes). While there are a few to a few dozen agents, a file in git is cheaper and gives review and
rollback.
