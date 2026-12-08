"""Requirement front matter: spec-check reads it exactly as the bot does (bot/review.mjs parseRequirementFile).

The fixtures and expected.json of fixtures/req-frontmatter/ are shared with bot/req-frontmatter.test.mjs.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from spec_check.frontmatter import parse_requirement_file
from spec_check.load import Docs

FIXTURES = Path(__file__).parent / "fixtures" / "req-frontmatter"
EXPECTED = json.loads((FIXTURES / "expected.json").read_text(encoding="utf-8"))


def test_every_fixture_has_an_expected_result() -> None:
    assert sorted(p.name for p in FIXTURES.glob("*.md")) == sorted(EXPECTED)


@pytest.mark.parametrize("name", sorted(EXPECTED))
def test_fixture_parses_as_the_bot_parses_it(name: str) -> None:
    text = (FIXTURES / name).read_bytes().decode("utf-8")  # raw bytes keep CRLF, as the bot reads them
    got = parse_requirement_file(text, name)
    if got is not None:
        assert got.pop("path") == name
    assert got == EXPECTED[name]


def test_requirements_mirror_reads_a_colon_in_an_unquoted_title(tmp_path: Path) -> None:
    req = tmp_path / "requirements" / "shop"
    req.mkdir(parents=True)
    (req / "REQ-4.md").write_bytes((FIXTURES / "colon-in-title.md").read_bytes())
    (req / "REQ-5.md").write_text("no front matter\n", encoding="utf-8")

    found = Docs(tmp_path).load_requirements()

    assert found[("shop", "REQ-4")].status == "active"
    assert found[("shop", "REQ-4")].title == "Silence: a banner, not a toast"
    assert found[("shop", "REQ-5")].status == ""  # unreadable: no front matter, no id
