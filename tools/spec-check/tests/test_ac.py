"""spec-check ac: the plan's AC table against test tags and e2e `covers` in the given repositories."""

from __future__ import annotations

import textwrap
from pathlib import Path

import pytest

from spec_check import ac as acmod
from spec_check.ac import cases_in, parse_ac_table, parse_plan_header, scan_repo
from spec_check.cli import main

REPO = Path(__file__).resolve().parents[3]

PLAN = """\
# Plan: add export
- **Slug:** add-export
- **Target repos:** svc, ui
- **Requirements:** REQ-1, REQ-2   <!-- active -->
- **Spec records:** shop/calc/vat_rate

## 1. Goal & scope

## 10. Verification

| AC | Basis | Given / When / Then | Verified by |
|---|---|---|---|
| AC-1 | REQ-1 | Given a row, when exported, then the amount excludes VAT | svc: tests/test_export.py::test_vat |
| AC-2 | shop/calc/vat_rate | Given a period, when the rate changes, then the old rate applies | e2e: export-csv (core); ui: src/export.test.ts |
| AC-3 | REQ-2 | Given an error, when export fails, then the log `{ns="a"} \\|= "boom"` stays 0 | signal: `{ns="a"} \\|= "boom"` → 0 for 24 h |

Engineering checks: typecheck, lint.
"""


def write(root: Path, rel: str, text: str) -> None:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(textwrap.dedent(text).lstrip(), encoding="utf-8")


@pytest.fixture
def ws(tmp_path: Path) -> Path:
    write(tmp_path, "docs/plans/add-export.md", PLAN)
    write(tmp_path, "svc/tests/test_export.py", "# ac: add-export#AC-1\ndef test_vat(): ...\n")
    write(tmp_path, "ui/src/export.test.ts", "// ac: add-export#AC-2\nit('exports', () => {});\n")
    write(tmp_path, "ui/e2e/cases/export.yaml", """
        - id: export-csv
          covers: [REQ-1, shop/calc/vat_rate, add-export#AC-2]
        - id: other
    """)
    return tmp_path


def run(ws: Path, capsys: pytest.CaptureFixture[str], *repos: str, plan: str = "add-export", complete: bool = False) -> tuple[int, list[str]]:
    args = ["ac", "--docs", str(ws / "docs"), "--plan", plan] + (["--complete"] if complete else [])
    for r in repos:
        args += ["--repo", f"{r}={ws / r}"]
    code = main(args)
    return code, capsys.readouterr().out.splitlines()


def test_all_tagged_passes(ws, capsys):
    assert run(ws, capsys, "svc", "ui") == (0, [])
    assert run(ws, capsys, "svc", "ui", complete=True) == (0, [])


def test_missing_test_tag(ws, capsys):
    write(ws, "svc/tests/test_export.py", "def test_vat(): ...\n")
    code, out = run(ws, capsys, "svc", "ui")
    assert code == 1
    assert out == ["plans/add-export.md:AC-1: no `ac: add-export#AC-1` tag in svc (svc: tests/test_export.py::test_vat)"]


def test_only_given_repos_are_checked(ws, capsys):
    write(ws, "svc/tests/test_export.py", "def test_vat(): ...\n")
    code, out = run(ws, capsys, "ui")
    assert (code, out) == (0, [])


def test_e2e_case_must_cover_the_ac(ws, capsys):
    write(ws, "ui/e2e/cases/export.yaml", "id: export-csv\ncovers: [REQ-1]\n")
    code, out = run(ws, capsys, "svc", "ui")
    assert code == 1
    assert out == ["plans/add-export.md:AC-2: e2e case export-csv (ui:e2e/cases/export.yaml) does not list add-export#AC-2 in covers"]


def test_one_repo_run_skips_other_repos(ws, capsys):
    assert run(ws, capsys, "svc") == (0, [])


def test_complete_run_needs_every_repo_and_case(ws, capsys):
    code, out = run(ws, capsys, "svc", complete=True)
    assert code == 1
    assert out == [
        "plans/add-export.md:AC-2: e2e case export-csv is not in the given repos (svc)",
        "plans/add-export.md:AC-2: repo ui is not given (ui: src/export.test.ts)",
    ]


