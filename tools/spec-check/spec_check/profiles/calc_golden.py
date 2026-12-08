"""Golden file of the calc profile: the value of every probe on the service's demo object, committed to the service.

A change that moves any number a person sees changes the file; its diff tells the reviewer which numbers moved
and by how much. The service's golden test computes the values (it usually needs a database) and uses the
helpers below for the format and the comparison; `spec-check golden` runs that test; `spec-check check`
compares the file's entries with the probe registry without running anything.

Binding (`domains.calc.golden` of spec-binding.yaml):

    golden:
      file: tests/fixtures/calc/demo.quantities.json
      test: tests/calc/test_golden.py
      update_env: CALC_GOLDEN_UPDATE      # the test rewrites the file instead of comparing
      database_env: TEST_DATABASE_URL     # optional: the command refuses to run without it
      args: ["-n", "0"]                   # optional: extra pytest arguments
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from collections.abc import Mapping
from pathlib import Path
from typing import TYPE_CHECKING, Any, Final

if TYPE_CHECKING:
    from .calc import Probe

#: Sections: probe values by «quantity@surface», values by definition by quantity.
PROBES: Final = "probes"
DEFINITIONS: Final = "definitions"
#: Digits after the point; the comparison tolerates one unit of the last digit, absolute — it does not grow
#: with the number, so a cent's shift shows on millions too.
DIGITS: Final = 4
STEP: Final = 10**-DIGITS
DEFAULT_UPDATE_ENV: Final = "CALC_GOLDEN_UPDATE"
UPDATE_COMMAND: Final = "spec-check golden --service . --update"

Values = Mapping[str, float | None]
Section = Mapping[str, Values]


def rounded(values: Values) -> dict[str, float | None]:
    return {key: None if value is None else round(float(value), DIGITS) for key, value in values.items()}


def dump(found: Mapping[str, Any]) -> str:
    return json.dumps(found, ensure_ascii=False, indent=2, sort_keys=True) + "\n"


def read(root: Path, cfg: Mapping[str, Any] | None) -> dict[str, Any] | None:
    """The recorded file; None when there is none."""
    if not cfg or not cfg.get("file"):
        return None
    path = root / str(cfg["file"])
    if not path.exists():
        return None
    found: dict[str, Any] = json.loads(path.read_text(encoding="utf-8"))
    return found


def _equal(old: float | None, new: float | None) -> bool:
    if old is None or new is None:
        return old is new
    return round(abs(old - new), DIGITS) <= STEP


def _show(values: Values, key: str) -> str:
    if key not in values:
        return "no entry"
    return "no data" if values[key] is None else f"{values[key]:g}"


def diff(old: Section, new: Section) -> list[str]:
    """One line per value that differs between the recorded and the computed section."""
    out = []
    for name in sorted(old.keys() | new.keys()):
        o, n = old.get(name, {}), new.get(name, {})
        out += [f"{name}: {key}: was {_show(o, key)}, now {_show(n, key)}"
                for key in sorted(o.keys() | n.keys()) if key not in o or key not in n or not _equal(o[key], n[key])]
    return out


def expected(probes: list[Probe] | tuple[Probe, ...]) -> dict[str, set[str]]:
    """What the file must hold according to the probe registry."""
    return {
        PROBES: {f"{p.quantity}@{p.surface}" for p in probes if p.surface and p.name},
        DEFINITIONS: {p.quantity for p in probes if not p.surface},
    }


def problems(found: Mapping[str, Any] | None, probes: list[Probe] | tuple[Probe, ...]) -> list[str]:
    """The file is recorded for the same probes as the registry — checked without the database."""
    lines = []
    for section, names in expected(probes).items():
        written = set((found or {}).get(section, {}))
        lines += [f"{section}: no entry for '{name}'" for name in sorted(names - written)]
        lines += [f"{section}: '{name}' is recorded, but the probe registry has no such probe" for name in sorted(written - names)]
    return [*lines, f"rewrite the golden file: `{UPDATE_COMMAND}`"] if lines else []


def run(root: Path, cfg: Mapping[str, Any], *, update: bool) -> int:
    """Run the service's golden test: compare, or rewrite with `update`. Exit code as pytest's."""
    db = cfg.get("database_env")
    if db and not os.environ.get(str(db)):
        sys.stderr.write(f"The golden values are computed on the demo object: set {db}.\n")
        return 2
    if not cfg.get("test"):
        sys.stderr.write("domains.calc.golden.test is not set in spec-binding.yaml\n")
        return 2
    flag = str(cfg.get("update_env") or DEFAULT_UPDATE_ENV)
    env = {**os.environ, flag: "1"} if update else {k: v for k, v in os.environ.items() if k != flag}
    extra = [str(a) for a in cfg.get("args") or []]
    command = [sys.executable, "-m", "pytest", str(cfg["test"]), *extra, "-q", "-p", "no:cacheprovider"]
    return subprocess.run(command, cwd=root, env=env, check=False).returncode  # noqa: S603 — own arguments, no shell
