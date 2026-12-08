# Ecosystem — versions of the method's architecture

The architecture canon that products are built on. Each version is a self-contained snapshot or a delta
to one; you can read it without consulting its neighbours.

| Version | Kind | State | What's inside |
|---|---|---|---|
| **[v1](v1/)** | full snapshot | **frozen** | Thin UI + orchestrator + independent A2A agents on a shared platform: identity, per-product organization billing, contours, state only in Postgres, MCP surfaces, locale |

Reading order: [v1/00-overview](v1/00-overview.md) → [v1/01-architecture](v1/01-architecture.md) →
topic documents 02–11 for the seams you touch.

## Versioning rule

1. **`v1` is the frozen canon of the method.** In-place edits are limited to typos, broken links and
   `> SUPERSEDED (date): … → <where>` pointers. Any new decision or clarification goes into a new version.
2. **The canon changes through a new delta version** `v1.1/`, `v1.2/`… A delta does not copy the base: it
   holds a `README.md` (gist, status, what changes), a `CHANGELOG.md` (differences from the previous
   version and decisions) and topic documents numbered from `01`. Base models are read in `v1`; the delta
   describes only the changes.
3. **One open delta.** While a delta is open, new canon is written into it. A closed delta is frozen by
   the same rules as `v1`. When many deltas accumulate, they are consolidated into the next full
   snapshot (`v2`), and the earlier ones are marked historical.
4. **An axis is a topic outside the migration order.** If a topic evolves in parallel with the mainline
   and requires no migration (for example, distribution or inference), it can be run as a separate axis
   with its own number. What gets implemented in the axis moves to the mainline; the axis keeps the intent.
5. **A fork adds its own versions on top.** Company docs may open their own delta (for example, `v1.1/`
   with their contours, providers and product names) or an axis. The template does not write into those
   numbers: the next method version after `v1` is released in the template stating explicitly which
   version it counts from, and the fork decides during sync how to place it relative to its own deltas.
6. **A product fork does not edit ecosystem.** Product decisions live in the product fork's `plans/` and
   `products/<product>/`.

## Notation

- **MUST / MUST NOT / SHOULD / SHOULD NOT / MAY** — requirement levels per RFC 2119. Anything unmarked
  is explanation.
- `> DECISION:` — a recorded architectural decision of the method.
- `> OPEN:` — a question the method deliberately leaves to the implementation or to the next version.
- `> SUPERSEDED (date): … → …` — the snapshot's statement no longer holds; the arrow points to where the
  current one lives.
- `<org>`, `<product>`, `<owner>`, `<schemas-host>` — placeholders a fork replaces with its own values in
  configuration, not by editing the canon.
- **Port** — an interface the method requires; **reference implementation** — the provider the method
  has been verified on. Swapping a provider means a new port adapter, not a contract change.
