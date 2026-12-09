"""The service binding: `spec-binding.yaml` at the root of a service repository (spec/README.md § Service binding).

Only the generic part is read here; each domain's block is validated by its profile (spec_check/profiles/).
"""

from __future__ import annotations

import re
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml

from .labels import BINDING_FILE
from .model import Finding
from .surfaces import PLATFORM, parse_map

SHA_RE = re.compile(r"^[0-9a-f]{40}$")
REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]*$")
TOP_KEYS = {"docs", "product", "service", "paths", "domains", "surfaces"}


@dataclass
class Binding:
    root: Path
    docs_repo: str
    docs_sha: str
    product: str
    service: str
    code: tuple[str, ...]
    tests: tuple[str, ...]
    domains: dict[str, dict[str, Any]] = field(default_factory=dict)
    surfaces: dict[str, tuple[str, ...]] = field(default_factory=dict)  # surface id → paths (surfaces.py)

    @property
    def path(self) -> Path:
        return self.root / BINDING_FILE

    @property
    def platform(self) -> bool:
        """A platform binding: a service shared by every product (forked into each) binds platform surfaces only —
        no docs pin, no product, no domain (spec/README.md § Service binding)."""
        return self.product == PLATFORM and not self.docs_repo


def _strings(value: Any) -> tuple[str, ...] | None:
    if isinstance(value, str):
        return (value,)
    if isinstance(value, list) and value and all(isinstance(v, str) and v for v in value):
        return tuple(value)
    return None


def load_binding(root: Path, name: str | None = None) -> tuple[Binding | None, list[Finding]]:
    """Read and validate the generic part. None when the file is unusable (the findings say why)."""
    path = root / BINDING_FILE
    where = BINDING_FILE
    if not path.is_file():
        return None, [Finding(where, None, "no service binding file")]
    try:
        data = yaml.safe_load(path.read_text(encoding="utf-8"))
    except yaml.YAMLError as exc:
        return None, [Finding(where, None, f"invalid YAML: {getattr(exc, 'problem', None) or exc}")]
    if not isinstance(data, dict):
        return None, [Finding(where, None, "must be a mapping")]
    findings = [Finding(where, None, f"unknown key '{k}'") for k in data if k not in TOP_KEYS]
    # No docs, no product, no domains → a platform binding: the service is shared by every product (each forks it),
    # so it names no product and pins no docs; it binds platform surfaces only (spec/all/surfaces.yaml).
    platform = "docs" not in data and "product" not in data and "domains" not in data
    docs = data.get("docs") if isinstance(data.get("docs"), dict) else {}
    repo, sha = str(docs.get("repo") or ""), str(docs.get("sha") or "")
    product = PLATFORM if platform else str(data.get("product") or "")
    if not platform:
        if not REPO_RE.match(repo):
            findings.append(Finding(where, "docs.repo", "must be <owner>/<repo> of the docs repository"))
        if not SHA_RE.match(sha):
            findings.append(Finding(where, "docs.sha", "must be the full 40-character commit SHA of the docs revision"))
        if not SLUG_RE.match(product) or product == PLATFORM:
            findings.append(Finding(where, "product", "must be the product slug of spec/<product>/ (a platform binding has no product, docs or domains)"))
    paths = data.get("paths") if isinstance(data.get("paths"), dict) else {}
    code, tests = _strings(paths.get("code")), _strings(paths.get("tests"))
    if code is None or tests is None:
        findings.append(Finding(where, "paths", "needs code: and tests: (a path or a list of paths)"))
    surface_map, surface_findings = parse_map(data.get("surfaces"), where)
    findings += surface_findings
    if platform and not surface_map:
        findings.append(Finding(where, "surfaces", "a platform binding (no docs, product or domains) must bind surfaces"))
    domains = data.get("domains")
    # A service with no norm domain may still bind its paths to surfaces (the review bot reads only that).
    if domains is None and surface_map:
        domains = {}
    elif not isinstance(domains, dict) or not domains:
        findings.append(Finding(where, "domains", "must map at least one domain to its binding (or bind surfaces only)"))
        domains = {}
    for d, block in domains.items():
        if block is not None and not isinstance(block, dict):
            findings.append(Finding(where, f"domains.{d}", "must be a mapping"))
    if findings:
        return None, findings
    service = str(name or data.get("service") or root.resolve().name)
    binding = Binding(root, repo, sha, product, service, code or (), tests or (), {d: b or {} for d, b in domains.items()}, surface_map)
    for rel in (*binding.code, *binding.tests):
        if not (root / rel).exists():
            findings.append(Finding(where, "paths", f"'{rel}' does not exist"))
    return binding, findings


def head_sha(docs_root: Path) -> str | None:
    """HEAD of the docs checkout; None when it is not a git checkout."""
    try:
        out = subprocess.run(["git", "-C", str(docs_root), "rev-parse", "HEAD"], capture_output=True, text=True, check=True)
    except (OSError, subprocess.CalledProcessError):
        return None
    return out.stdout.strip() or None
