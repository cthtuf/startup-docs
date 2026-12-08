"""The `access` profile: norm checks (conflicts, the stated default, references), the service check, matrix, MAP.

The shipped example (spec/example/access/ with requirements/example/) is the docs side; the service fixture
fixtures/access-service/ binds it. Each negative test changes one thing and names the finding it expects.
"""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest
import yaml

from spec_check.cli import main
from spec_check.service import open_service

REPO = Path(__file__).resolve().parents[3]
FIXTURE = Path(__file__).parent / "fixtures" / "access-service"
TASK = "https://tracker.example.com/task/7"


def git(root: Path, *args: str) -> str:
    return subprocess.run(["git", "-C", str(root), *args], check=True, capture_output=True, text=True).stdout.strip()


def make_docs(root: Path, edit: dict[str, object] | None = None) -> str:
    """The shipped example access norm + requirements in a git checkout; `edit` replaces files (None deletes)."""
    shutil.copytree(REPO / "spec/example/access", root / "spec/example/access")
    shutil.copytree(REPO / "requirements/example", root / "requirements/example")
    for rel, content in (edit or {}).items():
        path = root / rel
        if content is None:
            path.unlink()
        else:
            path.write_text(content if isinstance(content, str) else yaml.safe_dump(content, sort_keys=False), encoding="utf-8")
    git(root, "init", "-q")
    git(root, "add", "-A")
    git(root, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "norm")
    return git(root, "rev-parse", "HEAD")


def rules(**changes: dict) -> list[dict]:
    """The example rules with fields of some rules replaced (`{"<id>": {...}}`); a value None drops the field."""
    found = yaml.safe_load((REPO / "spec/example/access/rules.yaml").read_text(encoding="utf-8"))
    for r in found:
        for k, v in changes.get(r["id"], {}).items():
            if v is None:
                r.pop(k, None)
            else:
                r[k] = v
    return found


def setup(tmp_path: Path, docs_edit: dict | None = None, block: dict | None = None, files: dict[str, str] | None = None) -> tuple[Path, Path]:
    docs, svc = tmp_path / "docs", tmp_path / "svc"
    sha = make_docs(docs, docs_edit)
    shutil.copytree(FIXTURE, svc)
    binding = yaml.safe_load((svc / "spec-binding.yaml").read_text(encoding="utf-8").replace("DOCS_SHA", sha))
    if block is not None:
        binding["domains"]["access"] = block
    (svc / "spec-binding.yaml").write_text(yaml.safe_dump(binding, sort_keys=False), encoding="utf-8")
    for rel, text in (files or {}).items():
        (svc / rel).write_text(text, encoding="utf-8")
    return svc, docs


def problems(svc: Path, docs: Path) -> list[str]:
    service, findings, errors = open_service(svc, docs)
    assert service is not None, (findings, errors)
    out = [str(f) for f in findings]
    for ctx in service.contexts:
        out += [str(f) for f in ctx.plugin.check_norm(service.docs, ctx.norm) + ctx.plugin.check(ctx)]
    return out


def norm_findings(tmp_path: Path, edit: dict) -> list[str]:
    docs = tmp_path / "docs"
    make_docs(docs, edit)
    from spec_check import norm
    from spec_check.load import Docs

    return [str(f) for f in norm.run(Docs(docs), "example")]


# --- The example ---------------------------------------------------------------------------------------------


