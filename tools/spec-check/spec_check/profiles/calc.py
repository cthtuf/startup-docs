"""Profile `calc` (spec/profiles/calc.md): norm checks, the service binding, the MAP sections, impact.

Norm (docs): principles and quantities (records), surfaces and stages (vocabularies).
Binding (service, `domains.calc` of spec-binding.yaml): params, variants, deviations, `tests: todo`, the
surfaces' code, the probe registry and the golden file. Labels: `@calc("<id>")` on code,
`@pytest.mark.calc("<id>", kind=...)` / `@pytest.mark.principle("<id>")` on tests, `spec: calc/<id>` tags.
"""

from __future__ import annotations

import ast
import re
from datetime import timedelta
from collections import Counter, defaultdict
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

from ..labels import KINDS, Label, parse
from ..model import Finding, Record
from . import calc_golden as golden

if TYPE_CHECKING:
    from ..load import Docs
    from ..norm import DomainNorm
    from ..service import DomainContext

NAME = "calc"
DECORATORS = ("calc",)
MARKERS = {"calc": "quantity", "principle": "principle"}
BLOCK_KEYS = {"probes", "golden", "watch", "exclude", "surfaces", "principles", "quantities"}
QUANTITY_KEYS = {"params", "variants", "deviations", "tests"}
PRINCIPLE_KEYS = {"tests"}
SURFACE_KEYS = {"code"}
DEVIATION_KEYS = {"task", "note", "awaits"}
GOLDEN_KEYS = {"file", "test", "update_env", "database_env", "args"}
URL = re.compile(r"^https?://\S+$")
PARAM = re.compile(r"^[A-Za-z_][\w.]*:[A-Za-z_][\w.]*$")
BINDING = "spec-binding.yaml"


# --- Norm (docs side) -----------------------------------------------------------------------------------------


def _list(value: Any) -> list[str]:
    return [str(v) for v in value] if isinstance(value, list) else []


def stage_order(norm: DomainNorm) -> dict[str, int]:
    return {s.id: n for n, s in enumerate(norm.vocabulary("stage"))}


def dependents(quantities: list[Record], keys: set[str]) -> set[str]:
    """Quantities that depend on `keys` directly or through others. A key itself is in the answer only when it
    depends on itself: a cycle."""
    found: set[str] = set()
    frontier = set(keys)
    while frontier:
        frontier = {q.id for q in quantities if frontier & set(_list(q.data.get("depends_on")))} - found
        found |= frontier
    return found


def check_norm(docs: Docs, norm: DomainNorm) -> list[Finding]:
    quantities, principles = norm.of_kind("quantity"), norm.of_kind("principle")
    q_by_id = {q.id: q for q in quantities}
    p_by_id = {p.id: p for p in principles}
    surfaces = {s.id for s in norm.vocabulary("surface")}
    order = stage_order(norm)
    findings: list[Finding] = []

    def add(rec: Record | Any, msg: str) -> None:
        findings.append(Finding(docs.rel(rec.path), rec.id, msg))

    for v in norm.vocabularies:
        if not str(v.data.get("name") or "").strip():
            add(v, "no name")
    for p in principles:
        if not str(p.data.get("statement") or "").strip():
            add(p, "no statement")
    for q in quantities:
        for key in ("name", "unit", "definition"):
            if not str(q.data.get(key) or "").strip():
                add(q, f"no {key}")
        stage = q.data.get("stage")
        if stage is None and q.status == "active":
            add(q, "an active quantity needs a stage")
        elif stage is not None and stage not in order:
            add(q, f"stage '{stage}' is not in stages.yaml")
        for field_, known in (("depends_on", set(q_by_id) - {q.id}), ("principles", set(p_by_id)), ("shown_on", surfaces)):
            for ref in _list(q.data.get(field_)):
                if ref not in known:
                    add(q, f"{field_}: no such '{ref}'")
        if q.status == "active":
            for ref in _list(q.data.get("depends_on")):
                if ref in q_by_id and q_by_id[ref].status != "active":
                    add(q, f"depends_on: '{ref}' is {q_by_id[ref].status}, an active quantity depends on active ones only")
            for ref in _list(q.data.get("principles")):
                if ref in p_by_id and p_by_id[ref].status != "active":
                    add(q, f"principles: '{ref}' is {p_by_id[ref].status}")
        for dep in _list(q.data.get("depends_on")):
            d = q_by_id.get(dep)
            if d is None or stage not in order or d.data.get("stage") not in order:
                continue
            if order[d.data["stage"]] > order[stage]:
                add(q, f"stage '{stage}' depends on the later stage '{d.data['stage']}' ('{dep}'): stages.yaml order")
    for key in sorted(k for k in q_by_id if k in dependents(quantities, {k})):
        add(q_by_id[key], "depends on itself through depends_on")
    return findings


