"""The norm of a product as the checks see it, and the docs-side norm check (`spec-check norm`).

`norm` = structured basis (basis.py) + the record layout every tool relies on + each profile's own norm
checks (references between records, stage order, required fields).
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path

from . import basis, surfaces
from .load import Docs
from .model import PROFILES, Finding, Record, VocabularyItem

RECORD_LINE = re.compile(r"^- id:[ \t]*\S", re.M)


@dataclass
class DomainNorm:
    """The records and vocabularies of one `spec/<product>/<domain>/`, in file order."""

    product: str
    name: str
    root: Path
    records: list[Record] = field(default_factory=list)
    vocabularies: list[VocabularyItem] = field(default_factory=list)

    def of_kind(self, kind: str) -> list[Record]:
        return [r for r in self.records if r.kind == kind]

    def vocabulary(self, kind: str) -> list[VocabularyItem]:
        return [v for v in self.vocabularies if v.kind == kind]

    def record(self, rid: str) -> Record | None:
        return next((r for r in self.records if r.id == rid), None)

    def ref(self, rid: str) -> str:
        return f"{self.product}/{self.name}/{rid}"


def domains(docs: Docs, product: str | None = None) -> tuple[dict[tuple[str, str], DomainNorm], list[Finding]]:
    """(product, domain) → its norm, plus the loader's findings."""
    spec, findings = docs.load_spec(product)
    out: dict[tuple[str, str], DomainNorm] = {}

    def get(prod: str, dom: str) -> DomainNorm:
        return out.setdefault((prod, dom), DomainNorm(prod, dom, docs.root / "spec" / prod / dom))

    for r in spec.records:
        get(r.product, r.domain).records.append(r)
    for v in spec.vocabularies:
        get(v.product, v.domain).vocabularies.append(v)
    return out, findings


def layout(docs: Docs, product: str | None = None) -> list[Finding]:
    """Every item of a record file starts with a `- id: <id>` line at column 0: the bot slices records by it."""
    findings = []
    for prod in [product] if product else docs.products():
        for ddir in sorted(p for p in (docs.root / "spec" / prod).glob("*") if p.is_dir()):
            profile = PROFILES.get(ddir.name)
            for name in profile.records if profile else ():
                path = ddir / name
                if not path.is_file():
                    continue
                text = path.read_text(encoding="utf-8")
                items = docs._read_list(path, [])
                if len(RECORD_LINE.findall(text)) != len(items):
                    findings.append(Finding(docs.rel(path), None, "every record must start with a '- id: <id>' line at column 0 (block style)"))
    return findings


def run(docs: Docs, product: str | None = None) -> list[Finding]:
    from .profiles import PLUGINS

    findings = basis.run(docs, product) + layout(docs, product) + surfaces.check_vocabularies(docs) + surfaces.check_requirements(docs)
    norms, _ = domains(docs, product)
    for (_, dom), norm in sorted(norms.items()):
        plugin = PLUGINS.get(dom)
        if plugin is not None:
            findings += plugin.check_norm(docs, norm)
    return findings
