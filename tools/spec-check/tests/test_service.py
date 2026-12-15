"""spec-check against a service: binding, labels, the calc profile's checks, matrix, MAP, impact, golden.

A tiny invented product `shop`: two quantities (`rate` → `net`), one principle, two surfaces. Each test
changes one thing and names the finding it expects.
"""

from __future__ import annotations

import json
import subprocess
import textwrap
from pathlib import Path

import pytest
import yaml

from spec_check import impact, labels
from spec_check.cli import main
from spec_check.profiles import calc_golden as golden
from spec_check.runtime import ATTR, calc
from spec_check.service import open_service

TASK = "https://tracker.example.com/task/1"

PRINCIPLES = """
- id: P1
  name: Code computes numbers
  statement: Numbers are computed by code.
  basis:
    - req: REQ-1
  status: active
"""
SURFACES = """
- id: overview
  name: Overview
- id: report
  name: Report
"""
STAGES = """
- id: tariff
  name: Tariff
- id: money
  name: Money
"""
QUANTITIES = """
- id: rate
  name: Rate
  stage: tariff
  unit: share
  definition: The rate on the date.
  basis:
    - req: REQ-1
  principles: [P1]
  status: active
- id: net
  name: Net amount
  stage: tariff
  unit: currency
  definition: The amount divided by one plus the rate.
  basis:
    - req: REQ-2
  depends_on: [rate]
  shown_on: [overview, report]
  status: active
"""
CODE = """
from spec_check.runtime import calc


@calc("rate")
def rate() -> float:
    return 0.2


class Bill:
    @property
    @calc("net", on=("overview",))
    def net(self) -> float:
        return 100 / (1 + rate())


def helper() -> int:
    return 1
"""
BINDING = {
    "paths": {"code": ["app"], "tests": ["tests"]},
    "domains": {
        "calc": {
            "probes": "tests/calc/probes.py",
            "watch": ["app/"],
            "surfaces": {"overview": {"code": "app/overview.py"}, "report": {"code": "app/report.py"}},
            "principles": {"P1": {"tests": "todo"}},
            "quantities": {"rate": {"tests": "todo"}, "net": {"tests": "todo"}},
        }
    },
}


def write(root: Path, files: dict[str, str]) -> None:
    for name, text in files.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(textwrap.dedent(text).lstrip("\n"), encoding="utf-8")


def git(root: Path, *args: str) -> str:
    return subprocess.run(["git", "-C", str(root), *args], check=True, capture_output=True, text=True).stdout.strip()


def make_docs(root: Path, quantities: str = QUANTITIES, **extra: str) -> str:
    """A docs checkout with the shop norm, committed; → its HEAD sha."""
    files = {
        "spec/shop/calc/principles.yaml": PRINCIPLES,
        "spec/shop/calc/surfaces.yaml": SURFACES,
        "spec/shop/calc/stages.yaml": STAGES,
        "spec/shop/calc/quantities.yaml": quantities,
        "requirements/shop/REQ-1.md": "---\nid: REQ-1\ntitle: Rates\nstatus: active\n---\n\n**MUST:** x\n",
        "requirements/shop/REQ-2.md": "---\nid: REQ-2\ntitle: Net\nstatus: active\n---\n\n**MUST:** y\n",
        "requirements/shop/REQ-3.md": "---\nid: REQ-3\ntitle: Export\nstatus: active\n---\n\n**MUST:** z\n",
        **extra,
    }
    write(root, files)
    if not (root / ".git").exists():
        git(root, "init", "-q")
    git(root, "add", "-A")
    git(root, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "norm", "--allow-empty")
    return git(root, "rev-parse", "HEAD")


def no_probes(quantities: str) -> str:
    pairs = [(q["id"], s) for q in yaml.safe_load(quantities) for s in q.get("shown_on", [])]
    return "".join(f'no_probe("{q}", "{s}", "not shown as a number")\n' for q, s in pairs)


def make_service(root: Path, sha: str, binding: dict | None = None, quantities: str = QUANTITIES, **files: str) -> None:
    b = {"docs": {"repo": "acme/docs", "sha": sha}, "product": "shop", "service": "svc", **(binding or BINDING)}
    names = {"code": "app/overview.py", "test": "tests/test_some.py", "probes": "tests/calc/probes.py"}
    base = {"app/overview.py": CODE, "app/report.py": "", "tests/test_some.py": ""}
    written = base | {names.get(k, k): v for k, v in files.items()}
    written.setdefault("tests/calc/probes.py", no_probes(quantities))
    write(root, written)
    (root / "spec-binding.yaml").write_text(yaml.safe_dump(b, sort_keys=False), encoding="utf-8")


def setup(tmp_path: Path, *, quantities: str = QUANTITIES, binding: dict | None = None, **files: str) -> tuple[Path, Path]:
    docs, svc = tmp_path / "docs", tmp_path / "svc"
    sha = make_docs(docs, quantities)
    make_service(svc, sha, binding, quantities, **files)
    return svc, docs


def problems(svc: Path, docs: Path) -> list[str]:
    service, findings, errors = open_service(svc, docs)
    assert service is not None, (findings, errors)
    out = [str(f) for f in findings]
    for ctx in service.contexts:
        out += [str(f) for f in ctx.plugin.check_norm(service.docs, ctx.norm) + ctx.plugin.check(ctx)]
    return out


