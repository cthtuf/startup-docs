"""Requirement front matter, read exactly as the bot reads it: a port of `fmValue` / `parseRequirementFile` of
bot/review.mjs.

The front matter of `requirements/**/REQ-n.md` is flat `key: value` with `[a, b]` and `- a` lists, `# comments`
and quoted values — not YAML. An unquoted `title: Silence: a banner` is fine here and in the bot, while a YAML
parser rejects it. Both sides parse the fixtures of tests/fixtures/req-frontmatter/ against one expected JSON
(bot/req-frontmatter.test.mjs and tests/test_frontmatter.py), so they cannot drift apart.

JavaScript's regex classes are spelled out: Python's `\\s`, `.` and `str.strip()` cover other characters.
Spec records (`spec/**.yaml`) stay YAML.
"""

from __future__ import annotations

import re
from typing import Any

# JavaScript `\s` (WhiteSpace + LineTerminator) and `.` (anything but a LineTerminator).
_WS = "\t\n\v\f\r    -     　﻿"
S = f"[{_WS}]"
DOT = "[^\n\r  ]"

_DOCUMENT = re.compile(r"---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)\Z")
_LINES = re.compile(r"\r?\n")
_ITEM_INDENTED = re.compile(f"{S}+-{S}+({DOT}*)\\Z")
_ITEM = re.compile(f"-{S}+({DOT}*)\\Z")
_KEY_VALUE = re.compile(f"([A-Za-z_][A-Za-z0-9_-]*){S}*:({DOT}*)\\Z")
_QUOTED = re.compile(f"([\"'])({DOT}*)\\1{DOT}*\\Z")
_COMMENT = re.compile(f"(^|{S}+)#{DOT}*\\Z")


def js_trim(text: str) -> str:
    """`String.prototype.trim`."""
    return re.sub(f"^{S}+|{S}+\\Z", "", text)


def js_string(value: Any) -> str:
    """`String(value)` for what the parser yields: a string or a (nested) list of strings."""
    if isinstance(value, list):
        return ",".join(js_string(v) for v in value)
    return "" if value is None else str(value)


def fm_value(raw: str) -> str | list[Any]:
    """`fmValue`: a quoted value up to its last closing quote; otherwise without a ` # comment`; `[a, b]` → list."""
    v = js_trim(raw)
    if v[:1] in ("'", '"'):
        m = _QUOTED.match(v)
        return m.group(2) if m else v
    v = js_trim(_COMMENT.sub("", v, count=1))
    if v.startswith("[") and v.endswith("]"):
        return [x for x in (fm_value(s) for s in v[1:-1].split(",")) if x != ""]
    return v


def parse_requirement_file(text: str | None, path: str = "") -> dict[str, Any] | None:
    """`parseRequirementFile`: {id, title, status, domain, products, path, body, meta}; None without front matter
    or without an `id`."""
    m = _DOCUMENT.match(text or "")
    if not m:
        return None
    meta: dict[str, Any] = {}
    last: str | None = None
    for line in _LINES.split(m.group(1)):
        item = _ITEM_INDENTED.match(line) or _ITEM.match(line)
        if item and last is not None:
            prev = meta.get(last)
            meta[last] = [*(prev if isinstance(prev, list) else []), fm_value(item.group(1))]
            continue
        kv = _KEY_VALUE.match(line)
        if not kv:
            continue
        last = kv.group(1)
        meta[last] = fm_value(kv.group(2))
    if meta.get("id") in (None, ""):
        return None
    products = meta.get("products")
    products = products if isinstance(products, list) else [products] if products not in (None, "") else []
    title, domain = meta.get("title"), meta.get("domain")
    return {
        "id": js_string(meta["id"]),
        "title": "" if title in (None, "") else title,
        "status": js_string(meta.get("status")).lower(),
        "domain": "" if domain in (None, "") else domain,
        "products": products,
        "path": path,
        "body": js_trim(m.group(2)),
        "meta": meta,
    }
