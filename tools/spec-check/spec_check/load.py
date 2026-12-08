"""Loading a docs repository: spec/ records (YAML), requirements/ mirror (the bot's flat front matter), plans/ slugs."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import yaml

from .frontmatter import js_string, parse_requirement_file
from .model import PROFILES, STATUSES, Finding, Record, Requirement, Spec, VocabularyItem

SPEC_SKIP = {"profiles"}  # spec/ subdirectories that are not products


class Docs:
    """A docs repository checkout."""

    def __init__(self, root: Path) -> None:
        self.root = root

    def rel(self, path: Path) -> str:
        try:
            return path.relative_to(self.root).as_posix()
        except ValueError:
            return path.as_posix()

    # --- spec/ -----------------------------------------------------------------------------------

    def products(self) -> list[str]:
        spec = self.root / "spec"
        if not spec.is_dir():
            return []
        return sorted(p.name for p in spec.iterdir() if p.is_dir() and p.name not in SPEC_SKIP)

    def load_spec(self, product: str | None = None) -> tuple[Spec, list[Finding]]:
        spec, findings = Spec(), []
        products = [product] if product else self.products()
        for prod in products:
            pdir = self.root / "spec" / prod
            if not pdir.is_dir():
                continue
            for ddir in sorted(p for p in pdir.iterdir() if p.is_dir()):
                self._load_domain(prod, ddir, spec, findings)
        return spec, findings

    def _load_domain(self, product: str, ddir: Path, spec: Spec, findings: list[Finding]) -> None:
        profile = PROFILES.get(ddir.name)
        if profile is None:
            findings.append(Finding(self.rel(ddir), None, f"unknown profile '{ddir.name}' (known: {', '.join(PROFILES)})"))
            return
        for path in sorted(ddir.glob("*.yaml")):
            kind = profile.records.get(path.name) or profile.vocabularies.get(path.name)
            if kind is None:
                findings.append(Finding(self.rel(path), None, f"file not in profile '{profile.name}'"))
                continue
            items = self._read_list(path, findings)
            is_record = path.name in profile.records
            seen: set[str] = set()
            for i, item in enumerate(items):
                rid = item.get("id") if isinstance(item, dict) else None
                if not isinstance(rid, str) or not rid:
                    findings.append(Finding(self.rel(path), None, f"item {i + 1}: no 'id'"))
                    continue
                if rid in seen:
                    findings.append(Finding(self.rel(path), rid, "duplicate id"))
                    continue
                seen.add(rid)
                if not is_record:
                    spec.vocabularies.append(VocabularyItem(product, ddir.name, kind, rid, path, item))
                    continue
                status = item.get("status")
                if status not in STATUSES:
                    findings.append(Finding(self.rel(path), rid, f"status must be one of {', '.join(STATUSES)}"))
                    continue
                spec.records.append(Record(product, ddir.name, kind, rid, status, path, item))

    def _read_list(self, path: Path, findings: list[Finding]) -> list[Any]:
        try:
            data = yaml.safe_load(path.read_text(encoding="utf-8"))
        except yaml.YAMLError as exc:
            mark = getattr(exc, "problem_mark", None)
            where = f" at line {mark.line + 1}" if mark else ""
            problem = getattr(exc, "problem", None) or "parse error"
            findings.append(Finding(self.rel(path), None, f"invalid YAML{where}: {problem}"))
            return []
        if data is None:
            return []
        if not isinstance(data, list):
            findings.append(Finding(self.rel(path), None, "must be a YAML list of records"))
            return []
        return data

    # --- requirements/ ---------------------------------------------------------------------------

    def load_requirements(self) -> dict[tuple[str, str], Requirement]:
        """(product, REQ-n) -> requirement, for every requirements/<product>/REQ-*.md."""
        out: dict[tuple[str, str], Requirement] = {}
        base = self.root / "requirements"
        if not base.is_dir():
            return out
        for path in sorted(base.glob("*/REQ-*.md")):
            req = parse_requirement_file(path.read_bytes().decode("utf-8", errors="replace"), self.rel(path))
            if req is None:  # unreadable as the bot reads it: no front matter or no id
                out[(path.parent.name, path.stem)] = Requirement(path.stem, path.parent.name, "", path)
                continue
            out[(path.parent.name, req["id"])] = Requirement(req["id"], path.parent.name, req["status"], path, js_string(req["title"]))
        return out

    # --- plans/ ----------------------------------------------------------------------------------

    def plan_slugs(self) -> set[str]:
        base = self.root / "plans"
        if not base.is_dir():
            return set()
        return {p.stem for p in base.glob("*.md") if p.name != "README.md"}

