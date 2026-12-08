"""Profile `access` (spec/profiles/access.md): norm checks, the service binding, the MAP sections, impact.

Norm (docs): access rules and the stated default (records), subjects and resources (vocabularies). Rules are
order-free: no two active rules overlap with opposite effects, and what no active rule allows is denied — the
default record says so explicitly.
Binding (service, `domains.access` of spec-binding.yaml): per rule `enforced_by` (enforcement points that cannot
carry a label) and `deviations`. Labels: `@access("<id>")` on the enforcing code, `@pytest.mark.access("<id>",
kind=...)` on tests, `spec: access/<id>` tags.
"""

from __future__ import annotations

import re
from typing import TYPE_CHECKING, Any

from ..model import Finding, Record

if TYPE_CHECKING:
    from ..load import Docs
    from ..norm import DomainNorm
    from ..service import DomainContext

NAME = "access"
DECORATORS = ("access",)
MARKERS = {"access": "rule"}  # the marker also labels the default record
EFFECTS = ("allow", "deny")
#: Test kinds: `definition` (default) — asserts the record's own effect; `allow` / `deny` — asserts that outcome
#: for a case of the record (a counterexample of an allow rule is a `deny` test); `deviation` — as in calc.
KINDS = ("definition", *EFFECTS, "deviation")
BLOCK_KEYS = {"rules", "exclude", "watch"}
RULE_KEYS = {"enforced_by", "deviations"}
DEVIATION_KEYS = {"task", "note"}
URL = re.compile(r"^https?://\S+$")
BINDING = "spec-binding.yaml"
DEFAULT_FILE = "default.yaml"


def _text(value: Any) -> str:
    return str(value).strip() if isinstance(value, str | int | float) and not isinstance(value, bool) else ""


def _strings(value: Any) -> list[str] | None:
    """A list of non-empty strings, or None when the value is something else."""
    if isinstance(value, list) and all(isinstance(v, str) and v.strip() for v in value):
        return [v.strip() for v in value]
    return None


def _scalar(value: Any) -> str | None:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str | int | float):
        return str(value)
    return None


def conditions(rec: Record) -> dict[str, set[str]] | None:
    """`conditions` as attribute → allowed values; {} when absent; None when malformed."""
    raw = rec.data.get("conditions")
    if raw is None:
        return {}
    if not isinstance(raw, dict) or not raw:
        return None
    out: dict[str, set[str]] = {}
    for key, value in raw.items():
        values = value if isinstance(value, list) else [value]
        found = [_scalar(v) for v in values]
        if not values or any(v is None for v in found):
            return None
        out[str(key)] = {v for v in found if v is not None}
    return out


def overlap(a: dict[str, set[str]], b: dict[str, set[str]]) -> bool:
    """Some request satisfies both: no attribute both constrain to disjoint values. A missing attribute is open."""
    return all(a[k] & b[k] for k in a.keys() & b.keys())


def triple(rec: Record) -> tuple[str, str, str]:
    return _text(rec.data.get("subject")), _text(rec.data.get("action")), _text(rec.data.get("resource"))


def _cond_text(rec: Record) -> str:
    conds = conditions(rec) or {}
    return "; ".join(f"{k} = {' or '.join(sorted(v))}" for k, v in conds.items()) or "—"


# --- Norm (docs side) -----------------------------------------------------------------------------------------


def conflicts(rules: list[Record]) -> list[tuple[Record, Record]]:
    """Pairs of active rules with the same subject, action and resource, opposite effects and overlapping conditions."""
    active = [r for r in rules if r.status == "active" and r.data.get("effect") in EFFECTS]
    found = []
    for i, a in enumerate(active):
        for b in active[i + 1:]:
            if triple(a) != triple(b) or a.data["effect"] == b.data["effect"]:
                continue
            ca, cb = conditions(a), conditions(b)
            if ca is not None and cb is not None and overlap(ca, cb):
                found.append((a, b))
    return found


