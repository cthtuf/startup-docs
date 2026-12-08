"""`spec-check ac`: a plan's acceptance criteria against the tags in the repositories that implement it.

The conventions are normative in plans/README.md («Header», «Acceptance criteria»). The patterns below mirror
bot/ac.mjs verbatim; bot/ac.test.mjs fails when the two drift apart.

    AC reference   <plan-slug>#AC-<n>
    test tag       ac: <plan-slug>#AC-<n>[, <plan-slug>#AC-<m>]   (comment, docstring or name of the test)
    e2e case       covers: [REQ-n, <product>/<domain>/<id>, <plan-slug>#AC-n]
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from pathlib import Path

import yaml

from .load import Docs
from .model import Finding

# --- Patterns (mirrored in bot/ac.mjs — keep them byte-identical) ---
AC_REF_PATTERN = r"(?<![A-Za-z0-9_-])([a-z0-9][a-z0-9-]*)#(AC-[0-9]+)(?![A-Za-z0-9_-])"
TEST_TAG_PATTERN = r"\bac:[ \t]*([a-z0-9][a-z0-9-]*#AC-[0-9]+(?:[ \t]*,[ \t]*[a-z0-9][a-z0-9-]*#AC-[0-9]+)*)"
REQ_ID_PATTERN = r"\bREQ-[0-9]+\b"
SPEC_REF_PATTERN = r"^[a-z0-9][a-z0-9_-]*/[a-z0-9][a-z0-9_-]*/[A-Za-z0-9_.-]+$"
AC_ID_PATTERN = r"^AC-[0-9]+$"
SECTION_REF_PATTERN = r"^§[0-9]+[a-z]?$"
BEHAVIOUR_UNDEFINED_PATTERN = r"^undefined\s+—\s+question to owner\s+(https?://\S+)$"
HOTFIX_FOLLOWUP = "hotfix-followup"
AC_TABLE_HEADER = ("AC", "Basis", "Given / When / Then", "Verified by")
SKIP_DIRS = (".git", "node_modules", ".venv", "venv", "__pycache__", "dist", "build", ".next", "coverage", "vendor", ".tox", ".mypy_cache", ".pytest_cache")
DOC_SUFFIXES = (".md", ".mdx", ".rst")
MAX_SCAN_BYTES = 1_000_000

AC_REF = re.compile(AC_REF_PATTERN)
TEST_TAG = re.compile(TEST_TAG_PATTERN)
REQ_ID = re.compile(REQ_ID_PATTERN)
SPEC_REF = re.compile(SPEC_REF_PATTERN)
AC_ID = re.compile(AC_ID_PATTERN)
SECTION_REF = re.compile(SECTION_REF_PATTERN)
BEHAVIOUR_UNDEFINED = re.compile(BEHAVIOUR_UNDEFINED_PATTERN)
HEADER_LINE = re.compile(r"^-\s+\*\*([^*]+?):\*\*\s*(.*)$")
VERIFIER_E2E = re.compile(r"^e2e:\s*([A-Za-z0-9_.-]+)(?:\s*\((smoke|core|deep)\))?$")
VERIFIER_SIGNAL = re.compile(r"^signal:\s*(.+)$")
VERIFIER_TEST = re.compile(r"^([A-Za-z0-9._-]+):\s*(.+)$")
CASE_FILE = re.compile(r"^e2e/cases/[^/]+\.ya?ml$")


def ac_refs_in(text: str) -> list[str]:
    return [f"{m.group(1)}#{m.group(2)}" for m in AC_REF.finditer(text or "")]


def test_tags_in(text: str) -> list[str]:
    return [ref for m in TEST_TAG.finditer(text or "") for ref in ac_refs_in(m.group(1))]


# --- Plan header ---


@dataclass
class PlanHeader:
    slug: str | None
    requirements: list[str]
    spec_records: list[str]
    exception: str | None  # hotfix-followup | behaviour-undefined
    fields: dict[str, str]


def parse_plan_header(text: str) -> PlanHeader:
    fields: dict[str, str] = {}
    for line in text.splitlines():
        if re.match(r"^##\s", line):
            break
        m = HEADER_LINE.match(line)
        if m:
            fields[m.group(1).strip().lower()] = re.sub(r"<!--.*?-->", "", m.group(2)).strip()
    reqs = list(dict.fromkeys(REQ_ID.findall(fields.get("requirements", ""))))
    specs = [s for s in re.split(r"[,\s]+", fields.get("spec records", "")) if SPEC_REF.match(s)]
    exception = None
    if fields.get("kind", "") == HOTFIX_FOLLOWUP:
        exception = HOTFIX_FOLLOWUP
    elif BEHAVIOUR_UNDEFINED.match(fields.get("behaviour", "")):
        exception = "behaviour-undefined"
    return PlanHeader(fields.get("slug"), reqs, specs, exception, fields)


# --- Section 10: the acceptance-criteria table ---


@dataclass(frozen=True)
class Verifier:
    kind: str  # test | e2e | signal
    raw: str
    repo: str | None = None
    test: str | None = None
    case: str | None = None
    depth: str | None = None


@dataclass
class AcRow:
    ac: str
    basis: str
    gwt: str
    verified_by: list[Verifier]
    line: int


@dataclass
class AcTable:
    found: bool = False
    rows: list[AcRow] = field(default_factory=list)
    errors: list[tuple[int, str]] = field(default_factory=list)


def split_row(line: str) -> list[str]:
    s = line.strip()
    s = s[1:] if s.startswith("|") else s
    s = s[:-1] if s.endswith("|") else s
    cells, cur, i = [], "", 0
    while i < len(s):
        if s[i] == "\\" and i + 1 < len(s) and s[i + 1] == "|":
            cur += "|"
            i += 2
            continue
        if s[i] == "|":
            cells.append(cur.strip())
            cur = ""
        else:
            cur += s[i]
        i += 1
    cells.append(cur.strip())
    return cells


def parse_verifier(raw: str) -> Verifier | None:
    s = raw.replace("`", "").strip()
    if m := VERIFIER_E2E.match(s):
        return Verifier("e2e", s, case=m.group(1), depth=m.group(2))
    if VERIFIER_SIGNAL.match(s):
        return Verifier("signal", s)
    if m := VERIFIER_TEST.match(s):
        return Verifier("test", s, repo=m.group(1), test=m.group(2).strip())
    return None


def _norm(cells: list[str] | tuple[str, ...]) -> list[str]:
    return [re.sub(r"\s+", " ", c).lower() for c in cells]


def parse_ac_table(text: str) -> AcTable:
    lines = text.splitlines()
    out = AcTable()
    start = next((i for i, l in enumerate(lines) if re.match(r"^##\s+10\.\s", l)), None)
    if start is None:
        return out
    want = _norm(AC_TABLE_HEADER)
    i = start + 1
    while i < len(lines) and not re.match(r"^##\s", lines[i]):
        if re.match(r"^\s*\|", lines[i]) and _norm(split_row(lines[i])) == want:
            break
        i += 1
    if i >= len(lines) or re.match(r"^##\s", lines[i]):
        return out
    out.found = True
    seen: set[str] = set()
    i += 2
    while i < len(lines) and re.match(r"^\s*\|", lines[i]):
        cells, line = split_row(lines[i]), i + 1
        i += 1
        if len(cells) != 4 or not AC_ID.match(cells[0]):
            out.errors.append((line, f"not an AC row: {lines[line - 1].strip()}"))
            continue
        ac, basis, gwt, verified = cells
        if ac in seen:
            out.errors.append((line, f"{ac} is not unique"))
            continue
        seen.add(ac)
        if not (re.match(r"^REQ-[0-9]+$", basis) or SPEC_REF.match(basis) or SECTION_REF.match(basis)):
            out.errors.append((line, f"{ac}: basis '{basis}' is not REQ-n, <product>/<domain>/<id> or §n"))
        items = [x.strip() for x in verified.split(";") if x.strip()]
        verifiers = []
        for item in items:
            v = parse_verifier(item)
            if v:
                verifiers.append(v)
            else:
                out.errors.append((line, f"{ac}: cannot read verifier '{item}'"))
        if not items:
            out.errors.append((line, f"{ac}: empty Verified by"))
        out.rows.append(AcRow(ac, basis, gwt, verifiers, line))
    return out


# --- Repositories: tags in tests, `covers` of e2e cases ---


@dataclass
class Scan:
    tags: dict[str, list[str]] = field(default_factory=dict)  # ref -> files
    cases: dict[str, tuple[str, list[str]]] = field(default_factory=dict)  # case id -> (file, covers)


def cases_in(text: str) -> list[tuple[str, list[str]]]:
    """(id, covers) of every case in an e2e/cases file: one case mapping or a list of them."""
    try:
        data = yaml.safe_load(text)
    except yaml.YAMLError:
        return []
    items = data if isinstance(data, list) else [data]
    out = []
    for item in items:
        if isinstance(item, dict) and item.get("id"):
            covers = item.get("covers") or []
            out.append((str(item["id"]), [str(c) for c in covers] if isinstance(covers, list) else []))
    return out


def scan_repo(root: Path) -> Scan:
    scan = Scan()
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS)
        for name in sorted(filenames):
            path = Path(dirpath) / name
            rel = path.relative_to(root).as_posix()
            if rel.lower().endswith(DOC_SUFFIXES) or not path.is_file():
                continue
            try:
                if path.stat().st_size > MAX_SCAN_BYTES:
                    continue
                data = path.read_bytes()
            except OSError:
                continue
            if b"\0" in data:
                continue
            text = data.decode("utf-8", errors="replace")
            if CASE_FILE.match(rel):
                for cid, covers in cases_in(text):
                    scan.cases[cid] = (rel, covers)
            for ref in test_tags_in(text):
                scan.tags.setdefault(ref, []).append(rel)
    return scan


# --- The check ---


def check_plan(plan_rel: str, slug: str, text: str) -> tuple[AcTable, list[Finding]]:
    """The plan's own structure: the table exists and is well formed; header REQs have an AC; bases are in the header."""
    header, table = parse_plan_header(text), parse_ac_table(text)
    if not table.found:
        return table, [Finding(plan_rel, None, "section 10 has no acceptance-criteria table (| AC | Basis | Given / When / Then | Verified by |)")]
    findings = [Finding(f"{plan_rel}:{line}", None, msg) for line, msg in table.errors]
    bases = {r.basis for r in table.rows}
    findings += [Finding(plan_rel, req, "header requirement has no acceptance criterion") for req in header.requirements if req not in bases]
    for r in table.rows:
        if REQ_ID.fullmatch(r.basis) and r.basis not in header.requirements:
            findings.append(Finding(plan_rel, r.ac, f"basis {r.basis} is not in the header's Requirements"))
        elif SPEC_REF.match(r.basis) and r.basis not in header.spec_records:
            findings.append(Finding(plan_rel, r.ac, f"basis {r.basis} is not in the header's Spec records"))
    if header.slug and header.slug != slug:
        findings.append(Finding(plan_rel, None, f"header Slug '{header.slug}' differs from the file name"))
    return table, findings


