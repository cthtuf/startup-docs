"""spec-check basis: one fixture per failure mode, plus the shipped example."""

from __future__ import annotations

import textwrap
from pathlib import Path

import pytest

from spec_check.cli import main

REPO = Path(__file__).resolve().parents[3]


def write(root: Path, rel: str, text: str) -> None:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(textwrap.dedent(text).lstrip(), encoding="utf-8")


def req(root: Path, product: str, n: int, status: str) -> None:
    write(root, f"requirements/{product}/REQ-{n}.md", f"---\nid: REQ-{n}\ntitle: t\nstatus: {status}\n---\n\n**MUST:** x\n")


@pytest.fixture
def docs(tmp_path: Path) -> Path:
    req(tmp_path, "shop", 1, "active")
    req(tmp_path, "shop", 2, "proposed")
    req(tmp_path, "shop", 3, "superseded")
    req(tmp_path, "all", 9, "active")
    write(tmp_path, "plans/README.md", "# plans\n")
    write(tmp_path, "plans/add-export.md", "# Plan\n")
    return tmp_path


def quantity(basis: str, status: str = "active") -> str:
    head = f'- id: q1\n  name: Q\n  unit: "%"\n  definition: d\n  status: {status}\n  basis:\n'
    return head + textwrap.indent(textwrap.dedent(basis).strip(), "    ") + "\n"


def run(docs: Path, capsys: pytest.CaptureFixture[str], *extra: str) -> tuple[int, list[str]]:
    code = main(["basis", "--docs", str(docs), *extra])
    return code, capsys.readouterr().out.splitlines()


def test_shipped_example_passes(capsys):
    code, out = run(REPO, capsys)
    assert (code, out) == (0, [])


def test_valid_basis_passes(docs, capsys):
    write(docs, "spec/shop/calc/quantities.yaml", quantity("""
        - req: REQ-1
        - req: REQ-9
        - plan: add-export#9
        - decision: https://tracker.example.com/d/1
          note: why
    """))
    assert run(docs, capsys) == (0, [])


@pytest.mark.parametrize(
    "basis, message",
    [
        ("", "no basis"),
        ("Plan add-export, section 9", "basis must be a non-empty list"),
        ("- see plan add-export", "free text"),
        ("- req: REQ-1\n  plan: add-export#1", "exactly one of"),
        ("- req: 12", "is not REQ-<n>"),
        ("- plan: add-export", "is not <slug>#<section>"),
        ("- decision: tracker/d/1", "is not an http(s) URL"),
    ],
)
def test_unstructured_basis_fails(docs, capsys, basis, message):
    write(docs, "spec/shop/calc/quantities.yaml", quantity(basis))
    code, out = run(docs, capsys)
    assert code == 1
    assert len(out) == 1 and out[0].startswith("spec/shop/calc/quantities.yaml:q1: ") and message in out[0]


def test_missing_req_fails(docs, capsys):
    write(docs, "spec/shop/calc/quantities.yaml", quantity("- req: REQ-7"))
    assert run(docs, capsys) == (1, ["spec/shop/calc/quantities.yaml:q1: REQ-7 is not in requirements/shop/ or requirements/all/"])


def test_req_of_another_product_is_not_found(docs, capsys):
    req(docs, "other", 7, "active")
    write(docs, "spec/shop/calc/quantities.yaml", quantity("- req: REQ-7"))
    assert run(docs, capsys)[0] == 1


@pytest.mark.parametrize(
    "record_status, req_n, ok",
    [
        ("active", 1, True),
        ("active", 2, False),  # proposed REQ
        ("active", 3, False),  # superseded REQ
        ("proposed", 1, True),
        ("proposed", 2, True),
        ("proposed", 3, False),
        ("superseded", 3, True),
    ],
)
def test_req_status(docs, capsys, record_status, req_n, ok):
    write(docs, "spec/shop/calc/quantities.yaml", quantity(f"- req: REQ-{req_n}", record_status))
    code, out = run(docs, capsys)
    assert code == (0 if ok else 1)
    if not ok:
        assert f"{record_status} record cites REQ-{req_n}" in out[0]


def test_missing_plan_fails(docs, capsys):
    write(docs, "spec/shop/calc/quantities.yaml", quantity("- plan: no-such-plan#3"))
    assert run(docs, capsys) == (1, ["spec/shop/calc/quantities.yaml:q1: plan 'no-such-plan' is not in plans/"])


def test_principle_needs_basis(docs, capsys):
    write(docs, "spec/shop/calc/principles.yaml", "- id: P1\n  statement: s\n  status: active\n")
    assert run(docs, capsys) == (1, ["spec/shop/calc/principles.yaml:P1: no basis"])


def test_vocabulary_needs_no_basis(docs, capsys):
    write(docs, "spec/shop/calc/surfaces.yaml", "- id: screen\n  name: Screen\n")
    assert run(docs, capsys) == (0, [])


@pytest.mark.parametrize(
    "rel, text, message",
    [
        ("spec/shop/calc/quantities.yaml", "- id: q1\n  basis: [{req: REQ-1}]\n", "status must be one of"),
        ("spec/shop/calc/quantities.yaml", "- name: no id\n", "no 'id'"),
        ("spec/shop/calc/quantities.yaml", "id: q1\n", "must be a YAML list"),
        ("spec/shop/calc/quantities.yaml", "- [unclosed\n", "invalid YAML"),
        ("spec/shop/calc/extra.yaml", "- id: x\n", "file not in profile"),
        ("spec/shop/nosuch/records.yaml", "- id: x\n", "unknown profile"),
    ],
)
def test_malformed_spec_fails(docs, capsys, rel, text, message):
    write(docs, rel, text)
    code, out = run(docs, capsys)
    assert code == 1 and len(out) == 1 and message in out[0]


def test_duplicate_id_fails(docs, capsys):
    write(docs, "spec/shop/calc/quantities.yaml", quantity("- req: REQ-1") + quantity("- req: REQ-1"))
    assert run(docs, capsys) == (1, ["spec/shop/calc/quantities.yaml:q1: duplicate id"])


def test_product_filter(docs, capsys):
    write(docs, "spec/shop/calc/quantities.yaml", quantity("- req: REQ-1"))
    write(docs, "spec/other/calc/quantities.yaml", quantity("- req: REQ-1"))
    assert run(docs, capsys, "--product", "shop") == (0, [])
    assert run(docs, capsys)[0] == 1


def test_unknown_product_is_usage_error(docs, capsys):
    (docs / "spec").mkdir()
    assert main(["basis", "--docs", str(docs), "--product", "nope"]) == 2


def test_no_spec_dir_is_usage_error(tmp_path):
    assert main(["basis", "--docs", str(tmp_path)]) == 2