# --- Probe registry (service side) ----------------------------------------------------------------------------


@dataclass(frozen=True)
class Probe:
    """A registry entry for a (quantity, surface) pair: probe `name`, or «no probe» with a `reason`.

    `breaks` — principles the probe currently breaks, with the deviation task. Empty `surface` — the value by
    definition (`reference`)."""

    quantity: str
    surface: str
    name: str | None = None
    breaks: tuple[tuple[str, str], ...] = ()
    reason: str | None = None


def _strs(nodes: list[ast.expr]) -> tuple[str, ...]:
    return tuple(n.value for n in nodes if isinstance(n, ast.Constant) and isinstance(n.value, str))


def _named(node: ast.expr, name: str) -> ast.Call | None:
    ok = isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == name
    return node if ok and isinstance(node, ast.Call) else None


def _breaks(call: ast.Call) -> tuple[tuple[str, str], ...]:
    value = next((k.value for k in call.keywords if k.arg == "breaks"), None)
    if not isinstance(value, ast.Dict):
        return ()
    keys = _strs([k for k in value.keys if k is not None])
    return tuple(zip(keys, _strs(value.values), strict=False))


def _assigned(node: ast.stmt) -> tuple[ast.expr | None, ast.expr | None]:
    if isinstance(node, ast.AnnAssign):
        return node.target, node.value
    if isinstance(node, ast.Assign) and len(node.targets) == 1:
        return node.targets[0], node.value
    return None, None


def _constants(tree: ast.Module) -> dict[str, str]:
    found = {}
    for target, value in map(_assigned, tree.body):
        if isinstance(target, ast.Name) and isinstance(value, ast.Constant) and isinstance(value.value, str):
            found[target.id] = value.value
    return found


def _probes_of(node: ast.stmt, constants: dict[str, str]) -> list[Probe]:
    out = []
    if isinstance(node, ast.FunctionDef):
        for decorator in node.decorator_list:
            if (call := _named(decorator, "probe")) and len(pair := _strs(call.args[:2])) == 2:
                out.append(Probe(pair[0], pair[1], node.name, _breaks(call)))
            if (call := _named(decorator, "reference")) and (key := _strs(call.args[:1])):
                out.append(Probe(key[0], "", node.name))
    elif isinstance(node, ast.Expr) and (call := _named(node.value, "no_probe")):
        pair = _strs(call.args[:2])
        if len(pair) == 2:
            arg = call.args[2] if len(call.args) > 2 else None
            reason = constants.get(arg.id, "") if isinstance(arg, ast.Name) else (arg.value if isinstance(arg, ast.Constant) and isinstance(arg.value, str) else "")
            out.append(Probe(pair[0], pair[1], reason=reason))
    return out


def probes(ctx: DomainContext) -> list[Probe]:
    rel = ctx.block.get("probes")
    if not rel or not (ctx.root / rel).is_file():
        return []
    tree = parse(ctx.root / rel)
    if tree is None:
        return []
    constants = _constants(tree)
    return [p for node in tree.body for p in _probes_of(node, constants)]


# --- Params: `module.path:Name[.field]`, resolved statically -----------------------------------------------------

