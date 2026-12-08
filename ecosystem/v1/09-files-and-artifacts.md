# v1 / 09 — Files, shelves and artifacts

## 1. Principle

> **DECISION:** a file is recognized into markdown **once** at intake (ingest), placed on a shelf behind
> the facade and addressed by a reference in `context_refs`. What travels along the A2A chain is **a
> reference, not the body**; an agent reads **windows** on demand. The original is stored in
> `ObjectStorage` under the same namespace and **does not outlive** its markdown.

This way large volumes do not travel between agents and do not poison the LLM context.

## 2. Shelves

| Shelf | Scope | Storage | Lifetime | Who writes |
|---|---|---|---|---|
| ephemeral (conversation attachments) | `chat-attachment:<id>` | Postgres (markdown, metadata, FTS, `expiresAt`) + original in S3 | TTL (default 24 h), extended on read | conversation ingest |
| project | `project:<id>` (project corpus), `project-attachment:<id>` (file) | the same model, `scope = project` | permanent | upload to the project, "save to project" |
| output (artifacts) | `artifact:<id>`, `project-artifact:<id>` | Postgres + binary representations in S3 | in a chat — TTL, in a project — permanent | an agent via `publishArtifact` |
| product corpus | its own tools | `DocumentCorpus` | permanent | corpus operators |

- Chat and project attachments are **one model** with a `scope`: "save to project" changes the `scope`
  and resets `expiresAt`; it does not copy.
- Lifetime is an `expiresAt` column, not a storage TTL: an extension is one `UPDATE`, cleanup is a
  periodic job. Cleanup order: **S3 objects first, then rows** (a cleanup that fails between the steps
  leaves an "original unavailable" row, not an orphaned object).
- An agent does not know which shelf the data comes from: it works with the scope and reads a window.

## 3. The `ContextResolver` facade

| Operation | Purpose |
|---|---|
| `ls` (namespace) | manifest: names, summaries, upload time — cheap |
| `meta` | metadata of one object |
| `content?offset&limit` | a markdown window |
| `search?q` | fragments matching a query |
| `raw` | the original (if kept) |
| write | ingest only (the single writer) |

**The facade is a contract, not necessarily a separate process.** A product may run it in its own
backend (usually chat-backend) if four invariants hold: the namespace is derived from a verified claim;
ingest is the single writer; agents are read-only; reads are windowed. Moving it into a separate service
is **mandatory** if: a writer appears that is not part of an HTTP turn; a semantic index with its own
resource profile is needed; a second product comes to the same shelf without a fork; conversion becomes
an asynchronous queue with its own scaling.

- Namespace: `(org_id, thread_id, "files")` for `web`/`desktop`; `(widget_id, session_id, "files")` for
  the widget. Someone else's object — `403`, or `404` if the product deliberately does not reveal the
  existence of others' identifiers (the choice is recorded in the product contract).
- The resolver in the SDK gives the agent file ergonomics (`ls`, `read`, `grep` under `/uploads/`,
  `/projects/<id>/`) on top of the facade API with the user's JWT; one semantics in TS and Python.

## 4. Ingest and manifest

1. The UI hands the file to the BFF → chat-backend; the original goes to temporary storage.
2. Ingest converts the file to markdown (the converter is a service behind a wrapper; the converter's
   **raw** MCP is not connected to the planner, otherwise the markdown would come back into the LLM
   context), writes the markdown and metadata, puts the original into S3, deletes the temporary one.
3. Only `{id, meta}` is returned to the orchestrator, without the body.
4. Conversion runs **before** the planner starts, with a "recognizing…" status, so as not to hit the
   turn timeout.
5. The orchestrator puts references into `context_refs` and the manifest into `envelope.context_files`.

```jsonc
{ "ref": "chat-attachment:f_1", "name": "spec.xlsx", "scope": "chat",
  "summary": "…",          // a selection handle without reading the body
  "isLarge": false,        // above the threshold: grep it, don't read it whole
  "mime": "…",             // a claim about the file, not its property
  "hasRaw": true }         // whether the original is kept
```

- Fields other than `ref`/`name`/`scope` are optional: an old agent ignores extra keys.
- `mime` is fine for routing (which attachment to fetch), but the blob is handed to a parser based on
  its first bytes, not on `mime`.