def check_norm(docs: Docs, norm: DomainNorm) -> list[Finding]:
    rules, defaults = norm.of_kind("rule"), norm.of_kind("default")
    subjects = {s.id for s in norm.vocabulary("subject")}
    resources = {r.id: r for r in norm.vocabulary("resource")}
    findings: list[Finding] = []

    def add(rec: Any, msg: str) -> None:
        findings.append(Finding(docs.rel(rec.path), rec.id, msg))

    for v in norm.vocabularies:
        if not _text(v.data.get("name")):
            add(v, "no name")
        if v.kind == "resource" and "actions" in v.data and not _strings(v.data.get("actions")):
            add(v, "actions must be a non-empty list of action names")
    for rec in [*rules, *defaults]:
        if not _text(rec.data.get("statement")):
            add(rec, "no statement")
        if rec.data.get("effect") not in EFFECTS:
            add(rec, "effect must be allow or deny")
        for key in ("examples", "counterexamples"):
            if key in rec.data and _strings(rec.data.get(key)) is None:
                add(rec, f"{key} must be a list of strings")
    for r in rules:
        subject, action, resource = triple(r)
        for key, value in (("subject", subject), ("action", action), ("resource", resource)):
            if not value:
                add(r, f"no {key}")
        if subject and subject not in subjects:
            add(r, f"subject '{subject}' is not in subjects.yaml")
        if resource and resource not in resources:
            add(r, f"resource '{resource}' is not in resources.yaml")
        elif resource and action:
            actions = _strings(resources[resource].data.get("actions"))
            if actions is not None and action not in actions:
                add(r, f"action '{action}' is not an action of resource '{resource}'")
        if conditions(r) is None:
            add(r, "conditions must map attributes to a value or a non-empty list of values")
    for a, b in conflicts(rules):
        add(b, f"conflicts with '{a.id}': same subject, action and resource, opposite effects, overlapping conditions")
    active_defaults = [d for d in defaults if d.status == "active"]
    where = docs.rel(norm.root / DEFAULT_FILE)
    if not active_defaults and (rules or defaults):
        findings.append(Finding(where, None, "deny-by-default is not stated: an active record with effect: deny is required"))
    if len(active_defaults) > 1:
        findings.append(Finding(where, None, f"one active default only, found {', '.join(d.id for d in active_defaults)}"))
    for d in active_defaults:
        if d.data.get("effect") == "allow":
            add(d, "the default must be deny: allow what a rule names, deny the rest")
    return findings


# --- Binding (service side) -----------------------------------------------------------------------------------


def _entries(ctx: DomainContext) -> dict[str, Any]:
    raw = ctx.block.get("rules") or {}
    return {str(k): (v or {}) for k, v in raw.items()} if isinstance(raw, dict) else {}


def rbind(ctx: DomainContext, rid: str) -> dict[str, Any]:
    entry = _entries(ctx).get(rid, {})
    return entry if isinstance(entry, dict) else {}


def deviations(ctx: DomainContext, rid: str) -> list[dict[str, Any]]:
    devs = rbind(ctx, rid).get("deviations") or []
    return [d for d in devs if isinstance(d, dict)] if isinstance(devs, list) else []


def enforced_by(ctx: DomainContext, rid: str) -> list[str]:
    return _strings(rbind(ctx, rid).get("enforced_by")) or []


def _where(ctx: DomainContext, path: str) -> str:
    return f"{BINDING}:domains.{ctx.domain}.{path}"


def _stale(rec: Record) -> str:
    nxt = rec.data.get("superseded_by")
    return f"'{rec.id}' is {rec.status}" + (f": move the label to '{nxt}'" if nxt else "")