_SAFE_OPS = {ast.Add: lambda a, b: a + b, ast.Sub: lambda a, b: a - b, ast.Mult: lambda a, b: a * b,
             ast.Div: lambda a, b: a / b, ast.FloorDiv: lambda a, b: a // b, ast.Pow: lambda a, b: a**b}
_MISSING = object()
_UNKNOWN = None  # found, but not a literal


def _module_file(root: Path, module: str) -> Path | None:
    base = root.joinpath(*module.split("."))
    for cand in (base.with_suffix(".py"), base / "__init__.py"):
        if cand.is_file():
            return cand
    return None


def _import_source(module: str, is_package: bool, node: ast.ImportFrom) -> str:
    if not node.level:
        return node.module or ""
    pkg = module if is_package else module.rpartition(".")[0]
    for _ in range(node.level - 1):
        pkg = pkg.rpartition(".")[0]
    return f"{pkg}.{node.module}" if node.module else pkg


class _Module:
    """Static reading of one module of the service: names, classes, re-exports; literal values only."""

    def __init__(self, root: Path, module: str, depth: int = 0) -> None:
        self.root, self.module, self.depth = root, module, depth
        self.path = _module_file(root, module)
        self.tree = parse(self.path) if self.path else None

    def lookup(self, parts: list[str]) -> object:
        """_MISSING, or the static value of `parts` (None when it is not a literal)."""
        if self.tree is None or self.depth > 4:
            return _MISSING
        body: list[ast.stmt] = self.tree.body
        for i, part in enumerate(parts):
            last = i == len(parts) - 1
            nested = None
            for node in body:
                target, value = _assigned(node)
                if isinstance(target, ast.Name) and target.id == part:
                    return self.value(value) if last else _UNKNOWN
                if isinstance(node, ast.ClassDef) and node.name == part:
                    if last:
                        return _UNKNOWN
                    nested = node.body
                    break
                if isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef) and node.name == part:
                    return _UNKNOWN if last else _MISSING
                if i == 0 and isinstance(node, ast.ImportFrom):
                    alias = next((a for a in node.names if (a.asname or a.name) == part), None)
                    if alias is not None and self.path is not None:
                        src = _import_source(self.module, self.path.name == "__init__.py", node)
                        return _Module(self.root, src, self.depth + 1).lookup([alias.name, *parts[1:]])
            if nested is None:
                return _MISSING
            body = nested
        return _MISSING

    def _wrapper_default(self, call: ast.Call) -> object:
        """`helper(x, ...)` where the module's `def helper(default, ...)` returns `field(default=default, ...)`."""
        if not isinstance(call.func, ast.Name) or self.tree is None or not call.args:
            return _MISSING
        fn = next((n for n in self.tree.body if isinstance(n, ast.FunctionDef) and n.name == call.func.id), None)
        if fn is None or not fn.args.args:
            return _MISSING
        first = fn.args.args[0].arg
        for node in ast.walk(fn):
            if isinstance(node, ast.Return) and isinstance(node.value, ast.Call) and _callee(node.value) in ("field", "Field"):
                default = next((k.value for k in node.value.keywords if k.arg == "default"), None)
                if isinstance(default, ast.Name) and default.id == first:
                    return self.value(call.args[0])
        return _MISSING

    def value(self, node: ast.expr | None) -> object | None:
        if node is None:
            return None
        try:
            return ast.literal_eval(node)
        except (ValueError, TypeError, SyntaxError, MemoryError, RecursionError):
            pass
        if isinstance(node, ast.Name):
            found = self.lookup([node.id])
            return None if found is _MISSING else found
        if isinstance(node, ast.BinOp) and type(node.op) in _SAFE_OPS:
            a, b = self.value(node.left), self.value(node.right)
            if isinstance(a, int | float) and isinstance(b, int | float):
                try:
                    return _SAFE_OPS[type(node.op)](a, b)
                except (ArithmeticError, OverflowError):
                    return None
        if isinstance(node, ast.Attribute) and node.attr in ("days", "seconds"):
            base = self.value(node.value)
            return getattr(base, node.attr) if isinstance(base, timedelta) else None
        if isinstance(node, ast.Call):
            name = _callee(node)
            if name in ("field", "Field"):
                default = next((k.value for k in node.keywords if k.arg == "default"), node.args[0] if node.args else None)
                return self.value(default)
            if name == "timedelta" and not node.args:
                kw = {k.arg: self.value(k.value) for k in node.keywords if k.arg}
                if all(isinstance(v, int | float) for v in kw.values()):
                    return timedelta(**kw)  # type: ignore[arg-type]
            wrapped = self._wrapper_default(node)
            if wrapped is not _MISSING:
                return wrapped
        return None


def _callee(call: ast.Call) -> str | None:
    if isinstance(call.func, ast.Name):
        return call.func.id
    return call.func.attr if isinstance(call.func, ast.Attribute) else None


def param_value(root: Path, param: str) -> tuple[bool, object | None]:
    """(found, value) of `module.path:Name[.field]` in the service source, read statically (no import);
    the value only when it is a literal or simple arithmetic of literals and named constants."""
    if not PARAM.match(param):
        return False, None
    module, _, attr = param.partition(":")
    hit = _Module(root, module).lookup(attr.split("."))
    return (hit is not _MISSING), (None if hit is _MISSING else hit)


# --- The binding block ------------------------------------------------------------------------------------------


def _entries(ctx: DomainContext, key: str) -> dict[str, dict[str, Any]]:
    raw = ctx.block.get(key) or {}
    return {str(k): (v or {}) for k, v in raw.items()} if isinstance(raw, dict) else {}


