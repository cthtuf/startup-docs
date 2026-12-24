"""`spec-check impact --base <ref>`: which norm records a diff of the service touches.

Touched = a changed Python function carries a code label; a changed line of another file carries a label or a
`spec:` tag; a changed line of spec-binding.yaml sits under a record's key. The report then follows the profile:
dependents, surfaces, tests. Under the domain's `watch` paths, changed functions without a label and changed lines
of other files that name no record (a threshold in a YAML file, say) are listed separately: the reviewer decides
whether a number outside the norm changed.
"""

from __future__ import annotations

import json
import re
import subprocess
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path

from . import labels as lab
from .service import DomainContext, Service

_FILE = re.compile(r"^\+\+\+ b/(.+)$")
_HUNK = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@")
_KEY = re.compile(r"^(\s*)([A-Za-z0-9_.-]+):")


def changed_lines(diff: str) -> dict[str, set[int]]:
    """New-side line numbers per file from `git diff --unified=0`; a pure deletion counts as the line before it."""
    found: dict[str, set[int]] = defaultdict(set)
    path = None
    for line in diff.splitlines():
        if file := _FILE.match(line):
            path = file.group(1)
        elif (hunk := _HUNK.match(line)) and path is not None:
            start, count = int(hunk.group(1)), int(hunk.group(2) or 1)
            found[path].update(range(start, start + max(count, 1)))
    return dict(found)


def git_diff(root: Path, base: str) -> str:
    """Diff of the working tree against the merge base with `base`: committed and uncommitted changes."""

    def git(*args: str) -> str:
        return subprocess.run(["git", "-C", str(root), *args], check=True, capture_output=True, text=True).stdout  # noqa: S603,S607

    return git("diff", "--unified=0", git("merge-base", base, "HEAD").strip())


@dataclass
class Impact:
    touched: dict[str, dict[str, list[str]]] = field(default_factory=dict)  # domain → id → refs
    unlabeled: list[str] = field(default_factory=list)
    unlabeled_lines: list[str] = field(default_factory=list)  # `path:line` of non-Python files under `watch`
    binding_changed: bool = False
    docs_sha_changed: bool = False


def _binding_ids(text: str, lines: set[int], known: set[str]) -> set[str]:
    """Record ids whose binding entries contain a changed line: the nearest enclosing key that is a record id."""
    rows = text.splitlines()
    out = set()
    for n in lines:
        i = min(n, len(rows)) - 1
        indent = None
        while i >= 0:
            m = _KEY.match(rows[i])
            if m and (indent is None or len(m.group(1)) < indent):
                if m.group(2) in known:
                    out.add(m.group(2))
                    break
                indent = len(m.group(1))
                if indent == 0:
                    break
            i -= 1
    return out


def impact(service: Service, lines: dict[str, set[int]]) -> Impact:
    root = service.binding.root
    out = Impact()
    decorators = frozenset(n for c in service.contexts for n in c.plugin.DECORATORS)
    labelled: set[tuple[str, str]] = set()
    by_domain: dict[str, dict[str, list[str]]] = {c.domain: defaultdict(list) for c in service.contexts}
    known = {c.domain: {r.id for r in c.norm.records} for c in service.contexts}
    owner = {n: c.domain for c in service.contexts for n in (*c.plugin.DECORATORS, *c.plugin.MARKERS)}
    for path, changed in sorted(lines.items()):
        file = root / path
        if not file.is_file() or lab.is_generated(path):
            continue
        text = file.read_text(encoding="utf-8", errors="replace")
        if path == lab.BINDING_FILE:
            out.binding_changed = True
            rows = text.splitlines()
            out.docs_sha_changed = any(n <= len(rows) and re.match(r"^\s+sha:", rows[n - 1]) for n in changed)
            for c in service.contexts:
                for rid in _binding_ids(text, changed, known[c.domain]):
                    by_domain[c.domain][rid].append(lab.BINDING_FILE)
            continue
        if path.endswith(".py"):
            for fn in lab.functions(root, path, decorators):
                if not changed & set(range(fn.first, fn.last + 1)):
                    continue
                for label in fn.labels:
                    by_domain[owner[label.name]][label.id].append(label.ref)
                    labelled.add((path, fn.name))
                if not fn.labels and watched(service, path):
                    out.unlabeled.append(f"{path}::{fn.name}")
        rows = text.splitlines()
        yaml_path = lab.is_yaml(path)
        yaml_tags: dict[int, list[tuple[str, str]]] = defaultdict(list)
        if yaml_path:
            for n, domain, rid in lab.tag_lines(text, path):
                yaml_tags[n].append((domain, rid))
        list_lines = not path.endswith(".py") and watched(service, path)
        for n in sorted(changed):
            named = False
            if 1 <= n <= len(rows):
                line = rows[n - 1]
                tags = yaml_tags[n] if yaml_path else lab.spec_tags_in(line)
                for domain, rid in tags:
                    if domain in by_domain:
                        by_domain[domain][rid].append(f"{path}:{n}")
                        named = True
                if path.endswith(".py"):
                    continue  # Python labels come from the functions above
                candidates = set() if yaml_path else lab.candidate_ids(line) - {i for _, i in tags}
                for rid in candidates:
                    for c in service.contexts:
                        if rid in known[c.domain]:
                            named = True
                            if f"{path}:{n}" not in by_domain[c.domain][rid]:
                                by_domain[c.domain][rid].append(f"{path}:{n}")
            if list_lines and not named:
                out.unlabeled_lines.append(f"{path}:{max(n, 1)}")
    out.touched = {d: {k: sorted(set(v)) for k, v in ids.items()} for d, ids in by_domain.items() if ids}
    out.unlabeled = sorted(set(out.unlabeled))
    out.unlabeled_lines = sorted(set(out.unlabeled_lines), key=lambda r: (r.rsplit(":", 1)[0], int(r.rsplit(":", 1)[1])))
    return out