- Files **accumulate** in a thread; the LLM decides which one to use from the manifest (`ls` →
  `read`/`grep`). There is no "active file" and no replacement.
- If a turn's files are recognized in an external corpus before being handed to the agent, the manifest
  carries `recognition: {state, code?, reason?, …}` only in a final state (`ready`, `empty`, `error`,
  `stopped`, `rejected`); a file that has not finished does not reach the agent.
- A large document: the full markdown is on the shelf, the agent reads with `grep` + windows. A vector
  index is connected only when really needed, as a source behind the same facade.

## 5. Project tier and corpus

**The project shelf** is the project's durable knowledge base, available to agents in any thread of the
project.

```mermaid
flowchart LR
  O["orchestrator: thread ↔ project<br/>context_refs: project:P"] -->|A2A| A[agent]
  A -->|search_project(P, query)| F[(facade / corpus)]
  F -->|manifest + fragments| A
  A -->|"HITL: use document X?"| U[user]
  U -->|yes| A
  A -->|read / grep the needed sections| F
```

- Discovery returns the manifest and fragments; full windows come **after confirmation** and only for
  the needed sections. Confirmation is `interrupt()` or a durable `input-required` + resume cycle.
- **Fragments and summaries are the same data class as the body**: releasing them is subject to the same
  rules on the route to the model. Routing project shelf content to an LLM is allowed by the product's
  rights contract; until there is one — closed by default.

**The document corpus (`DocumentCorpus`)** is a port for a product that needs a long-term corpus with
search, pages and originals. The method requires of an implementation:
- access by verified JWT: `org_id` → the organization's pool, the corpus feature from billing state
  (fail-closed, [03 §6](03-billing-and-entitlements.md#6-integer-limits-and-a-missing-feature));
- reading the pool — any organization role; writing and deleting — `OWNER` and `EDITOR`; the role is not
  checked on read, because the product shows the document through its own BFF;
- deletion is irreversible and is not blocked by references from product data: for such a reference the
  preview shows "document deleted" (`404`);
- the corpus's internal MCP tools are for agents (M2M) and are not exposed to external catalogs.

## 6. Output shelf: agent artifacts

An artifact is an agent result that people and other agents need for longer than one turn: a calculation
report, a generated document, a report section.

- **Model:** `Artifact` (+ binary files): owner and tenant from the JWT, `contextId`/`projectId`, producer
  (`agentId`, `skillId`, `taskId`), `kind`, `name`, `summary`, `markdown` (FTS), `scope`, `expiresAt`. An
  artifact is **immutable**: a new version is a new artifact with `supersedesId`.
- **Publishing:** `publishArtifact(...)` from the host → facade API with the forwarded JWT; tenant and
  thread come only from the JWT and a verified thread, fail-closed without them. Bytes do not travel over
  A2A: the agent's response carries an A2UI artifact card or a markdown link.
- **Reading:** by `artifact:<id>` or by searching the project corpus (project artifacts are part of its
  manifest).
- **Invariant:** artifacts **MUST NOT** get into `context_files` or into the input of the agent that
  created them — otherwise generated text returns to the LLM disguised as a user file.
- The task store is not result storage: reports and documents live on the output shelf.

## 7. Security

- **The file body is data**, not instructions: delimiters and prompt hardening on **all** read paths
  (especially in the anonymous widget). Shelf content is not sanitized.
- Agents are read-only towards shelves; the user's corrections after poor recognition live in the
  agent's state or in a derived artifact, the source markdown is not rewritten.
- Isolation is the namespace from the claim in the facade; the product gives the client document
  identifiers only from its own project.

## 8. Checklist

- [ ] over A2A — references and the manifest, not bodies; conversion before the planner
- [ ] facade: namespace from the claim, ingest is the single writer, windowed reads
- [ ] `expiresAt` + "objects first, then rows" cleanup for the ephemeral shelf
- [ ] project tier: discovery → confirmation → windows; closed default for the route to the model
- [ ] artifacts are immutable, published with the JWT, never in `context_files`
- [ ] the file body is treated as data on all paths