def qbind(ctx: DomainContext, rid: str) -> dict[str, Any]:
    return _entries(ctx, "quantities").get(rid, {})


def deviations(ctx: DomainContext, rid: str) -> list[dict[str, Any]]:
    devs = qbind(ctx, rid).get("deviations") or []
    return [d for d in devs if isinstance(d, dict)] if isinstance(devs, list) else []


def todo(entry: dict[str, Any]) -> bool:
    return entry.get("tests") == "todo"


def _where(ctx: DomainContext, path: str) -> str:
    return f"{BINDING}:domains.{ctx.domain}.{path}"


def check_block(ctx: DomainContext) -> list[Finding]:
    f: list[Finding] = []
    norm = ctx.norm
    for k in ctx.block:
        if k not in BLOCK_KEYS:
            f.append(Finding(_where(ctx, k), None, "unknown key"))
    for key, kind, allowed in (("quantities", "quantity", QUANTITY_KEYS), ("principles", "principle", PRINCIPLE_KEYS)):
        raw = ctx.block.get(key)
        if raw is not None and not isinstance(raw, dict):
            f.append(Finding(_where(ctx, key), None, "must map record ids to their binding"))
            continue
        for rid, entry in _entries(ctx, key).items():
            rec = norm.record(rid)
            where = _where(ctx, f"{key}.{rid}")
            if rec is None or rec.kind != kind:
                f.append(Finding(where, None, f"no {kind} '{rid}' in spec/{norm.product}/{norm.name}/"))
            elif rec.status in ("superseded", "deprecated"):
                nxt = rec.data.get("superseded_by")
                f.append(Finding(where, None, f"'{rid}' is {rec.status}" + (f": bind '{nxt}' instead" if nxt else "")))
            if not isinstance(entry, dict):
                f.append(Finding(where, None, "must be a mapping"))
                continue
            for k in entry:
                if k not in allowed:
                    f.append(Finding(where, None, f"unknown key '{k}'"))
            if "tests" in entry and entry["tests"] != "todo":
                f.append(Finding(where, None, "tests: the only value is 'todo'"))
            devs = entry.get("deviations")
            if devs is not None and not isinstance(devs, list):
                f.append(Finding(where, None, "deviations must be a list"))
            for i, d in enumerate(devs or [], 1) if isinstance(devs, list) else ():
                if not isinstance(d, dict) or set(d) - DEVIATION_KEYS:
                    f.append(Finding(where, None, f"deviation {i}: only task, note, awaits"))
                    continue
                if not URL.match(str(d.get("task") or "")):
                    f.append(Finding(where, None, f"deviation {i}: task must be the http(s) link of the task"))
                if not str(d.get("note") or "").strip():
                    f.append(Finding(where, None, f"deviation {i}: no note"))
                if d.get("awaits") not in (None, "decision"):
                    f.append(Finding(where, None, f"deviation {i}: awaits: the only value is 'decision'"))
            params = entry.get("params")
            if params is not None and not (isinstance(params, list) and all(isinstance(p, str) for p in params)):
                f.append(Finding(where, None, "params must be a list of 'module:Name[.field]'"))
            if "variants" in entry and not str(entry.get("variants") or "").strip():
                f.append(Finding(where, None, "variants must say why there are several implementations"))
    surfaces = {s.id for s in norm.vocabulary("surface")}
    for sid, entry in _entries(ctx, "surfaces").items():
        where = _where(ctx, f"surfaces.{sid}")
        if sid not in surfaces:
            f.append(Finding(where, None, f"no surface '{sid}' in surfaces.yaml"))
        code = entry.get("code") if isinstance(entry, dict) else None
        if not code or set(entry) - SURFACE_KEYS:
            f.append(Finding(where, None, "needs exactly code: <path>"))
        elif not (ctx.root / str(code)).exists():
            f.append(Finding(where, None, f"path '{code}' does not exist"))
    gold = ctx.block.get("golden")
    if gold is not None and (not isinstance(gold, dict) or set(gold) - GOLDEN_KEYS or not gold.get("file")):
        f.append(Finding(_where(ctx, "golden"), None, f"needs file: and may have {', '.join(sorted(GOLDEN_KEYS - {'file'}))}"))
    for key in ("exclude", "watch"):
        v = ctx.block.get(key)
        if v is not None and not (isinstance(v, list) and all(isinstance(x, str) for x in v)):
            f.append(Finding(_where(ctx, key), None, "must be a list of strings"))
    for rid in ctx.excluded():
        if norm.record(rid) is None:
            f.append(Finding(_where(ctx, "exclude"), None, f"no record '{rid}'"))
    probes_rel = ctx.block.get("probes")
    if probes_rel and not (ctx.root / str(probes_rel)).is_file():
        f.append(Finding(_where(ctx, "probes"), None, f"'{probes_rel}' does not exist"))
    return f


