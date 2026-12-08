"""Data model: profiles, norm records, requirements, basis references, findings."""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

STATUSES = ("proposed", "active", "superseded", "deprecated")
BASIS_KINDS = ("req", "plan", "decision")


@dataclass(frozen=True)
class Profile:
    """A domain profile: which files hold records (file -> record kind) and which hold vocabularies."""

    name: str
    records: dict[str, str]
    vocabularies: dict[str, str]
    # Field that carries the rule text, per record kind.
    text_field: dict[str, str]


PROFILES: dict[str, Profile] = {
    "calc": Profile(
        name="calc",
        records={"principles.yaml": "principle", "quantities.yaml": "quantity"},
        vocabularies={"surfaces.yaml": "surface", "stages.yaml": "stage"},
        text_field={"principle": "statement", "quantity": "definition"},
    ),
    "access": Profile(
        name="access",
        records={"rules.yaml": "rule", "default.yaml": "default"},
        vocabularies={"subjects.yaml": "subject", "resources.yaml": "resource"},
        text_field={"rule": "statement", "default": "statement"},
    ),
}


@dataclass
class Record:
    """One norm record of `spec/<product>/<domain>/<file>`."""

    product: str
    domain: str
    kind: str
    id: str
    status: str
    path: Path
    data: dict[str, Any]

    @property
    def basis(self) -> Any:
        return self.data.get("basis")


@dataclass
class VocabularyItem:
    product: str
    domain: str
    kind: str
    id: str
    path: Path
    data: dict[str, Any]


@dataclass
class Spec:
    records: list[Record] = field(default_factory=list)
    vocabularies: list[VocabularyItem] = field(default_factory=list)


@dataclass(frozen=True)
class Requirement:
    """A mirrored requirement `requirements/<product>/REQ-n.md`."""

    id: str
    product: str
    status: str  # lower-case, as the bot reads it; "" when the file is unreadable
    path: Path
    title: str = ""


@dataclass(frozen=True)
class BasisRef:
    kind: str  # req | plan | decision
    target: str  # REQ-n | plan slug | URL
    section: str | None = None  # plan section
    note: str | None = None


@dataclass(frozen=True)
class Finding:
    path: str
    record_id: str | None
    message: str

    def __str__(self) -> str:
        where = f"{self.path}:{self.record_id}" if self.record_id else self.path
        return f"{where}: {self.message}"