def check_coverage(plan_rel: str, slug: str, rows: list[AcRow], scans: dict[str, Scan], complete: bool = False) -> list[Finding]:
    """Rows whose Verified by names a given repo need a test tag there; an e2e case found in a given repo needs
    the AC in `covers`. `complete`: the given repos are all of the plan's — a row naming another repo and an e2e
    case found nowhere are findings too (the cross-repo run of dev-gate)."""
    findings: list[Finding] = []
    known = {r.ac for r in rows}
    for r in rows:
        ref = f"{slug}#{r.ac}"
        for v in r.verified_by:
            if v.kind == "test" and v.repo not in scans:
                if complete:
                    findings.append(Finding(plan_rel, r.ac, f"repo {v.repo} is not given ({v.raw})"))
            elif v.kind == "test" and ref not in scans[v.repo].tags:
                findings.append(Finding(plan_rel, r.ac, f"no `ac: {ref}` tag in {v.repo} ({v.raw})"))
            elif v.kind == "e2e":
                where = [(name, s.cases[v.case]) for name, s in scans.items() if v.case in s.cases]
                if not where:
                    if complete:
                        findings.append(Finding(plan_rel, r.ac, f"e2e case {v.case} is not in the given repos ({', '.join(scans)})"))
                elif not any(ref in covers for _, (_, covers) in where):
                    name, (path, _) = where[0]
                    findings.append(Finding(plan_rel, r.ac, f"e2e case {v.case} ({name}:{path}) does not list {ref} in covers"))
    for name, s in scans.items():
        refs: dict[str, list[str]] = {k: list(v) for k, v in s.tags.items()}
        for path, covers in s.cases.values():
            for ref in (x for c in covers for x in ac_refs_in(c)):
                refs.setdefault(ref, []).append(path)
        for ref, paths in sorted(refs.items()):
            if ref.startswith(f"{slug}#") and ref.split("#", 1)[1] not in known:
                for path in sorted(set(paths)):
                    findings.append(Finding(f"{name}:{path}", None, f"{ref} is not an acceptance criterion of plans/{slug}.md"))
    return findings


def run(docs: Docs, slug: str, repos: dict[str, Path], complete: bool = False) -> list[Finding]:
    plan = docs.root / "plans" / f"{slug}.md"
    plan_rel = docs.rel(plan)
    table, findings = check_plan(plan_rel, slug, plan.read_text(encoding="utf-8"))
    if not table.found or not repos:  # no --repo: the plan's own structure only
        return findings
    scans = {name: scan_repo(path) for name, path in repos.items()}
    return findings + check_coverage(plan_rel, slug, table.rows, scans, complete)