def check_block(ctx: DomainContext) -> list[Finding]:
    f: list[Finding] = []
    norm = ctx.norm
    f += [Finding(_where(ctx, k), None, "unknown key") for k in ctx.block if k not in BLOCK_KEYS]
    raw = ctx.block.get("rules")
    if raw is not None and not isinstance(raw, dict):
        f.append(Finding(_where(ctx, "rules"), None, "must map record ids to their binding"))
    for rid, entry in _entries(ctx).items():
        where = _where(ctx, f"rules.{rid}")
        rec = norm.record(rid)
        if rec is None:
            f.append(Finding(where, None, f"no record '{rid}' in spec/{norm.product}/{norm.name}/"))
        elif rec.status in ("superseded", "deprecated"):
            f.append(Finding(where, None, _stale(rec)))
        if not isinstance(entry, dict):
            f.append(Finding(where, None, "must be a mapping"))
            continue
        f += [Finding(where, None, f"unknown key '{k}'") for k in entry if k not in RULE_KEYS]
        if "enforced_by" in entry:
            points = _strings(entry.get("enforced_by"))
            if points is None:
                f.append(Finding(where, None, "enforced_by must be a list of '<path>[::<name>]'"))
            for p in points or []:
                if not (ctx.root / p.partition("::")[0]).exists():
                    f.append(Finding(where, None, f"enforced_by: '{p.partition('::')[0]}' does not exist"))
        devs = entry.get("deviations")
        if devs is not None and not isinstance(devs, list):
            f.append(Finding(where, None, "deviations must be a list"))
        for i, d in enumerate(devs if isinstance(devs, list) else [], 1):
            if not isinstance(d, dict) or set(d) - DEVIATION_KEYS:
                f.append(Finding(where, None, f"deviation {i}: only task and note"))
                continue
            if not URL.match(str(d.get("task") or "")):
                f.append(Finding(where, None, f"deviation {i}: task must be the http(s) link of the task"))
            if not _text(d.get("note")):
                f.append(Finding(where, None, f"deviation {i}: no note"))
    for key in ("exclude", "watch"):
        v = ctx.block.get(key)
        if v is not None and not (isinstance(v, list) and all(isinstance(x, str) for x in v)):
            f.append(Finding(_where(ctx, key), None, "must be a list of strings"))
    f += [Finding(_where(ctx, "exclude"), None, f"no record '{rid}'") for rid in sorted(ctx.excluded()) if norm.record(rid) is None]
    return f


def _labels(ctx: DomainContext) -> list[Finding]:
    f = []
    where = f"spec/{ctx.norm.product}/{ctx.domain}/"
    for label in ctx.labels:
        rec = ctx.norm.record(label.id)
        if rec is None:
            f.append(Finding(label.ref, None, f"label of '{label.id}', which is not in {where}"))
        elif rec.status in ("superseded", "deprecated"):
            f.append(Finding(label.ref, None, _stale(rec)))
        if label.on:
            f.append(Finding(label.ref, None, "an access label takes no on="))
    for m in ctx.marks:
        rec = ctx.norm.record(m.id)
        if rec is None:
            f.append(Finding(m.ref, None, f"test label: no record '{m.id}' in {where}"))
        elif rec.status in ("superseded", "deprecated"):
            f.append(Finding(m.ref, None, _stale(rec)))
        if m.kind not in KINDS:
            f.append(Finding(m.ref, None, f"test kind '{m.kind}' is not one of {', '.join(KINDS)}"))
    return f


def _in_scope(ctx: DomainContext) -> list[Record]:
    return [r for r in ctx.norm.records if ctx.in_scope(r)]


def _enforced(ctx: DomainContext) -> list[Finding]:
    return [Finding(ctx.norm.ref(r.id), None, "no enforcement point: no labelled code, no enforced_by and no deviation")
            for r in _in_scope(ctx) if not ctx.labels_of(r.id) and not enforced_by(ctx, r.id) and not deviations(ctx, r.id)]


