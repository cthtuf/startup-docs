"""The root pyproject.toml (for the pre-commit framework) packages tools/spec-check as tools/spec-check does."""

from __future__ import annotations

import tomllib
from pathlib import Path

import yaml

TOOL = Path(__file__).resolve().parents[1]
REPO = TOOL.parents[1]


def test_root_package_matches_the_tool() -> None:
    root = tomllib.loads((REPO / "pyproject.toml").read_text(encoding="utf-8"))
    tool = tomllib.loads((TOOL / "pyproject.toml").read_text(encoding="utf-8"))
    for key in ("name", "version", "requires-python", "dependencies", "scripts"):
        assert root["project"][key] == tool["project"][key], key
    assert root["tool"]["setuptools"]["packages"] == tool["tool"]["setuptools"]["packages"]
    assert root["tool"]["setuptools"]["package-dir"] == {"": "tools/spec-check"}


def test_pre_commit_hook_runs_the_hook_command() -> None:
    hooks = yaml.safe_load((REPO / ".pre-commit-hooks.yaml").read_text(encoding="utf-8"))
    assert [(h["id"], h["entry"], h["language"]) for h in hooks] == [("spec-map", "spec-check hook", "python")]