def watched(service: Service, path: str) -> bool:
    """The path sits under some domain's `watch` prefixes."""
    return any(path.startswith(w) for c in service.contexts for w in c.block.get("watch") or [])


def report(service: Service, found: Impact) -> str:
    parts = ["## Norm impact", ""]
    if found.docs_sha_changed:
        parts += [f"The pinned docs revision changed (`docs.sha`): the whole norm of {service.binding.product} may differ.", ""]
    elif found.binding_changed:
        parts += ["`spec-binding.yaml` changed.", ""]
    for ctx in service.contexts:
        parts += ctx.plugin.impact_lines(ctx, found.touched.get(ctx.domain, {}))
    parts += ["### Changed functions without a label (under `watch`)", "", *_listed(_functions(found.unlabeled)), ""]
    parts += ["### Changed watched files without a label (under `watch`)", "", *_listed(_lines(found.unlabeled_lines)), ""]
    return "\n".join(parts)


#: At most this many files in one list of the report; the rest is a count (the JSON keeps them all).
REPORT_FILES = 15


def _by_file(refs: list[str], sep: str) -> dict[str, list[str]]:
    """`path<sep>item` → items per file, in the order of `refs`."""
    found: dict[str, list[str]] = defaultdict(list)
    for ref in refs:
        path, item = ref.rsplit(sep, 1)
        found[path].append(item)
    return found


def _ranges(numbers: list[int]) -> str:
    """`[76, 77, 78, 81]` → `76-78, 81`."""
    spans: list[list[int]] = []
    for n in sorted(set(numbers)):
        if spans and n == spans[-1][1] + 1:
            spans[-1][1] = n
        else:
            spans.append([n, n])
    return ", ".join(str(a) if a == b else f"{a}-{b}" for a, b in spans)


def _functions(refs: list[str]) -> list[str]:
    return [f"`{path}`: " + ", ".join(f"`{fn}`" for fn in fns) for path, fns in _by_file(refs, "::").items()]


def _lines(refs: list[str]) -> list[str]:
    return [f"`{path}`: {_ranges([int(n) for n in ns])}" for path, ns in _by_file(refs, ":").items()]


def _listed(rows: list[str]) -> list[str]:
    """Bullets of one row per file, cut at `REPORT_FILES`; `- none` when empty."""
    if not rows:
        return ["- none"]
    shown = [f"- {r}" for r in rows[:REPORT_FILES]]
    rest = len(rows) - REPORT_FILES
    return [*shown, f"- …and {rest} more files (`--json` lists them all)"] if rest > 0 else shown


def as_json(service: Service, found: Impact) -> str:
    refs = sorted(f"{service.binding.product}/{d}/{rid}" for d, ids in found.touched.items() for rid in ids)
    return json.dumps({"records": refs, "unlabeled": found.unlabeled, "unlabeled_lines": found.unlabeled_lines,
                       "binding_changed": found.binding_changed,
                       "docs_sha_changed": found.docs_sha_changed}, indent=2) + "\n"


def ctx_of(service: Service, domain: str) -> DomainContext | None:
    return next((c for c in service.contexts if c.domain == domain), None)