def _effect_tests(ctx: DomainContext, rid: str) -> list[Any]:
    return [m for m in ctx.marks_of(rid) if m.kind in KINDS and m.kind != "deviation"]


def _tests(ctx: DomainContext) -> list[Finding]:
    """Every active record in scope has an allow or deny test; a deviated one may have only its deviation test."""
    return [Finding(ctx.norm.ref(r.id), None, f"{r.kind} '{r.id}': no allow or deny test")
            for r in _in_scope(ctx) if not _effect_tests(ctx, r.id) and not ctx.marks_of(r.id, "deviation")]


def _deviations(ctx: DomainContext) -> list[Finding]:
    f = []
    for r in ctx.norm.records:
        tests = ctx.marks_of(r.id, "deviation")
        covered = {m.xfail for m in tests}
        devs = deviations(ctx, r.id)
        f += [Finding(_where(ctx, f"rules.{r.id}"), None,
                      f"deviation {d.get('task')} has no test of kind 'deviation' with a strict xfail (raises=AssertionError) and this task as reason")
              for d in devs if d.get("task") not in covered]
        tasks = {d.get("task") for d in devs}
        f += [Finding(m.ref, None, f"deviation test of '{r.id}' without a strict xfail whose reason is a task from its deviations")
              for m in tests if m.xfail not in tasks]
    return f


def check(ctx: DomainContext) -> list[Finding]:
    return check_block(ctx) + _labels(ctx) + _enforced(ctx) + _tests(ctx) + _deviations(ctx)


# --- MAP sections ----------------------------------------------------------------------------------------------


def _table(head: list[str], rows: list[list[str]]) -> list[str]:
    return ["| " + " | ".join(head) + " |", "|" + "---|" * len(head), *("| " + " | ".join(r) + " |" for r in rows)]


def _cellsafe(text: Any) -> str:
    return " ".join(str(text).split()).replace("|", "\\|")


def _points(ctx: DomainContext, rid: str) -> str:
    refs = [f"`{m.ref}`" for m in ctx.labels_of(rid)] + [f"`{p}`" for p in enforced_by(ctx, rid)]
    return "<br>".join(refs) or "—"


def _tested(ctx: DomainContext, rec: Record) -> str:
    if not ctx.in_scope(rec):
        return "—"
    kinds = sorted({rec.data.get("effect") if m.kind == "definition" else m.kind for m in _effect_tests(ctx, rec.id)} - {None})
    return ", ".join(kinds) or ("deviation only" if ctx.marks_of(rec.id, "deviation") else "no")


def _rules(ctx: DomainContext) -> list[str]:
    rows = []
    for r in ctx.norm.of_kind("rule"):
        subject, action, resource = triple(r)
        rows.append([f"`{r.id}`", _cellsafe(subject), _cellsafe(action), _cellsafe(resource), str(r.data.get("effect", "")),
                     _cellsafe(_cond_text(r)), r.status, _points(ctx, r.id), _tested(ctx, r)])
    return _table(["ID", "Subject", "Action", "Resource", "Effect", "Conditions", "Status", "Enforced at", "Tests"], rows)


def _grid(ctx: DomainContext) -> list[str]:
    """Subject × (resource, action): the active rules that decide each cell; an empty cell is the default."""
    rules = [r for r in ctx.norm.of_kind("rule") if r.status == "active"]
    columns: list[tuple[str, str]] = []
    for res in ctx.norm.vocabulary("resource"):
        for action in _strings(res.data.get("actions")) or sorted({triple(r)[1] for r in rules if triple(r)[2] == res.id}):
            columns.append((res.id, action))
    names = {s.id: s.data.get("name", s.id) for s in ctx.norm.vocabulary("subject")}
    rows = []
    for sid, name in names.items():
        cells = []
        for res, action in columns:
            hits = [r for r in rules if triple(r) == (sid, action, res)]
            cells.append("<br>".join(f"{r.data.get('effect')} `{r.id}`" + ("" if not conditions(r) else " (if)") for r in hits) or "default")
        rows.append([_cellsafe(name), *cells])
    head = ["Subject", *(f"{res} · {action}" for res, action in columns)]
    legend = "«(if)» — the rule holds under its conditions only (see «Rules»); outside them the default applies."
    return [*_table(head, rows), "", legend]


