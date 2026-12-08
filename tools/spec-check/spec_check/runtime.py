"""Runtime labels for service code: `from spec_check.runtime import calc` (or `access`, one per profile).

    @calc("amount_without_vat")
    def without_vat(amount: float, day: date) -> float: ...

    @calc("month_amount", on=("overview",))   # one of several implementations: the surfaces it serves
    def month_amount(...): ...

The decorator computes nothing and does not wrap the function: it is an address. `spec-check scan` reads it
from the source text, so the id and the surfaces are string literals in place, not variables. Under
`@property` it goes below the `@property` line. `on` is needed only when a record has several implementations.

Importing this module pulls in nothing but the standard library. A service that does not want the package at
runtime may define its own no-op decorator with the same name: the scan reads the name, not the import.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Final, TypeVar

F = TypeVar("F", bound=Callable[..., object])

#: Function attribute with its labels: `((profile, id, surfaces), ...)`.
ATTR: Final = "__spec_labels__"


def label(profile: str) -> Callable[..., Callable[[F], F]]:
    """A decorator factory for the code labels of `profile` (the decorator is named after the profile)."""

    def decorator(record_id: str, *, on: tuple[str, ...] = ()) -> Callable[[F], F]:
        def mark(fn: F) -> F:
            setattr(fn, ATTR, (*getattr(fn, ATTR, ()), (profile, record_id, tuple(on))))
            return fn

        return mark

    decorator.__name__ = profile
    decorator.__qualname__ = profile
    decorator.__doc__ = f"Label the function as an implementation of a `{profile}` record."
    return decorator


calc = label("calc")
access = label("access")