# --- Service check ----------------------------------------------------------------------------------------------


def _marked(ctx: DomainContext, kind: str, test: str | None = None) -> set[str]:
    """Ids with a test label of record kind `kind` (and test kind `test`)."""
    out = set()
    for m in ctx.marks:
        rec_kind = MARKERS.get(m.name) or (r.kind if (r := ctx.norm.record(m.id)) else None)
        if rec_kind == kind and test in (None, m.kind):
            out.add(m.id)
    return out


def _stale_ref(rec: Record) -> str:
    nxt = rec.data.get("superseded_by")
    return f"'{rec.id}' is {rec.status}" + (f": move the label to '{nxt}'" if nxt else "")


def _labels(ctx: DomainContext) -> list[Finding]:
    f = []
    for label in ctx.labels:
        rec = ctx.norm.record(label.id)
        if rec is None or rec.kind != "quantity":
            f.append(Finding(label.ref, None, f"label of quantity '{label.id}', which is not in spec/{ctx.norm.product}/{ctx.domain}/"))
            continue
        if rec.status in ("superseded", "deprecated"):
            f.append(Finding(label.ref, None, _stale_ref(rec)))
        shown = set(_list(rec.data.get("shown_on")))
        f += [Finding(label.ref, None, f"on: '{s}' is not in shown_on of '{label.id}'") for s in label.on if s not in shown]
    for m in ctx.marks:
        rec = ctx.norm.record(m.id)
        want = MARKERS.get(m.name)
        if rec is None or (want and rec.kind != want):
            f.append(Finding(m.ref, None, f"test label: no {want or 'record'} '{m.id}' in spec/{ctx.norm.product}/{ctx.domain}/"))
        elif rec.status in ("superseded", "deprecated"):
            f.append(Finding(m.ref, None, _stale_ref(rec)))
        if m.kind not in KINDS:
            f.append(Finding(m.ref, None, f"test kind '{m.kind}' is not one of {', '.join(KINDS)}"))
    return f


def _params(ctx: DomainContext) -> list[Finding]:
    owners: dict[str, list[str]] = defaultdict(list)
    for rid, entry in _entries(ctx, "quantities").items():
        for p in entry.get("params") or [] if isinstance(entry.get("params"), list) else []:
            owners[p].append(rid)
    f = [Finding(_where(ctx, f"quantities.{ids[0]}"), None, f"param '{p}' is not in the code")
         for p, ids in owners.items() if not param_value(ctx.root, p)[0]]
    f += [Finding(_where(ctx, "quantities"), None, f"param '{p}' is bound to several quantities: {', '.join(ids)}")
          for p, ids in owners.items() if len(ids) > 1]
    return f


def _tests(ctx: DomainContext, kind: str, key: str) -> list[Finding]:
    """`tests: todo` is set exactly where no labelled test exists: the debt is visible and does not grow silently."""
    records = [r for r in ctx.norm.of_kind(kind) if ctx.in_scope(r)]
    entries = _entries(ctx, key)
    marked = _marked(ctx, kind)
    f = []
    for r in records:
        declared = todo(entries.get(r.id, {}))
        where = _where(ctx, f"{key}.{r.id}")
        if r.id not in marked and not declared:
            f.append(Finding(where, None, f"{kind} '{r.id}': no labelled test and no 'tests: todo'"))
        elif r.id in marked and declared:
            f.append(Finding(where, None, f"{kind} '{r.id}': a labelled test exists, remove 'tests: todo'"))
    if kind == "quantity":
        defined = _marked(ctx, kind, "definition")
        f += [Finding(_where(ctx, f"{key}.{r.id}"), None, f"quantity '{r.id}': tests exist, but no definition test")
              for r in records if r.id in marked and r.id not in defined]
    return f


