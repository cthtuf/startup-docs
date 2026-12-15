"""Product surfaces: the vocabulary (spec/all + spec/<product>), requirements' `surfaces`, the binding's surface map."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
import yaml

from spec_check import labels, surfaces
from spec_check.cli import main
from spec_check.load import Docs
from spec_check.service import open_service

from test_service import BINDING, make_docs, make_service, setup, write

PLATFORM = "- id: chat\n  name: Chat\n- id: widget\n  name: Widget\n"
PRODUCT = "- id: overview\n  name: Overview\n"


def docs_with(tmp_path: Path, **files: str) -> Docs:
    write(tmp_path, files)
    return Docs(tmp_path)


def test_product_sees_platform_and_own_surfaces(tmp_path: Path) -> None:
    docs = docs_with(tmp_path, **{"spec/all/surfaces.yaml": PLATFORM, "spec/shop/surfaces.yaml": PRODUCT})
    known, findings = surfaces.load_vocabulary(docs, "shop")
    assert set(known) == {"chat", "widget", "overview"} and not findings
    assert set(surfaces.load_vocabulary(docs, "all")[0]) == {"chat", "widget"}


def test_vocabulary_problems_are_reported(tmp_path: Path) -> None:
    docs = docs_with(tmp_path, **{"spec/all/surfaces.yaml": PLATFORM, "spec/shop/surfaces.yaml": "- id: chat\n  name: Again\n- name: no id\n- id: bare\n"})
    msgs = [str(f) for f in surfaces.check_vocabularies(docs)]
    assert any("duplicate surface id" in m for m in msgs)
    assert any("no 'id'" in m for m in msgs)
    assert any("no 'name'" in m for m in msgs)


def test_requirement_surfaces_must_be_known(tmp_path: Path) -> None:
    req = "---\nid: REQ-{n}\ntitle: T\nstatus: active\ndomain: UX\nsurfaces: {s}\n---\n\n**MUST:** x\n"
    docs = docs_with(tmp_path, **{
        "spec/all/surfaces.yaml": PLATFORM, "spec/shop/surfaces.yaml": PRODUCT,
        "requirements/shop/REQ-1.md": req.format(n=1, s="[chat, overview]"),
        "requirements/shop/REQ-2.md": req.format(n=2, s="[ghost]"),
        "requirements/all/REQ-9001.md": req.format(n=9001, s="overview"),
        "requirements/shop/REQ-3.md": "---\nid: REQ-3\ntitle: T\nstatus: active\n---\n\nno surfaces = every surface\n",
    })
    msgs = [str(f) for f in surfaces.check_requirements(docs)]
    assert len(msgs) == 2, msgs
    assert any("REQ-2" in m and "'ghost'" in m for m in msgs)
    assert any("REQ-9001" in m and "'overview'" in m for m in msgs), "a platform requirement sees only platform surfaces"


def test_binding_surface_map_is_checked(tmp_path: Path) -> None:
    docs, svc = tmp_path / "docs", tmp_path / "svc"
    sha = make_docs(docs, **{"spec/all/surfaces.yaml": PLATFORM})
    make_service(svc, sha, {**BINDING, "surfaces": {"chat": ["app/overview.py"], "ghost": "app/", "widget": ["web/**"]}})
    service, findings, _ = open_service(svc, docs)
    msgs = [str(f) for f in findings]
    assert service is not None
    assert service.binding.surfaces["chat"] == ("app/overview.py",)
    assert any("surfaces.ghost" in m and "no surface 'ghost'" in m for m in msgs)
    assert any("surfaces.widget" in m and "matches nothing" in m for m in msgs)
    assert not any("surfaces.chat" in m for m in msgs)


def test_binding_with_surfaces_only_needs_no_domain(tmp_path: Path) -> None:
    docs, svc = tmp_path / "docs", tmp_path / "svc"
    sha = make_docs(docs, **{"spec/all/surfaces.yaml": PLATFORM})
    b = {k: v for k, v in BINDING.items() if k != "domains"}
    make_service(svc, sha, {**b, "surfaces": {"chat": "app/"}})
    service, findings, errors = open_service(svc, docs)
    assert service is not None and not errors, (findings, errors)
    assert not [f for f in findings if "domains" in str(f) or "surfaces" in str(f)]


def test_malformed_surface_map_is_reported(tmp_path: Path) -> None:
    svc, docs = setup(tmp_path, binding={**BINDING, "surfaces": ["chat"]})
    service, findings, _ = open_service(svc, docs)
    assert service is None and any("surfaces" in str(f) and "must map" in str(f) for f in findings)


def _platform_service(root: Path, binding: dict) -> None:
    write(root, {"src/chat/turn.ts": "", "src/notify/mail.ts": "", "tests/x.test.ts": ""})
    (root / "spec-binding.yaml").write_text(yaml.safe_dump(binding, sort_keys=False), encoding="utf-8")


def test_platform_binding_binds_platform_surfaces_without_a_pin(tmp_path: Path) -> None:
    docs, svc = tmp_path / "docs", tmp_path / "svc"
    make_docs(docs, **{"spec/all/surfaces.yaml": PLATFORM, "spec/shop/surfaces.yaml": PRODUCT})
    _platform_service(svc, {"service": "chat-backend", "paths": {"code": ["src"], "tests": ["tests"]},
                            "surfaces": {"chat": ["src/chat/"], "widget": ["src/notify/**"]}})
    service, findings, errors = open_service(svc, docs)
    assert service is not None and not errors, (findings, errors)
    assert service.binding.platform and service.binding.product == "all" and not service.binding.docs_sha
    assert not [f for f in findings if "spec-binding.yaml" in str(f)], findings


def test_platform_binding_sees_only_platform_surfaces(tmp_path: Path) -> None:
    docs, svc = tmp_path / "docs", tmp_path / "svc"
    make_docs(docs, **{"spec/all/surfaces.yaml": PLATFORM, "spec/shop/surfaces.yaml": PRODUCT})
    _platform_service(svc, {"service": "chat-backend", "paths": {"code": ["src"], "tests": ["tests"]},
                            "surfaces": {"overview": ["src/chat/"]}})
    _, findings, _ = open_service(svc, docs)
    msgs = [str(f) for f in findings]
    assert any("'overview'" in m and "spec/all/surfaces.yaml" in m and "spec/all/surfaces.yaml or" not in m for m in msgs), msgs


def test_platform_binding_must_bind_surfaces_and_half_bindings_are_errors(tmp_path: Path) -> None:
    from spec_check.binding import load_binding
    svc = tmp_path / "svc"
    _platform_service(svc, {"service": "s", "paths": {"code": ["src"], "tests": ["tests"]}})
    b, findings = load_binding(svc)
    assert b is None and any("must bind surfaces" in str(f) for f in findings)
    # a product without docs is not a platform binding: the missing pin is reported
    _platform_service(svc, {"product": "shop", "service": "s", "paths": {"code": ["src"], "tests": ["tests"]}, "surfaces": {"chat": ["src/chat/"]}})
    b, findings = load_binding(svc)
    assert b is None and any("docs.repo" in str(f) for f in findings)
    # product: all is reserved for the platform binding
    _platform_service(svc, {"docs": {"repo": "a/b", "sha": "0" * 40}, "product": "all", "service": "s",
                            "paths": {"code": ["src"], "tests": ["tests"]}, "surfaces": {"chat": ["src/chat/"]}})
    b, findings = load_binding(svc)
    assert b is None and any("platform binding has no product" in str(f) for f in findings)


YAML_LABELS = json.loads((Path(__file__).parent / "fixtures/yaml-labels.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("folder", ["src/chat", "tests"])
@pytest.mark.parametrize("extension", ["yaml", "yml"])
def test_platform_check_only_reads_yaml_comments(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], folder: str, extension: str
) -> None:
    # ac: fix-platform-spec-check-yaml#AC-1, fix-platform-spec-check-yaml#AC-2
    docs, svc = tmp_path / "docs", tmp_path / "svc"
    make_docs(docs, **{"spec/all/surfaces.yaml": PLATFORM})
    _platform_service(svc, {"service": "chat-backend", "paths": {"code": ["src"], "tests": ["tests"]},
                            "surfaces": {"chat": ["src/chat/"], "widget": ["src/notify/**"]}})
    path = svc / folder / f"labels.{extension}"
    args = ["check", "--service", str(svc), "--docs", str(docs)]

    path.write_text(YAML_LABELS["data"], encoding="utf-8")
    assert main(args) == 0, capsys.readouterr()
    path.write_text(YAML_LABELS["comments"] + YAML_LABELS["data"], encoding="utf-8")

    scan = labels.scan(svc, ["src"], ["tests"], [], [])
    tags = scan.marks if folder == "tests" else scan.labels
    assert [[tag.line, tag.domain, tag.id] for tag in tags] == YAML_LABELS["tags"]
    assert main(args) == 1
    output = capsys.readouterr().out
    assert "binding has no domain 'calc'" in output
    assert "plugins" not in output

    path.write_text(YAML_LABELS["incomplete"], encoding="utf-8")
    assert main(args) == 2
    output = capsys.readouterr()
    assert f"{folder}/labels.{extension}:" in output.err
    assert "cannot scan YAML labels" in output.err
    assert "ambiguous" not in output.out
