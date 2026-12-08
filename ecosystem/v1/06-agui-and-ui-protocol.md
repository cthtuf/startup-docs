# v1 / 06 — UI protocol: AG-UI, A2UI, interface foundation

## 1. Three protocols

| Protocol | Where | Purpose |
|---|---|---|
| **AG-UI** | UI ↔ orchestrator (and UI ↔ agent directly in the widget) | chat event stream: text, tool calls, A2UI, HITL, errors |
| **A2A** | orchestrator ↔ agent, agent ↔ agent | skill calls, forwarding of the JWT and envelope, streaming of partial results |
| **A2UI** | inside AG-UI and A2A (and MCP Apps outside, [10 §6](10-mcp-surfaces.md#6-mcp-apps-only-for-external-clients)) | declarative UI that the client renders from a catalog |

> **DECISION D8:** AG-UI is the only UI ↔ orchestrator transport for all channels. A2UI components are
> carried by AG-UI events; an interactive card's answer returns through AG-UI into the turn's resume.
> The A2A stream is passed through to AG-UI without buffering it to the end.

## 2. Event mapping

| Source in the turn | AG-UI | In the UI |
|---|---|---|
| LLM text delta | `TEXT_MESSAGE_CONTENT` | text stream |
| call start and arguments | `TOOL_CALL_START` / `TOOL_CALL_ARGS` | "calling agent X" |
| tool / subagent result | `TOOL_CALL_END` | collapse or show intermediate output |
| A2UI component | `ACTIVITY_SNAPSHOT` (`activityType: a2ui-surface`) | render from the catalog (if A2UI was requested) |
| pause for human input | `ACTIVITY_SNAPSHOT` with a form + pause | interactive card |
| error | `RUN_ERROR` with `code` | message from the dictionary |

The mapping lives in the SDK/host adapter, **not in each UI**. Subagents are distinguished by namespace;
each agent writes into its own message id, and text from two agents **MUST NOT** be mixed in one block.

## 3. Response format (output modes)

> **DECISION D13:** the **client** chooses the format. The consumer declares `acceptedOutputModes` (like
> HTTP `Accept`). The default is text; A2UI only on explicit request. Enforcement is in the host: an agent
> cannot push through a format nobody asked for.

| Mode | Purpose |
|---|---|
| `text/plain` | plain text |
| `text/markdown` | markdown |
| `application/vnd.a2ui+json` | A2UI, base catalog |
| `application/vnd.a2ui.<catalog>+json` | A2UI, the platform catalog (the fork sets the catalog name) |

- Carriers: A2A — `params.configuration.acceptedOutputModes`; AG-UI —
  `forwardedProps.envelope.acceptedOutputModes` (there is no native field). No separate headers are
  introduced for formats.
- Text is emitted **always**: the encoding is the first text mode from the client ∩ agent intersection in
  the client's order, otherwise `text/plain`. A2UI — if the client listed an A2UI MIME type and the agent
  declared it; the platform catalog is preferred over the base one.
- `acceptedOutputModes` is only about content format. Streaming is a separate axis
  (`message/stream` + `capabilities.streaming`).

## 4. A2UI catalog

- The catalog is one repository with three layers: schemas (JSON Schema / Zod), renderers (React),
  models (Pydantic). Components are tables, formulas, charts, interactive `FormCard`/`ChoiceCard` with
  fields, validation and a submit contract.
- An agent returns only catalog components; the payload is checked by a contract test against the schemas.
- A new component is added to the catalog (with a version), not drawn by the agent "on the spot". A
  fork's UI **MUST NOT** fork a component's contract; only the theme changes, through CSS variables.

## 5. Interactive cards and streaming

```mermaid
sequenceDiagram
  participant UI as UI
  participant O as orchestrator
  participant A as agent
  UI->>O: AG-UI run (thread_id)
  O->>A: A2A message/stream
  A->>A: critic: clarification needed
  A-->>O: A2UI form + input-required
  O-->>UI: ACTIVITY_SNAPSHOT (form)
  Note over O,A: the turn is paused, state in task store / checkpointer
  UI->>O: form submit (values)
  O->>A: same taskId / thread_id, values → resume
  A-->>O: result (text + A2UI)
  O-->>UI: events + text
```

- Without durable pause state, cards with questions are impossible ([08](08-state-and-queues.md)).
- The orchestrator **MUST NOT** buffer the agent stream to the end: every A2A event is immediately
  re-sent as an AG-UI event. Parallel agents are interleaved into one stream, tagged with their source.

## 6. Timeouts, heartbeat and cancellation

A slow LLM call behind the gateway can legitimately take a minute or more. The chain UI → BFF →
orchestrator → agent → LLM gateway holds a slow turn under four rules:

1. Every outer timeout **MUST** exceed the worst case of the inner layer including its retries.
2. Only the LLM gateway retries 429 ([01 §5](01-architecture.md#5-llm-gateway-llmgateway)).
3. A long stream is never silent: a heartbeat more frequent than the shortest idle timeout on the path.
4. A failure reaches the inner layer as **cancellation**: "Stop" and an outer layer's timeout stop work
   nobody is waiting for.

| Layer | Method default |
|---|---|
| AG-UI heartbeat | SSE comment `: ping` every 15 s |
| A2A keepalive | `status-update` `working` after 20 s of turn silence |
| orchestrator relay, stream idle | 60 s (overridden in the registry) |
| relay, call deadline | the agent's turn budget + 60 s |
| HTTP client BFF → orchestrator | headers ≥ relay deadline; body — 120 s idle |
| HTTP client orchestrator → agent | above the relay deadline; the relay guards idleness |
| orchestrator and agent ingress | read timeout above the deadline / turn budget; buffering off |
| client's LLM head | 180 s per attempt, one retry, no 429 retry |

**Cancellation.** The host passes `AgentRequest.signal` to the handler; it fires when the AG-UI stream
closes, on A2A `tasks/cancel` or on cancellation of an MCP call. The task closes as `canceled`, not
`failed`. The relay also sends `tasks/cancel` on its own deadline or idle timeout: dropping the HTTP
connection does not stop the agent.

**"Stop" cancels, a closed tab does not.** The turn lives in the BFF's runner, not in the browser's
subscription: a closed tab only drops the subscription, the turn runs to completion, the answer is
saved, and a returning user reconnects to the same turn. "Stop" is an explicit call to stop the runner:
the BFF drops the stream to the orchestrator, the orchestrator gets the `signal` and cancels the calls
below.

> **OPEN: a BFF restart mid-turn** is indistinguishable from "Stop". It is mitigated by a graceful
> shutdown (new turns go to the new pod, the old one waits for active ones). With several BFF replicas,
> "Stop" must reach the pod running that turn — this is up to the runner implementation.

## 7. Client tools (`desktop` channel)

Tools of the user's environment (a desktop application, its local MCP) live on the user's machine and are
not A2A agents. The model is **AG-UI client tools**:

- the client declares its tools in the run capabilities; the orchestrator includes them in the planner's
  set;
- the call goes down the same AG-UI stream (`TOOL_CALL`), the client executes it locally, the result
  returns into the turn;
- the client is a thin AG-UI client without its own server or billing; sign-in is device flow or
  loopback PKCE, channel `desktop`.

## 8. The orchestrator as an AG-UI host

- Accepts a run with a Bearer (user JWT, the widget's service key via widget-backend, a desktop token),
  `thread_id` and `forwardedProps.envelope`; for the widget, the orchestrator is visible only to
  widget-backend.
- Stamps the envelope, resolves context, plans, streams.
- `401` from the host → the UI starts a silent re-auth; an expired token never goes downstream
  ([02 §5](02-authentication.md#5-session-in-the-thin-ui-web-channel)).

## 9. Interface foundation

**The same foundation, a different brand.** Components, architecture and token mechanics are shared by
all surfaces (application, widget, websites, admin panels, IdP theme, emails); the product brand is a
separate set of tokens, not a copy of the components.

- **The base UI kit is `shadcn/ui`** as source code in the project; icons — Lucide; forms — Conform + Zod;
  themes — semantic CSS variables. Parallel full UI kits **MUST NOT** be added; a hand-written
  `Dialog`/`Select`/`Dropdown` only with a technical reason in the PR.
- **Three component layers:** `components/ui` (primitives, CVA variants, no business logic) →
  `components/forms` (fields and validation) → feature components built from the first two.
- **Semantic tokens only** (`background`, `foreground`, `primary`, `muted`, `destructive`, `success`,
  `warning`, `border`, `ring`, `radius`…); hex values and palette classes **MUST NOT** appear in feature
  components. Light and dark use the same names, not auto-inversion. Roles are synchronized across all
  surfaces: application → websites → IdP theme → emails → chat framework overrides → `--a2ui-*`.
- **States:** a destructive action goes through `AlertDialog`; an error is shown next to the field and on
  the form; pending blocks a repeated submit; a critical error does not live only in a toast; system
  `alert`/`prompt` are not used.
- **Responsive:** 390 / 768 / 1440; the main breakpoint is 768; touch target ≥ 44×44; long URLs, emails
  and keys do not break the layout.
- **Accessibility — WCAG AA:** semantic HTML, a name on icon-only buttons, visible `focus-visible`,
  keyboard in overlays, focus return, status not encoded by color alone, `prefers-reduced-motion`.
- The chat framework and A2UI on `shadcn` are **not rewritten**: they get the theme through variables.
- UI components **MUST NOT** import infrastructure; reads go through server components, writes through
  server actions or existing client APIs.

## 10. Design and mockup handoff

- A mockup is delivered so that a developer can take sizes, tokens and states without a call: variables
  with Light/Dark modes on the same semantic roles; typography, geometry, grid and breakpoints;
  components are real components of the design tool with variants named in `shadcn` terminology.
- **Code Connect** (or an equivalent) links a mockup component to `components/ui/*`; no mapping means
  the component is not in code or the mapping was not created — not a reason to draw markup bypassing
  the system.
- Ready for development when the key states are covered (focus, hover, disabled, loading, error, empty,
  long data), desktop and mobile, light and dark; AA contrast; product flows and copy agreed with the
  product owner.
- A page-by-page brief for a specific redesign is a one-off task document (`plans/<slug>/`), not canon.

## 11. Checklist

- [ ] event mapping in the SDK adapter, not in the UI; sources of parallel streams are tagged
- [ ] the client sends `acceptedOutputModes`; A2UI only on request; enforcement in the host
- [ ] the HITL form → resume cycle works on durable state
- [ ] timeouts follow the nesting rule; heartbeat and keepalive on; `signal` reaches the LLM
- [ ] client tools are declared in the run capabilities
- [ ] no tokens in events and logs; `401` leads to re-auth
- [ ] UI on the shared foundation: `shadcn`, semantic tokens, AA, responsive