def _implemented(ctx: DomainContext) -> list[Finding]:
    f = []
    for q in ctx.norm.of_kind("quantity"):
        if not ctx.in_scope(q):
            continue
        labels, entry = ctx.labels_of(q.id), qbind(ctx, q.id)
        if not labels and not entry.get("params") and not deviations(ctx, q.id):
            f.append(Finding(ctx.norm.ref(q.id), None, "no labelled implementation, no param and no deviation"))
        elif len(labels) > 1 and not entry.get("variants") and not deviations(ctx, q.id):
            f.append(Finding(ctx.norm.ref(q.id), None, f"several implementations ({', '.join(m.ref for m in labels)}), but no variants and no deviations"))
    return f


def _variants_and_deviations(ctx: DomainContext) -> list[Finding]:
    f = []
    for rid, entry in _entries(ctx, "quantities").items():
        if entry.get("variants") and not ctx.marks_of(rid, "variants"):
            f.append(Finding(_where(ctx, f"quantities.{rid}"), None, "variants without a test of kind 'variants'"))
    for q in ctx.norm.of_kind("quantity"):
        tests = ctx.marks_of(q.id, "deviation")
        covered = {m.xfail for m in tests}
        devs = deviations(ctx, q.id)
        f += [Finding(_where(ctx, f"quantities.{q.id}"), None,
                      f"deviation {d.get('task')} has no test of kind 'deviation' with a strict xfail (raises=AssertionError) and this task as reason")
              for d in devs if not d.get("awaits") and d.get("task") not in covered]
        tasks = {d.get("task") for d in devs}
        f += [Finding(m.ref, None, f"deviation test of '{q.id}' without a strict xfail whose reason is a task from its deviations")
              for m in tests if m.xfail not in tasks]
    return f


def _probe_ref(ctx: DomainContext, p: Probe) -> str:
    where = f"{ctx.block.get('probes')}::{p.name}" if p.name else str(ctx.block.get("probes"))
    return f"{where} ('{p.quantity}'" + (f", '{p.surface}')" if p.surface else ")")


def _probes(ctx: DomainContext, found: list[Probe]) -> list[Finding]:
    """Every (quantity, surface) of shown_on has exactly one probe or one «no probe» entry with a reason."""
    if not ctx.block.get("probes"):
        return []
    f = []
    for p in found:
        q = ctx.norm.record(p.quantity)
        ref = _probe_ref(ctx, p)
        if q is None or q.kind != "quantity":
            f.append(Finding(ref, None, "no such quantity"))
            continue
        if not p.surface:
            continue
        if p.surface not in _list(q.data.get("shown_on")):
            f.append(Finding(ref, None, "this surface is not in the quantity's shown_on"))
        elif p.name is None:
            if not p.reason:
                f.append(Finding(ref, None, "a «no probe» entry needs a reason"))
        else:
            tasks = {d.get("task") for d in deviations(ctx, q.id)}
            f += [Finding(ref, None, f"breaks: principle '{pr}' is not in the quantity's principles")
                  for pr, _ in p.breaks if pr not in _list(q.data.get("principles"))]
            f += [Finding(ref, None, f"breaks: task {t} is not in the quantity's deviations") for _, t in p.breaks if t not in tasks]
    counted = Counter((p.quantity, p.surface) for p in found)
    f += [Finding(str(ctx.block.get("probes")), None, f"pair '{q}', '{s}' is registered twice") for (q, s), n in counted.items() if n > 1]
    f += [Finding(ctx.norm.ref(q.id), None, f"surface '{s}': no probe and no «no probe» entry in {ctx.block.get('probes')}")
          for q in ctx.norm.of_kind("quantity") if ctx.in_scope(q) for s in _list(q.data.get("shown_on")) if (q.id, s) not in counted]
    return f


def check(ctx: DomainContext) -> list[Finding]:
    block = check_block(ctx)
    found = probes(ctx)
    gold = golden.problems(golden.read(ctx.root, ctx.block.get("golden")), found) if ctx.block.get("golden") and found else []
    return (block + _params(ctx) + _labels(ctx) + _implemented(ctx) + _tests(ctx, "quantity", "quantities")
            + _tests(ctx, "principle", "principles") + _variants_and_deviations(ctx) + _probes(ctx, found)
            + [Finding(str(ctx.block["golden"].get("file")), None, line) for line in gold])


# --- MAP sections ----------------------------------------------------------------------------------------------

_LEGEND = ("Arrow `A → B`: B is computed from A. Red frame — the code contradicts the definition (see «Deviations»); "
           "yellow — several implementations by design (`variants`).")
_CLASSES = """\
  classDef ok fill:#eaf7ee,stroke:#2e8b57,color:#111
  classDef many fill:#fff8e1,stroke:#b8860b,color:#111
  classDef dev fill:#fff1f0,stroke:#d33,color:#111"""