def _default(ctx: DomainContext) -> list[str]:
    defaults = ctx.norm.of_kind("default")
    if not defaults:
        return ["Not stated."]
    rows = [[f"`{d.id}`", str(d.data.get("effect", "")), _cellsafe(d.data.get("statement", "")), d.status, _points(ctx, d.id), _tested(ctx, d)]
            for d in defaults]
    return _table(["ID", "Effect", "Statement", "Status", "Enforced at", "Tests"], rows)


def _deviation_test(ctx: DomainContext, rid: str, d: dict[str, Any]) -> str:
    names = [m.test for m in ctx.marks_of(rid, "deviation") if m.xfail == d.get("task") and m.test]
    return "<br>".join(f"`{n}`" for n in names) or "none"


def _deviation_rows(ctx: DomainContext) -> list[str]:
    rows = [[f"`{r.id}`", _cellsafe(d.get("note", "")), f"[task]({d.get('task')})", _deviation_test(ctx, r.id, d)]
            for r in ctx.norm.records for d in deviations(ctx, r.id)]
    return _table(["Record", "What differs", "Task", "Test"], rows) if rows else ["No deviations."]


def map_sections(ctx: DomainContext) -> list[tuple[str, list[str]]]:
    return [("Default", _default(ctx)), ("Rules", _rules(ctx)), ("Subject × resource", _grid(ctx)),
            ("Deviations", _deviation_rows(ctx))]


# --- Impact -----------------------------------------------------------------------------------------------------


def impact_lines(ctx: DomainContext, touched: dict[str, list[str]]) -> list[str]:
    """The domain's part of the impact report: touched records, the rules deciding the same (resource, action), tests."""
    direct = sorted(k for k in touched if ctx.norm.record(k) is not None)
    unknown = sorted(k for k in touched if ctx.norm.record(k) is None)
    pairs = {triple(r)[1:] for k in direct if (r := ctx.norm.record(k)) is not None and r.kind == "rule"}
    same = sorted(r.id for r in ctx.norm.of_kind("rule") if r.status == "active" and triple(r)[1:] in pairs and r.id not in direct)

    def line(key: str, refs: list[str]) -> list[str]:
        rec = ctx.norm.record(key)
        what = "not in the norm"
        if rec is not None:
            s, a, res = triple(rec)
            what = f"{rec.data.get('effect')} {s} {a} {res}" if rec.kind == "rule" else f"default: {rec.data.get('effect')}"
        out = [f"- `{ctx.norm.ref(key)}` — {what}" + (f": {', '.join(f'`{r}`' for r in refs)}" if refs else "")]
        return out + [f"  - deviation: {_cellsafe(d.get('note', ''))} ({d.get('task')})" for d in deviations(ctx, key)]

    every = set(direct) | set(same)
    files = sorted({m.path for m in ctx.marks if m.id in every})
    untested = sorted(k for k in direct if (r := ctx.norm.record(k)) is not None and ctx.in_scope(r) and not _effect_tests(ctx, k))
    parts = [f"### {ctx.norm.product}/{ctx.domain}: touched rules", "",
             *([x for k in [*direct, *unknown] for x in line(k, touched[k])] or ["- none"]), ""]
    parts += ["### Rules on the same resource and action", "", *([x for k in same for x in line(k, [])] or ["- none"]), ""]
    tests = [f"- `{p}`" for p in files] or (["- no labelled tests for these rules"] if every else ["- none"])
    parts += ["### Tests", "", *tests, *(f"- without an allow or deny test: `{k}`" for k in untested), ""]
    return parts