def bind(**quantities: dict) -> dict:
    """BINDING with the quantities block replaced."""
    b = json.loads(json.dumps(BINDING))
    b["domains"]["calc"]["quantities"] = quantities
    return b


RATE_TEST = """
import pytest


@pytest.mark.calc("rate")
def test_rate() -> None: ...
"""
DEVIATION_TEST = RATE_TEST + f"""

@pytest.mark.calc("rate", kind="deviation")
@pytest.mark.xfail(strict=True, raises=AssertionError, reason="{TASK}")
def test_rate_by_definition() -> None: ...
"""
DEVIATION = {"task": TASK, "note": "The rate is stale."}


# --- The runtime label ------------------------------------------------------------------------------------------


def test_label_keeps_the_function_and_remembers_records() -> None:
    def plain() -> int:
        return 7

    marked = calc("b")(calc("a", on=("overview",))(plain))

    assert marked is plain and marked() == 7
    assert getattr(marked, ATTR) == (("calc", "a", ("overview",)), ("calc", "b", ()))


# --- Scan -------------------------------------------------------------------------------------------------------


def test_scan_finds_labels_with_class_and_surfaces(tmp_path: Path) -> None:
    svc, docs = setup(tmp_path)
    ctx = open_service(svc, docs)[0].contexts[0]

    assert [(m.id, m.on, m.ref) for m in ctx.labels] == [("rate", (), "app/overview.py::rate"), ("net", ("overview",), "app/overview.py::Bill.net")]


def test_scan_finds_marks_on_tests_classes_modules_and_tags(tmp_path: Path) -> None:
    test = """
    import pytest

    pytestmark = [pytest.mark.principle("P1"), pytest.mark.postgres]


    @pytest.mark.calc("rate", "net")
    def test_one() -> None: ...


    @pytest.mark.calc("net")
    class TestGroup:
        def test_two(self) -> None: ...
    """
    svc, docs = setup(tmp_path, test=test, **{"tests/ui/net.test.ts": "// spec: calc/net\nit('net', () => {});\n"})
    ctx = open_service(svc, docs)[0].contexts[0]

    assert {(m.name, m.id, m.test) for m in ctx.marks} == {
        ("principle", "P1", None), ("calc", "rate", "test_one"), ("calc", "net", "test_one"),
        ("calc", "net", "TestGroup"), ("spec", "net", None),
    }


def test_scan_reads_kind_and_the_reason_of_a_strict_xfail(tmp_path: Path) -> None:
    svc, docs = setup(tmp_path, binding=bind(rate={"deviations": [DEVIATION]}, net={"tests": "todo"}), test=DEVIATION_TEST)
    ctx = open_service(svc, docs)[0].contexts[0]

    assert [(m.test, m.kind, m.xfail) for m in ctx.marks] == [("test_rate", "definition", None), ("test_rate_by_definition", "deviation", TASK)]


def test_patterns_find_tags_and_label_calls() -> None:
    assert labels.spec_tags_in("# spec: calc/rate, calc/net\n// spec:calc/P1") == [("calc", "rate"), ("calc", "net"), ("calc", "P1")]
    assert labels.candidate_ids('@calc("rate", on=("overview",))') == {"rate", "overview"}
    assert labels.candidate_ids('@pytest.mark.calc("rate", "net", kind="variants")') == {"rate", "net", "variants"}
    assert labels.candidate_ids("respec: calc/x and a(b)") == set()


# --- Check: the consistent service and the norm -----------------------------------------------------------------


def test_consistent_service_has_no_problems(tmp_path: Path) -> None:
    assert problems(*setup(tmp_path)) == []


@pytest.mark.parametrize(
    ("change", "expected"),
    [
        (("depends_on: [rate]", "depends_on: [gone]"), "net: depends_on: no such 'gone'"),
        (("principles: [P1]", "principles: [P9]"), "rate: principles: no such 'P9'"),
        (("shown_on: [overview, report]", "shown_on: [nowhere]"), "net: shown_on: no such 'nowhere'"),
        (("stage: tariff\n  unit: share", "stage: money\n  unit: share"), "net: stage 'tariff' depends on the later stage 'money' ('rate')"),
        (("stage: tariff\n  unit: share", "stage: later\n  unit: share"), "rate: stage 'later' is not in stages.yaml"),
        (("stage: tariff\n  unit: share", "unit: share"), "rate: an active quantity needs a stage"),
    ],
)
def test_broken_norm_is_reported(tmp_path: Path, change: tuple[str, str], expected: str) -> None:
    assert change[0] in QUANTITIES
    found = problems(*setup(tmp_path, quantities=QUANTITIES.replace(*change)))

    assert any(expected in line for line in found), found


def test_quantity_depending_on_itself_is_reported(tmp_path: Path) -> None:
    looped = QUANTITIES.replace("principles: [P1]", "principles: [P1]\n  depends_on: [net]")

    assert any("rate: depends on itself through depends_on" in x for x in problems(*setup(tmp_path, quantities=looped)))


def test_active_quantity_depends_on_active_ones_only(tmp_path: Path) -> None:
    proposed = QUANTITIES.replace("principles: [P1]\n  status: active", "principles: [P1]\n  status: proposed")

    found = problems(*setup(tmp_path, quantities=proposed, binding=bind(net={"tests": "todo"})))

    assert any("net: depends_on: 'rate' is proposed" in x for x in found), found


