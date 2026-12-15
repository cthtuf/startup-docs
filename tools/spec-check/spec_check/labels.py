"""Labels: how service code and tests cite norm records (spec/README.md § Service binding, «Labels»).

Three forms, all read from the source text, never by importing it:

    @calc("<id>", on=("<surface>",))         decorator on the function that computes the record (Python)
    @pytest.mark.calc("<id>", kind="...")     pytest marker on a test, a test class or `pytestmark`
    # spec: <domain>/<id>[, <domain>/<id>]    comment tag, any language; in a test path it labels a test

The decorator and marker names are the profile's (`calc`, `principle`, ...). Python files are read with `ast`,
so a label knows its function, not a line number. The patterns below are mirrored verbatim in bot/norm.mjs
(the norm slice of a code review); bot/norm.test.mjs fails when the two drift apart.
"""

from __future__ import annotations

import ast
import os
import re
from collections.abc import Iterable, Iterator
from dataclasses import dataclass
from pathlib import Path

import yaml

from .ac import SKIP_DIRS

# --- Patterns (mirrored in bot/norm.mjs — keep them byte-identical) ---
SPEC_TAG_PATTERN = r"\bspec:[ \t]*([a-z0-9][a-z0-9_-]*/[A-Za-z0-9_.-]+(?:[ \t]*,[ \t]*[a-z0-9][a-z0-9_-]*/[A-Za-z0-9_.-]+)*)"
LABEL_CALL_PATTERN = r"(?:@(?:[A-Za-z_][A-Za-z0-9_]*\.)*|\.mark\.)([A-Za-z_][A-Za-z0-9_]*)\(([^)]*)"
QUOTED_ID_PATTERN = r"[\"']([A-Za-z0-9_.-]+)[\"']"
BINDING_FILE = "spec-binding.yaml"
# Generated files kept in the service repo (spec/README.md § MAP and matrix): `spec/MAP.<domain>.md`, `spec/matrix.json`.
# They quote record ids, so they are never read as labels.
GENERATED_PATTERN = r"^spec/(?:MAP\.[a-z0-9][a-z0-9_-]*\.md|matrix\.json)$"
GENERATED_DIR = "spec"
MATRIX_FILE = "matrix.json"

SPEC_TAG = re.compile(SPEC_TAG_PATTERN)
LABEL_CALL = re.compile(LABEL_CALL_PATTERN)
QUOTED_ID = re.compile(QUOTED_ID_PATTERN)
GENERATED_RE = re.compile(GENERATED_PATTERN)
MAX_SCAN_BYTES = 1_000_000
#: Test kinds a marker may carry (`kind=`): the definition, agreement of implementations, a known deviation.
KINDS = ("definition", "variants", "deviation")


def is_generated(rel: str) -> bool:
    """A generated MAP or matrix (service-relative path)."""
    return bool(GENERATED_RE.match(rel))


def spec_tags_in(text: str) -> list[tuple[str, str]]:
    """(domain, id) of every `spec:` comment tag in the text."""
    out = []
    for m in SPEC_TAG.finditer(text or ""):
        for ref in re.split(r"[ \t]*,[ \t]*", m.group(1).strip()):
            domain, _, rid = ref.partition("/")
            out.append((domain, rid))
    return out


def candidate_ids(text: str) -> set[str]:
    """Every id a line of text might cite: the string arguments of `@<name>(...)` / `.mark.<name>(...)` and
    the ids of `spec:` tags. A superset: the caller intersects it with the ids of the norm."""
    found = {rid for _, rid in spec_tags_in(text)}
    for m in LABEL_CALL.finditer(text or ""):
        found.update(QUOTED_ID.findall(m.group(2)))
    return found


# --- Model ---


@dataclass(frozen=True)
class Label:
    """A code label: decorator `name` on function `func`, or a `spec:` tag (`func` None) on `line` of `path`."""

    name: str
    id: str
    path: str
    func: str | None
    line: int
    on: tuple[str, ...] = ()
    domain: str | None = None  # a `spec:` tag names its domain; a decorator's comes from the profile

    @property
    def ref(self) -> str:
        return f"{self.path}::{self.func}" if self.func else f"{self.path}:{self.line}"


@dataclass(frozen=True)
class Mark:
    """A test label: marker `name` on test `test` (`None` — the whole module), or a `spec:` tag in a test file.

    `kind` — the test kind (KINDS); `xfail` — the reason of a strict `xfail(raises=AssertionError)` on the same
    test (for a deviation test: the task link)."""

    name: str
    id: str
    path: str
    test: str | None
    kind: str = "definition"
    xfail: str | None = None
    domain: str | None = None
    line: int | None = None  # source line of a YAML comment tag

    @property
    def ref(self) -> str:
        return f"{self.path}::{self.test}" if self.test else self.path


