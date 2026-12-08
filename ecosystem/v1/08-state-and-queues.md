# v1 / 08 — State, context and queues

## 1. The rule

> **DECISION D12:** durable application state (task store, checkpoints, sessions, caches that must
> survive a restart) and service queues live **only in PostgreSQL**. Applications do not use separate
> message brokers or key-value stores.
>
> **Exception — third-party platforms that need a broker or a cache themselves** (for example, the
> billing engine). Such a cluster serves only that platform; applications do not connect to it.

Why: one system the team knows how to operate (backups, permissions, migrations in CD, monitoring);
transactionality — a job is enqueued in the same database as the data, so "the row was written, the
message was lost" never happens; application queue load is orders of magnitude below Postgres's limit;
every extra cluster has to be brought into every new contour.

## 2. Kinds of state

| State | Port | Key | Reference |
|---|---|---|---|
| A2A task (multi-turn, HITL, `taskState`) | `TaskStore` | `taskId`, owner `<org_id>:<sub>` | `DatabaseTaskStore` from a2a-sdk, table `a2a_tasks` |
| graph state of a turn | `Checkpointer` | `thread_id` | `PostgresSaver` |
| sessions of an agent's own engine | — | `sessionId` | tables in the agent's schema + `pg_advisory_lock(sessionId)` per turn |
| history, projects, shelves | — | `thread_id`, `project_id` | chat-backend database |

- **Task store** — the protocol SDK's upstream implementation wrapped by the host: the row owner comes
  from the verified JWT, someone else's `taskId` cannot be read. The schema is created by a deployment
  init step (`migrate`), the application only checks it at startup (`check`); retention is a periodic job
  (completed ones older than 7 days, unfinished older than 14). A custom task store **MUST NOT** be
  written.
- **Checkpointer** is needed only by agents with a graph and HITL via `interrupt()`; it is enabled through
  a host seam. A cache on top of the checkpointer or the store **MUST NOT** be added (invalidation trap).
  Thread retention is a periodic job.
- Without `DATABASE_URL` the host provides ephemeral implementations (in process memory) for local runs;
  in production an agent without a database **MUST NOT** start.

**Two levels of conversation state.** The source of truth for a run is the checkpointer/task store;
chat-backend's history tables (threads, messages, titles) are a projection for the UI and a cache.

```
thread   { id, owner (user:<sub> | session:<id>), org_id, product, channel, project_id?, title, metadata }
message  { id, thread_id, role, content, a2ui?, created_at }
project  { id, owner_org, name, … }
```

For the widget `owner = session:<id>` with no personal data. The UI sends only the **delta** (the new
message) and `thread_id`; the server restores the history.

## 3. Context by reference

> **DECISION D10:** context (project, files, the widget owner's catalog, artifacts) travels down A2A in
> the envelope as **scoped references** (`context_refs`), not as data. The agent resolves them itself
> through the facade or the shared store.

| Scope | Addresses | Resolved by |
|---|---|---|
| `project:<id>` | the project corpus | shelf facade / `DocumentCorpus` |
| `chat-attachment:<id>` | a conversation attachment | shelf facade ([09](09-files-and-artifacts.md)) |
| `project-attachment:<id>` | a project file | shelf facade |
| `artifact:<id>` / `project-artifact:<id>` | an agent result | shelf facade |
| `partner-catalog:<widget_id>` | the widget owner's catalog | shared store, read-only |

- **The shared store** (Postgres-backed, namespaced by `(tenant, project, kind)`) is long-term memory
  across threads: profile, catalogs, resolution cache. An agent **MUST NOT** read someone else's graph
  state; shared things go only through `context_refs` and the store.
- **Widget isolation:** with `channel = widget`, the owner organization's history and memory **MUST NOT**
  be pulled in; only the `(widget_id, session_id)` namespace and the widget's read-only context are
  available.
- The namespace is **always** derived from a verified claim, never from the request body.

## 4. Queues

| Task | TypeScript | Python |
|---|---|---|
| queue, retries, delayed start, DLQ | pg-boss | procrastinate in a separate schema |
| mutual exclusion (one conversation turn, one run) | `pg_advisory_lock` / `pg_try_advisory_xact_lock` | procrastinate `lock=` or an advisory lock |
| events between replicas | `LISTEN/NOTIFY` (above ~7000 bytes — a "re-read" signal, not the event itself) | `LISTEN/NOTIFY` |
| cache that survives a restart | a table with `expiresAt` + periodic cleanup | the same |
| per-process cache | in-memory with TTL | in-memory with TTL |

Rules:
- a job is enqueued **after the commit** or in the same transaction. Where the driver does not allow
  this, a periodic "record exists — job does not" reconciliation **MUST** run;
- queue metrics are named by the pattern `<queue>`, `<queue>-retry`, `<queue>-dlq`;
- switching from another mechanism happens without draining the old broker, by a command that re-enqueues
  unfinished work based on statuses in the database;
- asynchronous work stores in the job the caller's locale and identity at enqueue time
  ([11 §3](11-i18n-and-user-settings.md#3-resolution-order));
- fair scheduling (for example, one job per user at a time) is a dispatcher on top of the queue, not a
  broker property.

## 5. State in a multi-agent system

1. **State is layered by owner.** Each service has its own slice; a single blob for the whole system
   **MUST NOT** exist — it would bring back monolithic coupling and break independent deployment.
2. **`contextId` = `thread_id`** flows along the chain as a correlation key, not as storage: the
   orchestrator and each agent load their own slice by it from their own storage.
3. **The orchestrator** owns the whole user dialogue (including agents' results as text). **An agent**
   owns only its slice of the task and does not see the orchestrator's dialogue.
4. **Concurrency.** Different agents in parallel — safe; one agent sequentially — safe; **one agent in
   parallel within one `contextId`** — serialize, or issue a sub-context `ctx#<taskId>` for the duration
   of the parallel branch.
5. A one-shot agent with no follow-up questions formally does not need durable state; HITL is impossible
   without it.

## 6. What we don't do

- We don't write our own queue or task store: we take pg-boss, procrastinate and the upstream store.
- We don't keep the old broker "for rollback" longer than the window agreed in the plan.
- We don't put large bodies (files, document markdown) into A2A messages or the task store: the task
  store is not result storage, results are artifacts
  ([09 §6](09-files-and-artifacts.md#6-output-shelf-agent-artifacts)).

## 7. Checklist

- [ ] state and queues — Postgres only; init migration in deployment, `check` at startup
- [ ] task owner from the verified JWT; retention configured
- [ ] context — `context_refs`; namespace from the claim; widget isolated
- [ ] a job is enqueued after commit or with reconciliation; metrics follow the pattern
- [ ] parallel calls to one agent within one `contextId` are serialized