def test_record_layout_is_block_style(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    flow = QUANTITIES.replace("- id: rate\n  name: Rate", "- name: Rate\n  id: rate")
    make_docs(tmp_path, flow)

    assert main(["norm", "--docs", str(tmp_path)]) == 1
    assert "every record must start with a '- id: <id>' line" in capsys.readouterr().out


# --- Check: the binding ------------------------------------------------------------------------------------------


def test_docs_must_be_at_the_pinned_sha(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    svc, docs = setup(tmp_path)
    make_docs(docs, QUANTITIES, **{"README.md": "moved on\n"})

    assert main(["check", "--service", str(svc), "--docs", str(docs)]) == 2
    assert "the binding pins" in capsys.readouterr().err
    assert main(["check", "--service", str(svc), "--docs", str(docs), "--allow-sha-mismatch"]) == 0
    assert "warning:" in capsys.readouterr().err


def test_binding_needs_its_generic_fields(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    svc, docs = setup(tmp_path)
    (svc / "spec-binding.yaml").write_text("docs: {repo: acme, sha: abc}\nproduct: shop\n", encoding="utf-8")

    assert main(["check", "--service", str(svc), "--docs", str(docs)]) == 1
    out = capsys.readouterr().out
    assert "docs.repo: must be <owner>/<repo>" in out and "docs.sha: must be the full" in out and "paths: needs code:" in out


@pytest.mark.parametrize(
    ("binding", "expected"),
    [
        (bind(gone={}, rate={"tests": "todo"}, net={"tests": "todo"}), "quantities.gone: no quantity 'gone'"),
        (bind(rate={"tests": "todo", "deviations": [{"task": "later", "note": "x"}]}, net={"tests": "todo"}), "deviation 1: task must be the http(s) link"),
        (bind(rate={"tests": "yes"}, net={"tests": "todo"}), "tests: the only value is 'todo'"),
        (bind(rate={"tests": "todo", "params": ["app.nowhere:X"]}, net={"tests": "todo"}), "param 'app.nowhere:X' is not in the code"),
    ],
)
def test_broken_binding_is_reported(tmp_path: Path, binding: dict, expected: str) -> None:
    found = problems(*setup(tmp_path, binding=binding))

    assert any(expected in line for line in found), found


def test_params_resolve_statically_through_reexports_and_classes(tmp_path: Path) -> None:
    files = {
        "app/limits/__init__.py": "from .values import LIMIT\n",
        "app/limits/values.py": "LIMIT = 10 ** 3\n\n\nclass Config:\n    gap: float = 0.5\n",
    }
    params = ["app.limits:LIMIT", "app.limits.values:Config.gap"]
    svc, docs = setup(tmp_path, binding=bind(rate={"tests": "todo", "params": params}, net={"tests": "todo"}), **files)

    from spec_check.profiles.calc import param_value

    assert [param_value(svc, p) for p in params] == [(True, 1000), (True, 0.5)]
    assert param_value(svc, "app.limits.values:Config.nope") == (False, None)
    assert problems(svc, docs) == []


def test_missing_surface_code_is_reported(tmp_path: Path) -> None:
    b = json.loads(json.dumps(BINDING))
    b["domains"]["calc"]["surfaces"]["report"]["code"] = "app/gone.py"

    assert any("surfaces.report: path 'app/gone.py' does not exist" in x for x in problems(*setup(tmp_path, binding=b)))


# --- Check: labels and implementations ---------------------------------------------------------------------------


def test_label_of_unknown_quantity_is_reported(tmp_path: Path) -> None:
    found = problems(*setup(tmp_path, code=CODE.replace('@calc("rate")', '@calc("ratio")')))

    assert "app/overview.py::rate: label of quantity 'ratio', which is not in spec/shop/calc/" in found
    assert "shop/calc/rate: no labelled implementation, no param and no deviation" in found


def test_a_deviation_stands_for_a_missing_implementation(tmp_path: Path) -> None:
    deviated = bind(rate={"tests": "todo", "deviations": [{**DEVIATION, "awaits": "decision"}]}, net={"tests": "todo"})

    assert problems(*setup(tmp_path, binding=deviated, code=CODE.replace('@calc("rate")\n', ""))) == []


def test_label_on_surface_where_quantity_is_not_shown_is_reported(tmp_path: Path) -> None:
    found = problems(*setup(tmp_path, code=CODE.replace('on=("overview",)', 'on=("assistant",)')))

    assert "app/overview.py::Bill.net: on: 'assistant' is not in shown_on of 'net'" in found


def test_second_implementation_needs_variants_or_deviation(tmp_path: Path) -> None:
    second = CODE + '\n\n@calc("rate")\ndef other_rate() -> float:\n    return 0.22\n'
    waiting = bind(rate={"tests": "todo", "deviations": [{**DEVIATION, "awaits": "decision"}]}, net={"tests": "todo"})

    assert any("rate: several implementations" in x for x in problems(*setup(tmp_path / "a", code=second)))
    assert problems(*setup(tmp_path / "b", code=second, binding=waiting)) == []


def test_label_on_a_superseded_record_names_the_new_one(tmp_path: Path) -> None:
    moved = QUANTITIES.replace(
        "principles: [P1]\n  status: active",
        "principles: [P1]\n  status: superseded\n  superseded_by: rate2\n- id: rate2\n  name: Rate\n  stage: tariff\n"
        "  unit: share\n  definition: The rate.\n  basis:\n    - req: REQ-1\n  status: active",
    ).replace("depends_on: [rate]", "depends_on: [rate2]")
    found = problems(*setup(tmp_path, quantities=moved, binding=bind(rate2={"params": []}, net={"tests": "todo"})))

    assert "app/overview.py::rate: 'rate' is superseded: move the label to 'rate2'" in found


def test_excluded_record_is_another_services(tmp_path: Path) -> None:
    b = bind(net={"tests": "todo"})
    b["domains"]["calc"]["exclude"] = ["rate"]

    assert problems(*setup(tmp_path, binding=b, code=CODE.replace('@calc("rate")\n', ""))) == []


# --- Check: tests, kinds, deviations, variants -------------------------------------------------------------------

TESTED = bind(net={"tests": "todo"})


def test_every_active_record_is_tested_or_todo(tmp_path: Path) -> None:
    found = problems(*setup(tmp_path, binding=bind(net={"tests": "todo"})))

    assert "spec-binding.yaml:domains.calc.quantities.rate: quantity 'rate': no labelled test and no 'tests: todo'" in found


def test_todo_must_go_once_a_marked_test_appears(tmp_path: Path) -> None:
    assert problems(*setup(tmp_path, test=RATE_TEST)) == [
        "spec-binding.yaml:domains.calc.quantities.rate: quantity 'rate': a labelled test exists, remove 'tests: todo'"
    ]


def test_a_spec_tag_in_another_language_is_a_test(tmp_path: Path) -> None:
    assert problems(*setup(tmp_path, binding=TESTED, **{"tests/ui/rate.test.ts": "// spec: calc/rate\n"})) == []


def test_deviation_and_its_strict_xfail_test_live_as_a_pair(tmp_path: Path) -> None:
    deviated = bind(rate={"deviations": [DEVIATION]}, net={"tests": "todo"})

    paired = problems(*setup(tmp_path / "a", binding=deviated, test=DEVIATION_TEST))
    no_test = problems(*setup(tmp_path / "b", binding=deviated, test=RATE_TEST))
    no_entry = problems(*setup(tmp_path / "c", binding=TESTED, test=DEVIATION_TEST))
    weak = [problems(*setup(tmp_path / n, binding=deviated, test=DEVIATION_TEST.replace(part, "")))
            for n, part in (("d", "strict=True, "), ("e", "raises=AssertionError, "))]

    assert paired == []
    assert no_test == [f"spec-binding.yaml:domains.calc.quantities.rate: deviation {TASK} has no test of kind 'deviation' "
                       "with a strict xfail (raises=AssertionError) and this task as reason"]
    assert no_entry == ["tests/test_some.py::test_rate_by_definition: deviation test of 'rate' without a strict xfail "
                        "whose reason is a task from its deviations"]
    assert [len(x) for x in weak] == [2, 2]


def test_deviation_that_awaits_a_decision_needs_no_test(tmp_path: Path) -> None:
    waiting = bind(rate={"deviations": [{**DEVIATION, "awaits": "decision"}]}, net={"tests": "todo"})

    assert problems(*setup(tmp_path, binding=waiting, test=RATE_TEST)) == []


def test_only_a_definition_test_removes_todo(tmp_path: Path) -> None:
    deviated = bind(rate={"tests": "todo", "deviations": [DEVIATION]}, net={"tests": "todo"})
    only_deviation = DEVIATION_TEST.replace(RATE_TEST, "import pytest\n")

    assert problems(*setup(tmp_path, binding=deviated, test=only_deviation)) == [
        "spec-binding.yaml:domains.calc.quantities.rate: quantity 'rate': a labelled test exists, remove 'tests: todo'",
        "spec-binding.yaml:domains.calc.quantities.rate: quantity 'rate': tests exist, but no definition test",
    ]


def test_variants_need_a_test_that_compares_implementations(tmp_path: Path) -> None:
    varied = bind(rate={"variants": "Two rates by design."}, net={"tests": "todo"})
    compared = RATE_TEST + '\n\n@pytest.mark.calc("rate", kind="variants")\ndef test_rates_agree() -> None: ...\n'

    assert problems(*setup(tmp_path / "a", binding=varied, test=RATE_TEST)) == [
        "spec-binding.yaml:domains.calc.quantities.rate: variants without a test of kind 'variants'"
    ]
    assert problems(*setup(tmp_path / "b", binding=varied, test=compared)) == []


def test_unknown_kind_and_unknown_quantity_of_a_test(tmp_path: Path) -> None:
    odd = RATE_TEST.replace('calc("rate")', 'calc("rate", kind="smoke")') + '\n\n@pytest.mark.calc("ratio")\ndef test_x() -> None: ...\n'

    found = problems(*setup(tmp_path, binding=TESTED, test=odd))

    assert "tests/test_some.py::test_rate: test kind 'smoke' is not one of definition, variants, deviation" in found
    assert "tests/test_some.py::test_x: test label: no quantity 'ratio' in spec/shop/calc/" in found


# --- Probe registry and golden -----------------------------------------------------------------------------------

WAITING = bind(rate={"tests": "todo"}, net={"tests": "todo", "deviations": [{"task": TASK, "note": "With tax.", "awaits": "decision"}]})
PROBES = f"""
SHARED = "one reason for two pairs"


@probe("net", "overview", breaks={{"P1": "{TASK}"}})
def net_on_overview(demo):
    return {{}}


@reference("net")
def net_by_definition(demo):
    return {{}}


no_probe("net", "report", SHARED)
"""
WITH_P1 = QUANTITIES.replace("depends_on: [rate]", "depends_on: [rate]\n  principles: [P1]")


def golden_for(svc: Path, **change: list[str]) -> str:
    from spec_check.profiles.calc import probes as read_probes
    from spec_check.service import open_service as op

    ctx = op(svc, svc.parent / "docs")[0].contexts[0]
    sections = golden.expected(read_probes(ctx)) | {k: set(v) for k, v in change.items()}
    return golden.dump({s: {n: {} for n in sorted(names)} for s, names in sections.items()})


def with_golden(binding: dict) -> dict:
    b = json.loads(json.dumps(binding))
    b["domains"]["calc"]["golden"] = {"file": "tests/fixtures/calc/demo.json", "test": "tests/calc/test_golden.py", "database_env": "TEST_DATABASE_URL"}
    return b


def test_registry_of_probes_that_matches_the_norm_has_no_problems(tmp_path: Path) -> None:
    svc, docs = setup(tmp_path, quantities=WITH_P1, binding=WAITING, probes=PROBES)

    from spec_check.profiles.calc import probes as read_probes

    found = read_probes(open_service(svc, docs)[0].contexts[0])
    assert [(p.quantity, p.surface, p.name, p.breaks, p.reason) for p in found] == [
        ("net", "overview", "net_on_overview", (("P1", TASK),), None),
        ("net", "", "net_by_definition", (), None),
        ("net", "report", None, (), "one reason for two pairs"),
    ]
    assert problems(svc, docs) == []


LAST = 'no_probe("net", "report", SHARED)'
PROBE = "tests/calc/probes.py::net_on_overview ('net', 'overview')"


@pytest.mark.parametrize(
    ("change", "expected"),
    [
        ((LAST, ""), "shop/calc/net: surface 'report': no probe and no «no probe» entry in tests/calc/probes.py"),
        ((LAST, 'no_probe("net", "report", "")'), "tests/calc/probes.py ('net', 'report'): a «no probe» entry needs a reason"),
        ((LAST, f"{LAST}\n{LAST}"), "tests/calc/probes.py: pair 'net', 'report' is registered twice"),
        ((LAST, LAST + '\nno_probe("rate", "report", "no")'), "tests/calc/probes.py ('rate', 'report'): this surface is not in the quantity's shown_on"),
        (('@reference("net")', '@reference("gone")'), "tests/calc/probes.py::net_by_definition ('gone'): no such quantity"),
        (('"P1"', '"P9"'), f"{PROBE}: breaks: principle 'P9' is not in the quantity's principles"),
        ((TASK, TASK + "2"), f"{PROBE}: breaks: task {TASK}2 is not in the quantity's deviations"),
    ],
)
def test_broken_registry_of_probes_is_reported(tmp_path: Path, change: tuple[str, str], expected: str) -> None:
    assert change[0] in PROBES

    assert problems(*setup(tmp_path, quantities=WITH_P1, binding=WAITING, probes=PROBES.replace(*change))) == [expected]


@pytest.mark.parametrize(
    ("change", "expected"),
    [
        ({"probes": []}, "probes: no entry for 'net@overview'"),
        ({"definitions": []}, "definitions: no entry for 'net'"),
        ({"probes": ["net@overview", "net@report"]}, "probes: 'net@report' is recorded, but the probe registry has no such probe"),
    ],
)
def test_golden_is_written_for_the_probes_of_the_registry(tmp_path: Path, change: dict, expected: str) -> None:
    svc, docs = setup(tmp_path, quantities=WITH_P1, binding=with_golden(WAITING), probes=PROBES)
    write(svc, {"tests/fixtures/calc/demo.json": golden_for(svc, **change)})

    assert problems(svc, docs) == [f"tests/fixtures/calc/demo.json: {expected}", "tests/fixtures/calc/demo.json: rewrite the golden file: `spec-check golden --service . --update`"]


def test_golden_diff_names_every_moved_number() -> None:
    old = {"net@overview": {"1": 100.0, "2": None, "3": 5.0, "4": 7.0}, "gone@report": {"1": 1.0}}
    new = {"net@overview": {"1": 100.00004, "2": 0.0, "3": 6.0, "5": None}}

    assert golden.diff(old, new) == [
        "gone@report: 1: was 1, now no entry",
        "net@overview: 2: was no data, now 0",
        "net@overview: 3: was 5, now 6",
        "net@overview: 4: was 7, now no entry",
        "net@overview: 5: was no entry, now no data",
    ]


@pytest.mark.parametrize(("new", "moved"), [(1345651.1722, False), (1345651.1723, True), (1345652.1721, True), (1345649.9, True)])
def test_golden_tolerance_does_not_grow_with_the_number(new: float, moved: bool) -> None:
    assert bool(golden.diff({"bill": {"m": 1345651.1721}}, {"bill": {"m": new}})) is moved


def test_golden_keeps_four_digits_and_no_data() -> None:
    assert golden.rounded({"1": 8.80391234, "2": None, "3": 187000}) == {"1": 8.8039, "2": None, "3": 187000.0}
    assert json.loads(golden.dump({"b": {"1": None}, "a": 1})) == {"a": 1, "b": {"1": None}}


def test_golden_command_needs_the_database(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]) -> None:
    svc, docs = setup(tmp_path, binding=with_golden(BINDING))
    monkeypatch.delenv("TEST_DATABASE_URL", raising=False)

    assert main(["golden", "--service", str(svc), "--docs", str(docs), "--update"]) == 2
    assert "TEST_DATABASE_URL" in capsys.readouterr().err


@pytest.mark.parametrize(("extra", "update"), [([], None), (["--update"], "1")])
def test_golden_command_runs_the_services_test(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, extra: list[str], update: str | None) -> None:
    svc, docs = setup(tmp_path, binding=with_golden(BINDING))
    ran: list[tuple[list[str], str | None]] = []
    real = subprocess.run

    def run(command: list[str], *, env: dict[str, str] | None = None, **kw: object) -> subprocess.CompletedProcess[str]:
        if command[0] == "git":
            return real(command, **kw)
        assert env is not None
        ran.append((command, env.get(golden.DEFAULT_UPDATE_ENV)))
        return subprocess.CompletedProcess(command, 0)

    monkeypatch.setenv("TEST_DATABASE_URL", "postgres://example")
    monkeypatch.setenv(golden.DEFAULT_UPDATE_ENV, "1")
    monkeypatch.setattr(subprocess, "run", run)

    assert main(["golden", "--service", str(svc), "--docs", str(docs), *extra]) == 0
    assert [(c[3], e) for c, e in ran] == [("tests/calc/test_golden.py", update)]


# --- Matrix and MAP ----------------------------------------------------------------------------------------------


def test_matrix_follows_basis_tests_and_e2e_covers(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    case = "id: export-net\ncovers: [shop/calc/net]\n"
    svc, docs = setup(tmp_path, binding=TESTED, test=RATE_TEST, **{"e2e/cases/export.yaml": case})

    assert main(["matrix", "--service", str(svc), "--docs", str(docs), "--format", "json"]) == 0
    data = json.loads(capsys.readouterr().out)
    rows = {r["req"]: r for r in data["rows"]}
    assert [r["ref"] for r in rows["REQ-1"]["records"]] == ["shop/calc/P1", "shop/calc/rate"]
    assert rows["REQ-1"]["records"][1]["tests"] == [{"ref": "tests/test_some.py::test_rate", "kind": "definition"}]
    assert rows["REQ-2"]["records"][0]["e2e"] == ["export-net"] and rows["REQ-2"]["verified"]
    assert data["not_verified"] == ["REQ-3"]
    assert main(["matrix", "--service", str(svc), "--docs", str(docs), "--strict"]) == 1
    assert "| REQ-3 | active | — | — | — | **not verified** |" in capsys.readouterr().out


def test_a_requirement_is_read_as_the_bot_reads_it(tmp_path: Path) -> None:
    from spec_check import matrix as mx

    colon = "---\nid: REQ-4\ntitle: Silence: a banner\nstatus: active\n---\n\n**MUST:** w\n"
    svc, docs = setup(tmp_path, binding=TESTED, test=RATE_TEST)
    (docs / "requirements/shop/REQ-4.md").write_text(colon, encoding="utf-8")
    (docs / "requirements/shop/REQ-5.md").write_text("---\ntitle: No id\nstatus: active\n---\n", encoding="utf-8")
    rows = {r.req: r for r in mx.build(open_service(svc, docs)[0]).rows}

    assert (rows["REQ-4"].status, rows["REQ-4"].title) == ("active", "Silence: a banner")
    assert rows["REQ-5"].status == "unreadable"


def test_a_deviation_test_does_not_verify(tmp_path: Path) -> None:
    from spec_check import matrix as mx

    only_deviation = DEVIATION_TEST.replace(RATE_TEST, "import pytest\n")
    svc, docs = setup(tmp_path, binding=bind(rate={"tests": "todo", "deviations": [DEVIATION]}, net={"tests": "todo"}), test=only_deviation)
    rows = {r.req: r for r in mx.build(open_service(svc, docs)[0]).rows}

    assert not rows["REQ-1"].verified


def test_map_shows_graph_surfaces_deviations_probes_and_matrix(tmp_path: Path) -> None:
    deviated = bind(rate={"tests": "todo"}, net={"tests": "todo", "deviations": [{"task": TASK, "note": "With tax."}]})
    svc, docs = setup(tmp_path, binding=deviated)
    from spec_check import mapdoc

    service = open_service(svc, docs)[0]
    text = mapdoc.render(service, service.contexts[0])

    assert text.startswith("# Map: shop/calc — svc\n")
    assert '  subgraph tariff["Tariff"]' in text and '    net["Net amount"]:::dev' in text and "  rate --> net" in text
    assert "| Net amount | `overview.Bill.net` | ? |" in text
    assert f"| Net amount | With tax. | [task]({TASK}) | none |" in text
    assert "| Net amount | Overview | none: not shown as a number |" in text
    assert "## Verification matrix" in text and "| REQ-2 | active | `shop/calc/net` |" in text


def test_map_writes_into_the_service_and_check_compares_bytes(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    svc, docs = setup(tmp_path)
    args = ["map", "--service", str(svc), "--docs", str(docs)]

    assert main([*args, "--check"]) == 1
    assert capsys.readouterr().out.splitlines() == [
        "spec/MAP.calc.md: stale: run `spec-check map --write`", "spec/matrix.json: stale: run `spec-check map --write`"]
    assert main([*args, "--write"]) == 0
    assert capsys.readouterr().out.split() == ["spec/MAP.calc.md", "spec/matrix.json"]
    assert json.loads((svc / "spec/matrix.json").read_text())["docs"]["repo"] == "acme/docs"
    assert main([*args, "--check"]) == 0 and main([*args, "--write"]) == 0
    assert capsys.readouterr().out == ""

    (svc / "spec/MAP.calc.md").write_text((svc / "spec/MAP.calc.md").read_text() + "hand edit\n", encoding="utf-8")
    (svc / "spec/MAP.access.md").write_text("old domain\n", encoding="utf-8")
    assert main([*args, "--check"]) == 1
    assert capsys.readouterr().out.splitlines() == [
        "spec/MAP.access.md: not generated (no such domain): run `spec-check map --write`",
        "spec/MAP.calc.md: stale: run `spec-check map --write`"]
    assert main([*args, "--write"]) == 0 and not (svc / "spec/MAP.access.md").exists()
    assert main([*args, "--check"]) == 0


def test_generated_files_are_not_labels(tmp_path: Path) -> None:
    svc, docs = setup(tmp_path, binding=TESTED, test=RATE_TEST)
    (svc / "spec").mkdir()
    (svc / "spec/MAP.calc.md").write_text("# spec: calc/net\n", encoding="utf-8")
    b = yaml.safe_load((svc / "spec-binding.yaml").read_text())
    b["paths"]["code"] = ["app", "spec"]
    (svc / "spec-binding.yaml").write_text(yaml.safe_dump(b, sort_keys=False), encoding="utf-8")

    service = open_service(svc, docs)[0]
    assert not [m for c in service.contexts for m in c.labels if m.path.startswith("spec/")]


# --- Impact ------------------------------------------------------------------------------------------------------

DIFF = """\
diff --git a/app/overview.py b/app/overview.py
--- a/app/overview.py
+++ b/app/overview.py
@@ -6 +6 @@ def rate() -> float:
-    return 0.2
+    return 0.22
@@ -17,0 +18 @@ def helper() -> int:
+    return 2
"""


def test_changed_lines_are_read_from_a_diff() -> None:
    assert impact.changed_lines(DIFF) == {"app/overview.py": {6, 18}}


def line_of(text: str, exact: str) -> int:
    return next(n for n, line in enumerate(textwrap.dedent(text).lstrip("\n").splitlines(), 1) if line == exact)


def test_impact_names_records_dependents_surfaces_and_unlabeled(tmp_path: Path) -> None:
    svc, docs = setup(tmp_path, **{"app/ui/rate.ts": "export const x = 1; // spec: calc/rate\n"})
    service = open_service(svc, docs)[0]
    binding = (svc / "spec-binding.yaml").read_text().splitlines()
    net_line = next(n for n, line in enumerate(binding, 1) if line.strip() == "net:") + 1
    lines = {
        "app/overview.py": {line_of(CODE, "    return 0.2"), line_of(CODE, "    return 1")},
        "app/ui/rate.ts": {1},
        "spec-binding.yaml": {net_line},
    }

    found = impact.impact(service, lines)
    text = impact.report(service, found)

    assert found.touched == {"calc": {"rate": ["app/overview.py::rate", "app/ui/rate.ts:1"], "net": ["spec-binding.yaml"]}}
    assert found.unlabeled == ["app/overview.py::helper"]
    assert "- `shop/calc/rate` — Rate: `app/overview.py::rate`, `app/ui/rate.ts:1`" in text
    assert "- `app/overview.py`: `helper`" in text
    assert "### Depending on them" in text and "- Overview" in text
    assert "- without a labelled test (`tests: todo`): `rate`" in text
    assert json.loads(impact.as_json(service, found))["records"] == ["shop/calc/net", "shop/calc/rate"]


THRESHOLDS = "limits:\n  low: 0.1\n  high: 0.9\n  rate: 0.2  # spec: calc/rate\n"


def test_impact_lists_idless_changed_lines_of_watched_non_python_files(tmp_path: Path) -> None:
    svc, docs = setup(tmp_path, **{"app/thresholds.yaml": THRESHOLDS, "config/thresholds.yaml": THRESHOLDS})
    service = open_service(svc, docs)[0]
    lines = {"app/thresholds.yaml": {2, 3, 4}, "config/thresholds.yaml": {2}}

    found = impact.impact(service, lines)
    text = impact.report(service, found)

    assert found.unlabeled_lines == ["app/thresholds.yaml:2", "app/thresholds.yaml:3"]
    assert found.touched == {"calc": {"rate": ["app/thresholds.yaml:4"]}}
    assert "### Changed watched files without a label (under `watch`)" in text
    assert "- `app/thresholds.yaml`: 2-3" in text and "4" not in text.split("without a label (under `watch`)")[-1]
    assert "config/thresholds.yaml" not in text
    assert json.loads(impact.as_json(service, found))["unlabeled_lines"] == found.unlabeled_lines


def test_report_groups_unlabeled_by_file_with_line_ranges_and_a_cap() -> None:
    """One bullet per file: functions in a row, adjacent lines as ranges; past `REPORT_FILES` — a count."""
    found = impact.Impact()
    found.unlabeled = ["a.py::f", "a.py::g", "b.py::h"]
    found.unlabeled_lines = ["c.yaml:76", "c.yaml:77", "c.yaml:78", "c.yaml:81", "d.yaml:5"]
    rows = impact._functions(found.unlabeled) + impact._lines(found.unlabeled_lines)
    assert rows == ["`a.py`: `f`, `g`", "`b.py`: `h`", "`c.yaml`: 76-78, 81", "`d.yaml`: 5"]
    many = impact._listed([f"`f{n}.yaml`: 1" for n in range(impact.REPORT_FILES + 3)])
    assert len(many) == impact.REPORT_FILES + 1 and many[-1].startswith("- …and 3 more files")
    assert impact._listed([]) == ["- none"]


def test_impact_does_not_list_the_binding_file_as_a_watched_file(tmp_path: Path) -> None:
    binding = json.loads(json.dumps(BINDING))
    binding["domains"]["calc"]["watch"] = [""]
    svc, docs = setup(tmp_path, binding=binding)
    service = open_service(svc, docs)[0]

    found = impact.impact(service, {"spec-binding.yaml": {1}})

    assert found.binding_changed and found.unlabeled_lines == []


def test_shipped_example_passes_the_norm_check(capsys: pytest.CaptureFixture[str]) -> None:
    repo = Path(__file__).resolve().parents[3]

    assert main(["norm", "--docs", str(repo)]) == 0, capsys.readouterr().out


# --- The pre-commit hook -----------------------------------------------------------------------------------------


def hooked(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, **docs_extra: str) -> Path:
    """A service repo next to its docs clone (`../docs`, the binding's `acme/docs`), everything staged."""
    docs, svc = tmp_path / "docs", tmp_path / "svc"
    sha = make_docs(docs, **docs_extra)
    make_service(svc, sha)
    git(svc, "init", "-q")
    git(svc, "add", "-A")
    monkeypatch.setenv("SPEC_CHECK_CACHE", str(tmp_path / "cache"))
    monkeypatch.delenv("SPEC_DOCS_DIR", raising=False)
    monkeypatch.chdir(svc)
    return svc


def test_hook_regenerates_and_fails_once_then_passes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]) -> None:
    svc = hooked(tmp_path, monkeypatch)

    assert main(["hook"]) == 1
    assert "regenerated spec/MAP.calc.md, spec/matrix.json" in capsys.readouterr().err
    assert (svc / "spec/MAP.calc.md").is_file() and (svc / "spec/matrix.json").is_file()
    assert main(["hook"]) == 0
    assert main(["map", "--service", str(svc), "--docs", str(tmp_path / "docs"), "--check"]) == 0


def test_hook_ignores_files_outside_bound_paths(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    svc = hooked(tmp_path, monkeypatch)

    assert main(["hook", "README.md", "docs/notes.md"]) == 0
    assert not (svc / "spec").exists()
    assert main(["hook", "app/overview.py"]) == 1


def test_hook_skips_without_the_docs_clone(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]) -> None:
    svc = hooked(tmp_path, monkeypatch)
    monkeypatch.setenv("SPEC_DOCS_DIR", str(tmp_path / "nowhere"))

    assert main(["hook", "spec-binding.yaml"]) == 0
    assert "no clone of acme/docs" in capsys.readouterr().err and not (svc / "spec").exists()


def test_hook_skips_when_the_pinned_spec_check_predates_it(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]) -> None:
    old_cli = "import argparse\np = argparse.ArgumentParser()\np.add_argument('cmd')\np.parse_args()\n"
    svc = hooked(tmp_path, monkeypatch, **{"tools/spec-check/spec_check/__init__.py": "", "tools/spec-check/spec_check/cli.py": old_cli})

    assert main(["hook", "app/overview.py"]) == 0
    assert "predates `map --write`" in capsys.readouterr().err and not (svc / "spec").exists()


def test_hook_relevant_paths() -> None:
    from spec_check.hook import relevant

    code, tests = ("app",), ("tests",)
    assert relevant("app/x.py", code, tests, []) and relevant("tests/t.py", code, tests, [])
    assert relevant("spec-binding.yaml", code, tests, []) and relevant("spec/matrix.json", code, tests, [])
    assert relevant("conf/rates.yaml", code, tests, ["conf/"]) and not relevant("application.py", code, tests, [])


def test_yaml_tags_keep_declared_records_and_impact_uses_full_file(tmp_path: Path) -> None:
    # ac: fix-platform-spec-check-yaml#AC-2
    text = (Path(__file__).parent / "fixtures/yaml-labels.json").read_text(encoding="utf-8")
    samples = json.loads(text)
    contents = samples["data"] + "literal: |-\n  # spec: calc/net\nlimit: 1 # spec: calc/rate\n"
    file = "app/thresholds.yaml"
    svc, docs = setup(tmp_path, **{file: contents, "tests/thresholds.yml": "test: ok # spec: calc/rate\n"})
    service, findings, errors = open_service(svc, docs)
    assert service is not None and not findings and not errors
    ctx = service.contexts[0]
    assert any(label.path == file for label in ctx.labels_of("rate"))
    assert not any(label.path == file for label in ctx.labels_of("net"))
    assert [mark.line for mark in ctx.marks_of("rate") if mark.path == "tests/thresholds.yml"] == [1]
    n = len(contents.splitlines())
    found = impact.impact(service, {file: {n - 1, n}})
    assert found.touched == {"calc": {"rate": [f"{file}:{n}"]}}
    assert found.unlabeled_lines == [f"{file}:{n - 1}"]