def test_tag_for_unknown_ac(ws, capsys):
    write(ws, "svc/tests/test_more.py", "# ac: add-export#AC-7, other-plan#AC-9\n")
    code, out = run(ws, capsys, "svc", "ui")
    assert code == 1
    assert out == ["svc:tests/test_more.py: add-export#AC-7 is not an acceptance criterion of plans/add-export.md"]


def test_docs_and_dependencies_are_not_tags(ws, capsys):
    write(ws, "svc/tests/test_export.py", "def test_vat(): ...\n")
    write(ws, "svc/README.md", "Tag tests with `ac: add-export#AC-1`.\n")
    write(ws, "svc/node_modules/x/index.js", "// ac: add-export#AC-1\n")
    code, out = run(ws, capsys, "svc", "ui")
    assert code == 1 and len(out) == 1 and "AC-1" in out[0]


def test_plan_structure(ws, capsys):
    plan = PLAN.replace("- **Requirements:** REQ-1, REQ-2", "- **Requirements:** REQ-1, REQ-2, REQ-5")
    plan = plan.replace("| AC-3 | REQ-2 |", "| AC-3 | REQ-8 |")
    write(ws, "docs/plans/add-export.md", plan)
    code, out = run(ws, capsys, "svc", "ui")
    assert code == 1
    assert set(out) == {
        "plans/add-export.md:REQ-2: header requirement has no acceptance criterion",
        "plans/add-export.md:REQ-5: header requirement has no acceptance criterion",
        "plans/add-export.md:AC-3: basis REQ-8 is not in the header's Requirements",
    }


def test_duplicate_ac_row_is_reported():
    table = parse_ac_table(PLAN.replace("0 for 24 h |\n", "0 for 24 h |\n| AC-1 | REQ-1 | dup | svc: t |\n"))
    assert [e[1] for e in table.errors] == ["AC-1 is not unique"]


def test_no_table(ws, capsys):
    write(ws, "docs/plans/add-export.md", "# Plan\n- **Slug:** add-export\n\n## 10. Verification\n\n- tests\n")
    code, out = run(ws, capsys, "svc")
    assert code == 1
    assert out == ["plans/add-export.md: section 10 has no acceptance-criteria table (| AC | Basis | Given / When / Then | Verified by |)"]


def test_unknown_plan_and_bad_repo(ws, capsys):
    assert main(["ac", "--docs", str(ws / "docs"), "--plan", "nope"]) == 2
    assert main(["ac", "--docs", str(ws / "docs"), "--plan", "add-export", "--repo", f"svc={ws / 'missing'}"]) == 2


def test_parsers():
    header = parse_plan_header(PLAN)
    assert (header.slug, header.requirements, header.spec_records, header.exception) == ("add-export", ["REQ-1", "REQ-2"], ["shop/calc/vat_rate"], None)
    assert parse_plan_header("- **Kind:** hotfix-followup\n").exception == "hotfix-followup"
    assert parse_plan_header("- **Behaviour:** undefined — question to owner https://t.example.com/q/1\n").exception == "behaviour-undefined"
    rows = parse_ac_table(PLAN).rows
    assert [r.ac for r in rows] == ["AC-1", "AC-2", "AC-3"]
    assert [v.kind for v in rows[1].verified_by] == ["e2e", "test"] and rows[1].verified_by[0].depth == "core"
    assert '|= "boom"' in rows[2].gwt
    assert acmod.test_tags_in("# ac: a#AC-1, a#AC-2\nfrac: a#AC-3 a#AC-4x") == ["a#AC-1", "a#AC-2"]
    assert cases_in("id: x\ncovers:\n  - a#AC-1\n") == [("x", ["a#AC-1"])]


def test_scan_skips_binaries(tmp_path):
    (tmp_path / "blob.bin").write_bytes(b"\0ac: a#AC-1")
    (tmp_path / "t.py").write_text("# ac: a#AC-2\n", encoding="utf-8")
    assert list(scan_repo(tmp_path).tags) == ["a#AC-2"]


def test_shipped_example_plan_is_well_formed(capsys):
    code, out = main(["ac", "--docs", str(REPO), "--plan", "example-add-agent-capability"]), capsys.readouterr().out.splitlines()
    assert (code, out) == (0, [])