def test_the_example_service_is_clean(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    svc, docs = setup(tmp_path)

    assert problems(svc, docs) == []
    assert main(["check", "--service", str(svc), "--docs", str(docs)]) == 0, capsys.readouterr().out


def test_matrix_and_map_work_through_the_profile(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    svc, docs = setup(tmp_path)

    assert main(["matrix", "--service", str(svc), "--docs", str(docs), "--format", "json"]) == 0
    data = json.loads(capsys.readouterr().out)
    rows = {r["req"]: r for r in data["rows"]}
    assert [r["ref"] for r in rows["REQ-2"]["records"]] == [
        "example/access/default", "example/access/member_reads_own_invoices",
        "example/access/accountant_edits_draft_invoices", "example/access/issued_invoices_are_not_edited",
    ]
    assert rows["REQ-2"]["verified"] and data["not_verified"] == ["REQ-1"]  # REQ-1 is the calc example's

    out = tmp_path / "out"
    assert main(["map", "--service", str(svc), "--docs", str(docs), "--out", str(out)]) == 0
    text = (out / "spec/example/access/MAP.invoices.md").read_text(encoding="utf-8")
    assert text.startswith("# Map: example/access — invoices\n")
    assert "| `default` | deny |" in text
    assert "| Accountant | default | allow `accountant_edits_draft_invoices` (if)<br>deny `issued_invoices_are_not_edited` (if) |" in text
    assert "| `member_reads_own_invoices` | member | read | invoice | allow | same_organization = true | active | `app/policy.py::can_read` | allow, deny |" in text
    assert "## Verification matrix" in text


def test_impact_lists_rules_on_the_same_resource_and_action(tmp_path: Path) -> None:
    from spec_check import impact

    svc, docs = setup(tmp_path)
    service = open_service(svc, docs)[0]
    lines = (svc / "app/policy.py").read_text().splitlines()
    n = next(i for i, line in enumerate(lines, 1) if "draft" in line and "return" in line)

    found = impact.impact(service, {"app/policy.py": {n}})
    text = impact.report(service, found)

    assert found.touched == {"access": {"accountant_edits_draft_invoices": ["app/policy.py::can_edit"]}}
    assert "### Rules on the same resource and action" in text and "`example/access/issued_invoices_are_not_edited`" in text


# --- Norm checks ---------------------------------------------------------------------------------------------


def test_opposite_effects_with_overlapping_conditions_conflict(tmp_path: Path) -> None:
    overlapping = rules(issued_invoices_are_not_edited={"conditions": {"invoice_state": ["draft", "issued"]}})
    found = norm_findings(tmp_path, {"spec/example/access/rules.yaml": overlapping})

    assert found == [
        "spec/example/access/rules.yaml:issued_invoices_are_not_edited: conflicts with 'accountant_edits_draft_invoices': "
        "same subject, action and resource, opposite effects, overlapping conditions"
    ]


def test_a_missing_condition_is_open_and_overlaps(tmp_path: Path) -> None:
    found = norm_findings(tmp_path, {"spec/example/access/rules.yaml": rules(issued_invoices_are_not_edited={"conditions": None})})

    assert any("conflicts with 'accountant_edits_draft_invoices'" in f for f in found)


def test_a_proposed_rule_does_not_conflict(tmp_path: Path) -> None:
    proposed = rules(issued_invoices_are_not_edited={"conditions": None, "status": "proposed"})

    assert norm_findings(tmp_path, {"spec/example/access/rules.yaml": proposed}) == []


def test_deny_by_default_is_stated(tmp_path: Path) -> None:
    assert norm_findings(tmp_path, {"spec/example/access/default.yaml": None}) == [
        "spec/example/access/default.yaml: deny-by-default is not stated: an active record with effect: deny is required"
    ]
    allow = yaml.safe_load((REPO / "spec/example/access/default.yaml").read_text())
    allow[0]["effect"] = "allow"
    assert norm_findings(tmp_path / "2", {"spec/example/access/default.yaml": allow}) == [
        "spec/example/access/default.yaml:default: the default must be deny: allow what a rule names, deny the rest"
    ]


def test_subject_resource_action_and_effect_are_checked(tmp_path: Path) -> None:
    bad = rules(member_reads_own_invoices={"subject": "guest", "action": "delete", "effect": "maybe"},
                accountant_edits_draft_invoices={"resource": "contract", "conditions": {"state": []}})
    found = norm_findings(tmp_path, {"spec/example/access/rules.yaml": bad})

    where = "spec/example/access/rules.yaml"
    assert found == [
        f"{where}:member_reads_own_invoices: effect must be allow or deny",
        f"{where}:member_reads_own_invoices: subject 'guest' is not in subjects.yaml",
        f"{where}:member_reads_own_invoices: action 'delete' is not an action of resource 'invoice'",
        f"{where}:accountant_edits_draft_invoices: resource 'contract' is not in resources.yaml",
        f"{where}:accountant_edits_draft_invoices: conditions must map attributes to a value or a non-empty list of values",
    ]


# --- Service checks ------------------------------------------------------------------------------------------


def test_an_active_rule_needs_an_allow_or_deny_test(tmp_path: Path) -> None:
    checks = (FIXTURE / "checks/access_checks.py").read_text().replace('@pytest.mark.access("issued_invoices_are_not_edited")\n', "")
    svc, docs = setup(tmp_path, files={"checks/access_checks.py": checks})

    assert problems(svc, docs) == ["example/access/issued_invoices_are_not_edited: rule 'issued_invoices_are_not_edited': no allow or deny test"]


def test_an_active_rule_needs_an_enforcement_point(tmp_path: Path) -> None:
    code = (FIXTURE / "app/policy.py").read_text().replace('@access("member_reads_own_invoices")\n', "")
    svc, docs = setup(tmp_path, files={"app/policy.py": code})
    assert problems(svc, docs) == ["example/access/member_reads_own_invoices: no enforcement point: no labelled code, no enforced_by and no deviation"]

    svc, docs = setup(tmp_path / "2", block={"rules": {"member_reads_own_invoices": {"enforced_by": ["app/policy.py::can_read"]}}},
                      files={"app/policy.py": code})
    assert problems(svc, docs) == []


def test_a_deviation_needs_its_strict_xfail_test(tmp_path: Path) -> None:
    block = {"rules": {"issued_invoices_are_not_edited": {"deviations": [{"task": TASK, "note": "Paid invoices are editable."}]}}}
    svc, docs = setup(tmp_path, block=block)
    assert problems(svc, docs) == [
        f"spec-binding.yaml:domains.access.rules.issued_invoices_are_not_edited: deviation {TASK} has no test of kind "
        "'deviation' with a strict xfail (raises=AssertionError) and this task as reason"
    ]

    test = f'''

@pytest.mark.access("issued_invoices_are_not_edited", kind="deviation")
@pytest.mark.xfail(strict=True, raises=AssertionError, reason="{TASK}")
def test_paid_invoice_is_refused() -> None: ...
'''
    svc, docs = setup(tmp_path / "2", block=block, files={"checks/access_checks.py": (FIXTURE / "checks/access_checks.py").read_text() + test})
    assert problems(svc, docs) == []


def test_unknown_labels_kinds_and_binding_keys(tmp_path: Path) -> None:
    checks = (FIXTURE / "checks/access_checks.py").read_text() + '\n\n@pytest.mark.access("nobody", kind="maybe")\ndef test_x() -> None: ...\n'
    svc, docs = setup(tmp_path, block={"rules": {"ghost": {"tests": "todo"}}}, files={"checks/access_checks.py": checks})

    assert problems(svc, docs) == [
        "spec-binding.yaml:domains.access.rules.ghost: no record 'ghost' in spec/example/access/",
        "spec-binding.yaml:domains.access.rules.ghost: unknown key 'tests'",
        "checks/access_checks.py::test_x: test label: no record 'nobody' in spec/example/access/",
        "checks/access_checks.py::test_x: test kind 'maybe' is not one of definition, allow, deny, deviation",
    ]
