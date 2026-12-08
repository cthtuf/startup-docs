"""`spec-check matrix`: REQ → norm records → tests → e2e cases, for one service (decision J: `verified_by` is built,
not written).

A record belongs to a REQ through its structured `basis` (`req:`). Its tests are the service's test labels; its
e2e cases are the cases whose `covers` names the record (`<product>/<domain>/<id>`) — a case that names the REQ
itself counts for the REQ directly. A REQ is verified when at least one test (not a deviation test: that one
fails on purpose) or one e2e case reaches it. An active REQ with an empty row is «not verified».
"""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from .ac import scan_repo
from .basis import parse_basis
from .model import Record
from .service import DomainContext, Service


@dataclass
class RecordRow:
    ref: str
    kind: str
    status: str
    in_scope: bool
    tests: list[dict[str, str]] = field(default_factory=list)
    e2e: list[str] = field(default_factory=list)


@dataclass
class Row:
    req: str
    status: str
    title: str
    records: list[RecordRow] = field(default_factory=list)
    e2e: list[str] = field(default_factory=list)

    @property
    def verified(self) -> bool:
        return bool(self.e2e) or any(r.e2e or any(t["kind"] != "deviation" for t in r.tests) for r in self.records)


@dataclass
class Matrix:
    product: str
    service: str
    docs_repo: str
    docs_sha: str
    rows: list[Row]
    unlinked: list[RecordRow]  # records whose basis cites no REQ

    def to_json(self) -> dict[str, Any]:
        return {
            "product": self.product, "service": self.service, "docs": {"repo": self.docs_repo, "sha": self.docs_sha},
            "rows": [{**asdict(r), "verified": r.verified} for r in self.rows],
            "unlinked": [asdict(r) for r in self.unlinked],
            "not_verified": [r.req for r in self.rows if r.status == "active" and not r.verified],
        }


def e2e_cases(roots: list[Path]) -> dict[str, list[str]]:
    """case id → covers, from e2e/cases/*.yaml of every root."""
    out: dict[str, list[str]] = {}
    for root in roots:
        for cid, (_, covers) in scan_repo(root).cases.items():
            out.setdefault(cid, list(covers))
    return out


def _record_row(ctx: DomainContext, rec: Record, cases: dict[str, list[str]]) -> RecordRow:
    ref = ctx.norm.ref(rec.id)
    tests = [{"ref": m.ref, "kind": m.kind} for m in ctx.marks if m.id == rec.id]
    return RecordRow(ref, rec.kind, rec.status, rec.id not in ctx.excluded(), tests, sorted(c for c, cov in cases.items() if ref in cov))


def build(service: Service, e2e_roots: list[Path] | None = None, domain: str | None = None) -> Matrix:
    b = service.binding
    cases = e2e_cases([b.root, *(e2e_roots or [])])
    reqs = {rid: r for (prod, rid), r in service.docs.load_requirements().items() if prod == b.product}
    all_reqs = service.docs.load_requirements()
    rows: dict[str, Row] = {}

    def row(req_id: str) -> Row:
        if req_id not in rows:
            r = reqs.get(req_id) or all_reqs.get(("all", req_id))
            title = r.title if r else ""
            rows[req_id] = Row(req_id, (r.status or "unreadable") if r else "missing", title)
        return rows[req_id]

    for rid in reqs:
        row(rid)
    unlinked: list[RecordRow] = []
    for ctx in service.contexts:
        if domain and ctx.domain != domain:
            continue
        for rec in ctx.norm.records:
            if rec.status in ("superseded", "deprecated"):
                continue
            rr = _record_row(ctx, rec, cases)
            cited = [ref.target for ref in parse_basis(rec.basis)[0] if ref.kind == "req"]
            for req_id in dict.fromkeys(cited):
                row(req_id).records.append(rr)
            if not cited:
                unlinked.append(rr)
    for r in rows.values():
        r.e2e = sorted(c for c, cov in cases.items() if r.req in cov)
    if domain:  # a domain's view: only the REQs its records cite
        rows = {k: v for k, v in rows.items() if v.records}
    num = lambda s: int(s.split("-")[1]) if s.split("-")[-1].isdigit() else 0  # noqa: E731
    return Matrix(b.product, b.service, b.docs_repo, b.docs_sha, [rows[k] for k in sorted(rows, key=num)], unlinked)


def _cell(items: list[str]) -> str:
    return "<br>".join(items) or "—"


def markdown(m: Matrix) -> list[str]:
    lines = ["| REQ | Status | Records | Tests | E2E | Verified |", "|---|---|---|---|---|---|"]
    for r in m.rows:
        records = [f"`{x.ref}`" for x in r.records]
        tests = sorted({f"`{t['ref']}`" + ("" if t["kind"] == "definition" else f" ({t['kind']})") for x in r.records for t in x.tests})
        e2e = sorted({*r.e2e, *(c for x in r.records for c in x.e2e)})
        verdict = "yes" if r.verified else ("**not verified**" if r.status == "active" else "no")
        lines.append(f"| {r.req} | {r.status} | {_cell(records)} | {_cell(tests)} | {_cell(e2e)} | {verdict} |")
    if not m.rows:
        lines.append("| — | | | | | |")
    if m.unlinked:
        lines += ["", "Records whose basis cites no REQ: " + ", ".join(f"`{x.ref}`" for x in m.unlinked) + "."]
    return lines
