"""Profile plugins: what spec-check does for each domain profile beyond the common format.

A plugin is a module with:

    NAME                      the profile (= the domain directory name)
    DECORATORS                names of code-label decorators (`@calc("<id>")`)
    MARKERS                   pytest marker name → record kind (`calc` → quantity)
    check_norm(docs, norm)    norm-level findings (docs side, `spec-check norm`)
    check(ctx)                binding + labels findings for one service (`spec-check check`)
    map_sections(ctx)         [(title, markdown lines)] of the service's MAP
    impact_lines(ctx, touched) the domain's part of the impact report

The file layout of a profile (which files hold records, which vocabularies) is model.PROFILES.
Add a profile: its spec/profiles/<name>.md, an entry in model.PROFILES and a module registered here.
"""

from __future__ import annotations

from types import ModuleType

from . import access, calc

PLUGINS: dict[str, ModuleType] = {calc.NAME: calc, access.NAME: access}