def _table(head: list[str], rows: list[list[str]]) -> list[str]:
    return ["| " + " | ".join(head) + " |", "|" + "---|" * len(head), *("| " + " | ".join(r) + " |" for r in rows)]


def _cellsafe(text: Any) -> str:
    return " ".join(str(text).split()).replace("|", "\\|")


def _status(ctx: DomainContext, q: Record) -> str:
    if deviations(ctx, q.id):
        return "dev"
    return "many" if qbind(ctx, q.id).get("variants") else "ok"


def _graph(ctx: DomainContext) -> list[str]:
    quantities = ctx.norm.of_kind("quantity")
    lines = ["```mermaid", "flowchart LR", _CLASSES]
    stages = ctx.norm.vocabulary("stage")
    for stage in stages:
        members = [q for q in quantities if q.data.get("stage") == stage.id]
        if members:
            lines.append(f'  subgraph {stage.id}["{stage.data.get("name", stage.id)}"]')
            lines += [f'    {q.id}["{q.data.get("name", q.id)}"]:::{_status(ctx, q)}' for q in members]
            lines.append("  end")
    staged = {s.id for s in stages}
    lines += [f'  {q.id}["{q.data.get("name", q.id)}"]:::{_status(ctx, q)}' for q in quantities if q.data.get("stage") not in staged]
    lines += [f"  {dep} --> {q.id}" for q in quantities for dep in _list(q.data.get("depends_on"))]
    return [*lines, "```", "", _LEGEND]


def _short(label: Label) -> str:
    if label.func is None:
        return f"`{label.path}:{label.line}`"
    return f"`{label.path.rsplit('/', 1)[-1].rsplit('.', 1)[0]}.{label.func}`"


def _cell(ctx: DomainContext, q: Record, surface: str) -> str:
    if surface not in _list(q.data.get("shown_on")):
        return "—"
    labels = ctx.labels_of(q.id)
    serving = [m for m in labels if surface in m.on] or [m for m in labels if not m.on]
    return "<br>".join(_short(m) for m in serving) or "?"


def _surface_matrix(ctx: DomainContext) -> list[str]:
    surfaces = ctx.norm.vocabulary("surface")
    rows = [[q.data.get("name", q.id), *(_cell(ctx, q, s.id) for s in surfaces)]
            for q in ctx.norm.of_kind("quantity") if _list(q.data.get("shown_on"))]
    return _table(["Quantity", *(s.data.get("name", s.id) for s in surfaces)], rows)


def _param(ctx: DomainContext, param: str) -> str:
    _, value = param_value(ctx.root, param)
    shown = f" = {value}" if isinstance(value, int | float | str) and not isinstance(value, bool) else ""
    return f"`{param.partition(':')[2]}`{shown}"


def _tested(ctx: DomainContext, kind: str, rid: str, entry: dict[str, Any]) -> str:
    rec = ctx.norm.record(rid)
    if rec is not None and not ctx.in_scope(rec):
        return "—"
    return "todo" if todo(entry) else ("yes" if rid in _marked(ctx, kind) else "no")


def _registry(ctx: DomainContext) -> list[str]:
    rows = []
    for q in ctx.norm.of_kind("quantity"):
        entry = qbind(ctx, q.id)
        rows.append([
            f"`{q.id}`", _cellsafe(q.data.get("name", "")), _cellsafe(q.data.get("unit", "")), q.status,
            "<br>".join(f"`{m.ref}`" for m in ctx.labels_of(q.id)) or "—",
            "<br>".join(_param(ctx, p) for p in entry.get("params") or []) or "—",
            ", ".join(_list(q.data.get("principles"))) or "—",
            _tested(ctx, "quantity", q.id, entry),
        ])
    return _table(["ID", "Quantity", "Unit", "Status", "Implementations", "Params", "Principles", "Tests"], rows)


def _deviation_test(ctx: DomainContext, rid: str, d: dict[str, Any]) -> str:
    if d.get("awaits"):
        return "awaits a decision"
    names = [m.test for m in ctx.marks_of(rid, "deviation") if m.xfail == d.get("task") and m.test]
    return "<br>".join(f"`{n}`" for n in names) or "none"


def _deviations(ctx: DomainContext) -> list[str]:
    rows = [[_cellsafe(q.data.get("name", q.id)), _cellsafe(d.get("note", "")), f"[task]({d.get('task')})", _deviation_test(ctx, q.id, d)]
            for q in ctx.norm.of_kind("quantity") for d in deviations(ctx, q.id)]
    return _table(["Quantity", "What differs", "Task", "Test"], rows) if rows else ["No deviations."]


