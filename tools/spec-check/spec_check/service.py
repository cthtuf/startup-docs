"""A service checkout read against the norm: binding + labels + the norm of the pinned docs revision."""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from types import ModuleType
from typing import Any

from . import labels as lab
from . import surfaces
from .binding import Binding, head_sha, load_binding
from .load import Docs
from .model import Finding, Record
from .norm import DomainNorm, domains
from .profiles import PLUGINS


@dataclass
class DomainContext:
    """One domain of one service: its binding block, the norm, and the labels that cite it."""

    binding: Binding
    block: dict[str, Any]
    norm: DomainNorm
    plugin: ModuleType
    docs: Docs
    labels: list[lab.Label] = field(default_factory=list)
    marks: list[lab.Mark] = field(default_factory=list)

    @property
    def root(self) -> Path:
        return self.binding.root

    @property
    def domain(self) -> str:
        return self.norm.name

    def excluded(self) -> set[str]:
        ex = self.block.get("exclude") or []
        return {str(x) for x in ex} if isinstance(ex, list) else set()

    def in_scope(self, record: Record) -> bool:
        """An active record this service answers for (not listed under `exclude`)."""
        return record.status == "active" and record.id not in self.excluded()

    def labels_of(self, rid: str) -> list[lab.Label]:
        return [m for m in self.labels if m.id == rid]

    def marks_of(self, rid: str, kind: str | None = None) -> list[lab.Mark]:
        return [m for m in self.marks if m.id == rid and kind in (None, m.kind)]


@dataclass
class Service:
    binding: Binding
    docs: Docs
    contexts: list[DomainContext]


def _mine(plugin: ModuleType, domain: str, name: str, tag_domain: str | None) -> bool:
    if name == "spec":
        return tag_domain == domain
    return name in plugin.DECORATORS or name in plugin.MARKERS


def open_service(service_root: Path, docs_root: Path, *, name: str | None = None, allow_sha_mismatch: bool = False) -> tuple[Service | None, list[Finding], list[str]]:
    """→ (service, findings, errors). `errors` are usage errors (exit 2): no binding, docs at another SHA."""
    binding, findings = load_binding(service_root, name)
    if binding is None:
        return None, findings, []
    errors: list[str] = []
    head = head_sha(docs_root)
    # A platform binding pins no docs revision: its surfaces are checked against any product docs checkout.
    if not binding.platform and head != binding.docs_sha:
        msg = f"docs checkout is at {head or 'no git HEAD'}, the binding pins {binding.docs_sha}"
        if not allow_sha_mismatch:
            return None, findings, [f"{msg}: check out docs at the pinned SHA (or pass --allow-sha-mismatch for a local run)"]
        errors_warn = f"warning: {msg}"
        errors.append(errors_warn)
    docs = Docs(docs_root)
    if not (docs_root / "spec" / binding.product).is_dir():
        return None, findings, [f"spec/{binding.product}: no such product in the docs checkout"]
    norms, load_findings = domains(docs, binding.product)
    findings += load_findings
    findings += surfaces.check_binding(service_root, binding.product, binding.surfaces, docs)
    contexts = []
    plugins = {d: PLUGINS.get(d) for d in binding.domains}
    decorators = {n for p in plugins.values() if p for n in p.DECORATORS}
    markers = {n for p in plugins.values() if p for n in p.MARKERS}
    try:
        scan = lab.scan(service_root, binding.code, binding.tests, decorators, markers)
    except lab.YamlLabelError as exc:
        return None, findings, [*errors, str(exc)]
    for dom, block in binding.domains.items():
        plugin = plugins[dom]
        if plugin is None:
            findings.append(Finding("spec-binding.yaml", f"domains.{dom}", f"unknown profile (known: {', '.join(PLUGINS)})"))
            continue
        norm = norms.get((binding.product, dom))
        if norm is None:
            findings.append(Finding("spec-binding.yaml", f"domains.{dom}", f"spec/{binding.product}/{dom}/ is not in the docs revision"))
            continue
        ctx = DomainContext(binding, block, norm, plugin, docs)
        ctx.labels = [m for m in scan.labels if _mine(plugin, dom, m.name, m.domain)]
        ctx.marks = [m for m in scan.marks if _mine(plugin, dom, m.name, m.domain)]
        contexts.append(ctx)
    tagged = {d for m in [*scan.labels, *scan.marks] if m.name == "spec" for d in [m.domain]}
    for d in sorted(tagged - set(binding.domains)):
        findings.append(Finding("spec-binding.yaml", "domains", f"'spec: {d}/…' tags found, but the binding has no domain '{d}'"))
    return Service(binding, docs, contexts), findings, errors
