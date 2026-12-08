"""`spec-check basis`: every norm record has a structured basis that resolves in the docs repository."""

from __future__ import annotations

import re
from typing import Any

from .load import Docs
from .model import BASIS_KINDS, BasisRef, Finding, Record, Requirement

REQ_RE = re.compile(r"^REQ-\d+$")
PLAN_RE = re.compile(r"^([a-z0-9][a-z0-9-]*)#(\S.*)$")
URL_RE = re.compile(r"^https?://\S+$")

# Which REQ statuses a record of a given status may cite. None = any existing REQ.
ALLOWED_REQ_STATUS: dict[str, tuple[str, ...] | None] = {
    "proposed": ("proposed", "active"),
    "active": ("active",),
    "superseded": None,
    "deprecated": None,
}


def parse_basis(raw: Any) -> tuple[list[BasisRef], list[str]]:
    """Parse a `basis` value into references; the second list holds format errors."""
    if raw is None:
        return [], ["no basis"]
    if not isinstance(raw, list) or not raw:
        return [], ["basis must be a non-empty list of req:/plan:/decision: items"]
    refs, errors = [], []
    for i, item in enumerate(raw, 1):
        if not isinstance(item, dict):
            errors.append(f"basis item {i}: free text, expected one of req:/plan:/decision:")
            continue
        keys = [k for k in item if k in BASIS_KINDS]
        extra = [k for k in item if k not in BASIS_KINDS and k != "note"]
        if len(keys) != 1 or extra:
            errors.append(f"basis item {i}: exactly one of req:/plan:/decision: (plus optional note)")
            continue
        kind, value = keys[0], str(item[keys[0]]).strip()
        note = item.get("note")
        if kind == "req":
            if not REQ_RE.match(value):
                errors.append(f"basis item {i}: req '{value}' is not REQ-<n>")
                continue
            refs.append(BasisRef("req", value, note=note))
        elif kind == "plan":
            m = PLAN_RE.match(value)
            if not m:
                errors.append(f"basis item {i}: plan '{value}' is not <slug>#<section>")
                continue
            refs.append(BasisRef("plan", m.group(1), m.group(2), note=note))
        else:
            if not URL_RE.match(value):
                errors.append(f"basis item {i}: decision '{value}' is not an http(s) URL")
                continue
            refs.append(BasisRef("decision", value, note=note))
    return refs, errors


def resolve_req(record: Record, req_id: str, reqs: dict[tuple[str, str], Requirement]) -> Requirement | None:
    return reqs.get((record.product, req_id)) or reqs.get(("all", req_id))


def check_record(
    docs: Docs, record: Record, reqs: dict[tuple[str, str], Requirement], plans: set[str]
) -> list[Finding]:
    path = docs.rel(record.path)
    refs, errors = parse_basis(record.basis)
    findings = [Finding(path, record.id, e) for e in errors]
    allowed = ALLOWED_REQ_STATUS[record.status]
    for ref in refs:
        if ref.kind == "req":
            req = resolve_req(record, ref.target, reqs)
            if req is None:
                findings.append(Finding(path, record.id, f"{ref.target} is not in requirements/{record.product}/ or requirements/all/"))
            elif allowed is not None and req.status not in allowed:
                findings.append(
                    Finding(path, record.id, f"{record.status} record cites {ref.target} with status '{req.status}' (needs {' or '.join(allowed)})")
                )
        elif ref.kind == "plan" and ref.target not in plans:
            findings.append(Finding(path, record.id, f"plan '{ref.target}' is not in plans/"))
    return findings


def run(docs: Docs, product: str | None = None) -> list[Finding]:
    spec, findings = docs.load_spec(product)
    reqs = docs.load_requirements()
    plans = docs.plan_slugs()
    for record in spec.records:
        findings.extend(check_record(docs, record, reqs, plans))
    return findings
