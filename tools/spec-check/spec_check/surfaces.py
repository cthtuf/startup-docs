"""Product surfaces: the places a person meets the product (a chat, a widget, a screen, an MCP host).

The vocabulary lives in the docs repository: `spec/all/surfaces.yaml` (platform-wide) and
`spec/<product>/surfaces.yaml` (the product's own); a product sees both. It is the axis the review bot selects
requirements by:

- a requirement names the surfaces it binds in its front matter (`surfaces: [chat, widget]`); no `surfaces` = every
  surface of its products;
- a service maps its paths to surfaces in `spec-binding.yaml` (`surfaces: {<surface>: [<path or glob>, …]}`), so the
  bot knows which surfaces a pull request touches.

This module checks both against the vocabulary: `spec-check norm` (docs side) and `spec-check check` (service side).
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import yaml

from .frontmatter import parse_requirement_file
from .load import Docs
from .model import Finding

VOCABULARY = "surfaces.yaml"
PLATFORM = "all"


def vocabulary_files(docs: Docs, product: str | None) -> list[Path]:
    """`spec/all/surfaces.yaml` and, for a product, `spec/<product>/surfaces.yaml` — those that exist."""
    names = [PLATFORM] + ([product] if product and product != PLATFORM else [])
    return [p for p in (docs.root / "spec" / n / VOCABULARY for n in names) if p.is_file()]


def load_vocabulary(docs: Docs, product: str | None) -> tuple[dict[str, str], list[Finding]]:
    """surface id → name, for the product (platform surfaces included), plus the findings of a malformed file."""
    out: dict[str, str] = {}
    findings: list[Finding] = []
    for path in vocabulary_files(docs, product):
        where = docs.rel(path)
        try:
            data = yaml.safe_load(path.read_text(encoding="utf-8"))
        except yaml.YAMLError as exc:
            findings.append(Finding(where, None, f"invalid YAML: {getattr(exc, 'problem', None) or exc}"))
            continue
        if data is None:
            continue
        if not isinstance(data, list):
            findings.append(Finding(where, None, "must be a YAML list of {id, name}"))
            continue
        for i, item in enumerate(data):
            sid = item.get("id") if isinstance(item, dict) else None
            if not isinstance(sid, str) or not sid:
                findings.append(Finding(where, None, f"item {i + 1}: no 'id'"))
                continue
            if sid in out:
                findings.append(Finding(where, sid, "duplicate surface id (in this file or in spec/all/surfaces.yaml)"))
                continue
            name = item.get("name")
            if not isinstance(name, str) or not name:
                findings.append(Finding(where, sid, "no 'name'"))
            out[sid] = name if isinstance(name, str) else sid
    return out, findings


def names(value: Any) -> list[str]:
    """A front-matter or binding value → a list of surface ids (a scalar is a one-item list)."""
    if isinstance(value, list):
        return [str(v) for v in value if str(v)]
    return [str(value)] if value not in (None, "") else []


def check_requirements(docs: Docs) -> list[Finding]:
    """Every `surfaces` of a requirement names a surface of its directory's vocabulary."""
    findings: list[Finding] = []
    base = docs.root / "requirements"
    if not base.is_dir():
        return findings
    cache: dict[str, dict[str, str]] = {}
    for path in sorted(base.glob("*/REQ-*.md")):
        req = parse_requirement_file(path.read_bytes().decode("utf-8", errors="replace"), docs.rel(path))
        if req is None or "surfaces" not in req["meta"]:
            continue
        product = path.parent.name
        if product not in cache:
            cache[product], _ = load_vocabulary(docs, product)
        known = cache[product]
        for sid in names(req["meta"]["surfaces"]):
            if sid not in known:
                where = f"spec/{PLATFORM}/{VOCABULARY}" + ("" if product == PLATFORM else f" or spec/{product}/{VOCABULARY}")
                findings.append(Finding(docs.rel(path), req["id"], f"surface '{sid}' is not in {where}"))
    return findings


def check_vocabularies(docs: Docs) -> list[Finding]:
    """Each vocabulary file is well formed (docs side)."""
    findings: list[Finding] = []
    for product in [PLATFORM, *(p for p in docs.products() if p != PLATFORM)]:
        _, f = load_vocabulary(docs, product)
        findings += [x for x in f if x not in findings]
    return findings


def parse_map(value: Any, where: str) -> tuple[dict[str, tuple[str, ...]], list[Finding]]:
    """The binding's `surfaces:` block → surface id → its paths / globs."""
    if value is None:
        return {}, []
    if not isinstance(value, dict):
        return {}, [Finding(where, "surfaces", "must map a surface id to a path or a list of paths")]
    out: dict[str, tuple[str, ...]] = {}
    findings: list[Finding] = []
    for sid, paths in value.items():
        ps = paths if isinstance(paths, list) else [paths]
        if not ps or not all(isinstance(p, str) and p for p in ps):
            findings.append(Finding(where, f"surfaces.{sid}", "must be a path or a list of paths"))
            continue
        out[str(sid)] = tuple(ps)
    return out, findings


def check_binding(root: Path, product: str, surface_map: dict[str, tuple[str, ...]], docs: Docs) -> list[Finding]:
    """Service side: every surface of the map is in the vocabulary and every path matches something."""
    findings: list[Finding] = []
    if not surface_map:
        return findings
    known, _ = load_vocabulary(docs, product)
    for sid, paths in surface_map.items():
        where = f"surfaces.{sid}"
        if sid not in known:
            within = f"spec/{PLATFORM}/{VOCABULARY}" + ("" if product == PLATFORM else f" or spec/{product}/{VOCABULARY}")
            findings.append(Finding("spec-binding.yaml", where, f"no surface '{sid}' in {within}"))
        for p in paths:
            if not any(root.glob(p.rstrip("/") or ".")):
                findings.append(Finding("spec-binding.yaml", where, f"'{p}' matches nothing"))
    return findings
