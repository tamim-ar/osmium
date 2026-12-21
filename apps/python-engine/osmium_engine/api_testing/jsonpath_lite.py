"""A tiny JSONPath-like resolver.

Supports dotted object keys and list indices (``data.items.0.id``) as well as
bracket syntax (``data.items[0].id``, ``['weird.key']``). It intentionally does
not implement filters, wildcards or recursive descent.
"""

from __future__ import annotations

from typing import Any

_MISSING = object()


def parse_tokens(path: str) -> list[str | int]:
    """Split a path expression into key/index tokens."""
    raw = (path or "").strip()
    if raw in ("", "$"):
        return []
    if raw.startswith("$."):
        raw = raw[2:]
    elif raw.startswith("$["):
        raw = raw[1:]
    elif raw == "$":
        return []

    tokens: list[str | int] = []
    buffer: list[str] = []
    index = 0
    length = len(raw)

    def flush() -> None:
        if buffer:
            token = "".join(buffer)
            buffer.clear()
            if token:
                tokens.append(token)

    while index < length:
        char = raw[index]
        if char == ".":
            flush()
            index += 1
            continue
        if char == "[":
            flush()
            end = raw.find("]", index + 1)
            if end == -1:
                raise ValueError(f"Unclosed bracket in path: {path!r}")
            content = raw[index + 1 : end].strip()
            if len(content) >= 2 and content[0] == content[-1] and content[0] in ("'", '"'):
                tokens.append(content[1:-1])
            elif content.lstrip("-").isdigit():
                tokens.append(int(content))
            elif content:
                tokens.append(content)
            else:
                raise ValueError(f"Empty bracket in path: {path!r}")
            index = end + 1
            continue
        buffer.append(char)
        index += 1
    flush()
    return tokens


def resolve_path(data: Any, path: str) -> tuple[bool, Any]:
    """Resolve ``path`` in ``data``.

    Returns ``(found, value)``. Missing keys/out-of-range indices return
    ``(False, None)``; keys that exist with a ``null`` value return
    ``(True, None)``.
    """
    try:
        tokens = parse_tokens(path)
    except ValueError:
        return False, None
    current: Any = data
    for token in tokens:
        if isinstance(current, dict):
            key = token if isinstance(token, str) else str(token)
            if key in current:
                current = current[key]
                continue
            return False, None
        if isinstance(current, list):
            if isinstance(token, int):
                idx = token
            else:
                try:
                    idx = int(token)
                except (TypeError, ValueError):
                    return False, None
            if -len(current) <= idx < len(current):
                current = current[idx]
                continue
            return False, None
        return False, None
    return True, current