@dataclass(frozen=True)
class Function:
    """A function of a file: its lines together with its decorators, and its code labels."""

    path: str
    name: str
    first: int
    last: int
    labels: tuple[Label, ...]


@dataclass
class Scan:
    labels: list[Label]
    marks: list[Mark]


# --- Python: decorators and pytest markers ---

_Def = ast.FunctionDef | ast.AsyncFunctionDef | ast.ClassDef


def _strings(nodes: Iterable[ast.expr]) -> tuple[str, ...]:
    return tuple(n.value for n in nodes if isinstance(n, ast.Constant) and isinstance(n.value, str))


def _called_name(node: ast.expr) -> str | None:
    """`name` of `name(...)` or `x.y.name(...)`."""
    if not isinstance(node, ast.Call):
        return None
    if isinstance(node.func, ast.Name):
        return node.func.id
    if isinstance(node.func, ast.Attribute):
        return node.func.attr
    return None


def _defs(body: list[ast.stmt], prefix: str = "") -> Iterator[tuple[str, _Def]]:
    """Functions and classes of a module, dotted; functions nested in functions are not read."""
    for node in body:
        if isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef):
            yield prefix + node.name, node
        elif isinstance(node, ast.ClassDef):
            yield prefix + node.name, node
            yield from _defs(node.body, f"{prefix}{node.name}.")


def parse(path: Path) -> ast.Module | None:
    try:
        return ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    except (SyntaxError, UnicodeDecodeError, ValueError):
        return None


def _code_label(node: ast.expr, names: frozenset[str], path: str, func: str) -> Label | None:
    """Label from `<name>("<id>", on=("<surface>",))`; any other decorator → None."""
    if not isinstance(node, ast.Call) or isinstance(node.func, ast.Attribute) and _is_mark(node.func):
        return None
    name = _called_name(node)
    if name not in names:
        return None
    rid = _strings(node.args[:1])
    on = next((k.value for k in node.keywords if k.arg == "on"), None)
    surfaces = _strings(on.elts) if isinstance(on, ast.Tuple | ast.List) else ()
    return Label(name, rid[0], path, func, node.lineno, surfaces) if rid else None


def functions(root: Path, path: str, names: frozenset[str]) -> list[Function]:
    """Functions of the Python file `path` with their lines and code labels."""
    tree = parse(root / path)
    if tree is None:
        return []
    found = []
    for name, node in _defs(tree.body):
        if isinstance(node, ast.ClassDef):
            continue
        labels = tuple(m for d in node.decorator_list if (m := _code_label(d, names, path, name)) is not None)
        first = min([node.lineno, *(d.lineno for d in node.decorator_list)])
        found.append(Function(path, name, first, node.end_lineno or node.lineno, labels))
    return found


def _is_mark(func: ast.Attribute) -> bool:
    owner = func.value
    return isinstance(owner, ast.Attribute) and owner.attr == "mark"


def _pytest_mark(node: ast.expr, names: Iterable[str]) -> tuple[str, ast.Call] | None:
    """Name and call of `pytest.mark.<name>(...)` with a name from `names`."""
    if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Attribute):
        return None
    return (node.func.attr, node) if _is_mark(node.func) and node.func.attr in names else None


def _keyword(node: ast.Call, name: str) -> object:
    value = next((k.value for k in node.keywords if k.arg == name), None)
    return value.value if isinstance(value, ast.Constant) else None


def _asserts(call: ast.Call) -> bool:
    """`raises=AssertionError`: the check is expected to fail, not any error of the test or its fixture."""
    raises = next((k.value for k in call.keywords if k.arg == "raises"), None)
    return isinstance(raises, ast.Name) and raises.id == "AssertionError"


def _strict_xfail(decorators: list[ast.expr]) -> str | None:
    """Reason of a strict `xfail` with `raises=AssertionError`; another `xfail` does not count."""
    for node in decorators:
        found = _pytest_mark(node, ("xfail",))
        if found is not None and _keyword(found[1], "strict") is True and _asserts(found[1]):
            reason = _keyword(found[1], "reason")
            return reason if isinstance(reason, str) else None
    return None


def _module_marks(tree: ast.Module) -> list[ast.expr]:
    found: list[ast.expr] = []
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "pytestmark" for t in node.targets):
            found.extend(node.value.elts if isinstance(node.value, ast.List | ast.Tuple) else [node.value])
    return found