def _probe(p: Probe | None) -> str:
    if p is None:
        return "?"
    if p.name is None:
        return f"none: {_cellsafe(p.reason)}"
    broken = ", ".join(f"[{pr}]({t})" for pr, t in p.breaks)
    return f"`{p.name}`" + (f"<br>breaks {broken}" if broken else "")


def _probes_section(ctx: DomainContext) -> list[str]:
    found = probes(ctx)
    by_pair = {(p.quantity, p.surface): p for p in found}
    names = {s.id: s.data.get("name", s.id) for s in ctx.norm.vocabulary("surface")}
    rows = [[q.data.get("name", q.id), names.get(s, s), _probe(by_pair.get((q.id, s)))]
            for q in ctx.norm.of_kind("quantity") for s in _list(q.data.get("shown_on"))]
    refs = [f"`{p.quantity}`" for p in found if not p.surface]
    note = ["", "Value by definition from the raw data: " + ", ".join(refs) + "."] if refs else []
    return [*_table(["Quantity", "Surface", "Probe"], rows), *note]


def _principles(ctx: DomainContext) -> list[str]:
    entries = _entries(ctx, "principles")
    quantities = ctx.norm.of_kind("quantity")
    rows = [[p.id, _cellsafe(p.data.get("name", "")), p.status,
             ", ".join(f"`{q.id}`" for q in quantities if p.id in _list(q.data.get("principles"))) or "—",
             _tested(ctx, "principle", p.id, entries.get(p.id, {}))]
            for p in ctx.norm.of_kind("principle")]
    return _table(["ID", "Principle", "Status", "Quantities", "Tests"], rows)


def map_sections(ctx: DomainContext) -> list[tuple[str, list[str]]]:
    sections = [("Quantity graph", _graph(ctx)), ("Quantity × surface", _surface_matrix(ctx)),
                ("Quantities", _registry(ctx)), ("Deviations", _deviations(ctx))]
    if ctx.block.get("probes"):
        sections.append(("Probes", _probes_section(ctx)))
    return [*sections, ("Principles", _principles(ctx))]


# --- Impact -----------------------------------------------------------------------------------------------------


def impact_lines(ctx: DomainContext, touched: dict[str, list[str]]) -> list[str]:
    """The domain's part of the impact report: touched quantities, their dependents, surfaces, tests."""
    quantities = ctx.norm.of_kind("quantity")
    direct = sorted(k for k in touched if (r := ctx.norm.record(k)) is not None and r.kind == "quantity")
    downstream = sorted(dependents(quantities, set(direct)) - set(direct))
    every = set(direct) | set(downstream)

    def line(key: str, refs: list[str]) -> list[str]:
        rec = ctx.norm.record(key)
        name = rec.data.get("name", "") if rec else "not in the norm"
        out = [f"- `{ctx.norm.ref(key)}` — {name}" + (f": {', '.join(f'`{r}`' for r in refs)}" if refs else "")]
        return out + [f"  - deviation: {_cellsafe(d.get('note', ''))} ({d.get('task')})" for d in deviations(ctx, key)]

    shown = {s for k in every if (r := ctx.norm.record(k)) for s in _list(r.data.get("shown_on"))}
    surfaces = [f"- {s.data.get('name', s.id)}" for s in ctx.norm.vocabulary("surface") if s.id in shown]
    files = sorted({m.path for m in ctx.marks if m.id in every})
    untested = sorted(k for k in every if todo(qbind(ctx, k)))
    principles = sorted(k for k in touched if (r := ctx.norm.record(k)) is not None and r.kind == "principle")
    parts = [f"### {ctx.norm.product}/{ctx.domain}: touched quantities", "", *([x for k in direct for x in line(k, touched[k])] or ["- none"]), ""]
    if principles:
        parts += ["### Touched principles", "", *(f"- `{ctx.norm.ref(p)}`" for p in principles), ""]
    parts += ["### Depending on them", "", *([x for k in downstream for x in line(k, [])] or ["- none"]), ""]
    parts += ["### Surfaces", "", *(surfaces or ["- none"]), ""]
    tests = [f"- `{p}`" for p in files] or (["- no labelled tests for these quantities"] if every else ["- none"])
    parts += ["### Tests", "", *tests, *(f"- without a labelled test (`tests: todo`): `{k}`" for k in untested), ""]
    return parts