def marks_in(tree: ast.Module, rel: str, names: frozenset[str]) -> Iterator[Mark]:
    sources: list[tuple[str | None, list[ast.expr]]] = [(None, _module_marks(tree))]
    sources.extend((name, node.decorator_list) for name, node in _defs(tree.body))
    for test, decorators in sources:
        xfail = _strict_xfail(decorators)
        for name, call in filter(None, (_pytest_mark(node, names) for node in decorators)):
            kind = _keyword(call, "kind")
            for rid in _strings(call.args):
                yield Mark(name, rid, rel, test, kind if isinstance(kind, str) else "definition", xfail)


# --- Walking a service ---


def files(root: Path, folders: Iterable[str]) -> list[str]:
    """Text-file candidates under `folders` of `root` (a folder may also be one file), repo-relative, sorted."""
    out: set[str] = set()
    for folder in folders:
        base = root / folder
        if base.is_file():
            out.add(base.relative_to(root).as_posix())
            continue
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS)
            for name in filenames:
                out.add((Path(dirpath) / name).relative_to(root).as_posix())
    return sorted(out)


def _text(path: Path) -> str | None:
    try:
        if path.stat().st_size > MAX_SCAN_BYTES:
            return None
        data = path.read_bytes()
    except OSError:
        return None
    return None if b"\0" in data else data.decode("utf-8", errors="replace")


class YamlLabelError(ValueError):
    """A YAML source cannot safely be searched for label comments."""


def is_yaml(path: str) -> bool:
    return path.endswith((".yaml", ".yml"))


_YAML_BREAK = re.compile(r"\r\n|[\r\n\x85\u2028\u2029]")


def _yaml_comments(text: str, path: str) -> Iterator[tuple[int, str]]:
    """Comments live between scanner tokens, plus the header of a block scalar token."""
    if not SPEC_TAG.search(text):
        return
    try:
        # Validate syntax without constructing values or resolving aliases.
        for _ in yaml.parse(text):
            pass
        tokens = list(yaml.scan(text))
    except yaml.MarkedYAMLError as exc:
        line = exc.problem_mark.line + 1 if exc.problem_mark else 1
        raise YamlLabelError(f"{path}:{line}: cannot scan YAML labels: {exc.problem}") from exc
    except yaml.YAMLError as exc:
        raise YamlLabelError(f"{path}: cannot scan YAML labels: {exc}") from exc

    end, end_line = 0, 1
    for token in tokens:
        start = token.start_mark
        for n, row in enumerate(_YAML_BREAK.split(text[end:start.index]), end_line):
            if "#" in row:
                yield n, row[row.index("#"):]
        if isinstance(token, yaml.tokens.ScalarToken) and token.style in ("|", ">"):
            header = _YAML_BREAK.split(text[start.index:token.end_mark.index], maxsplit=1)[0]
            if "#" in header:
                yield start.line + 1, header[header.index("#"):]
        end, end_line = token.end_mark.index, token.end_mark.line + 1


def tag_lines(text: str, path: str) -> Iterator[tuple[int, str, str]]:
    lines = _yaml_comments(text, path) if is_yaml(path) else enumerate(text.splitlines(), 1)
    for n, line in lines:
        for domain, rid in spec_tags_in(line):
            yield n, domain, rid


def scan(root: Path, code: Iterable[str], tests: Iterable[str], decorators: Iterable[str], markers: Iterable[str]) -> Scan:
    """Code labels under `code`, test labels under `tests`. A path under both counts as a test path."""
    dec, mk = frozenset(decorators), frozenset(markers)
    test_files = set(files(root, tests))
    labels: list[Label] = []
    marks: list[Mark] = []
    for rel in files(root, code):
        if rel in test_files or is_generated(rel):
            continue
        text = _text(root / rel)
        if text is None:
            continue
        if rel.endswith(".py"):
            labels += [lab for fn in functions(root, rel, dec) for lab in fn.labels]
        labels += [Label("spec", rid, rel, None, n, (), domain) for n, domain, rid in tag_lines(text, rel)]
    for rel in sorted(test_files):
        if is_generated(rel):
            continue
        text = _text(root / rel)
        if text is None:
            continue
        if rel.endswith(".py") and (tree := parse(root / rel)) is not None:
            marks += list(marks_in(tree, rel, mk))
        marks += [Mark("spec", rid, rel, None, domain=domain, line=n if is_yaml(rel) else None) for n, domain, rid in tag_lines(text, rel)]
    return Scan(labels, marks)
