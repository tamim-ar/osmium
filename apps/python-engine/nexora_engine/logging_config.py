"""Standard Python logging with a compact structured single-line format."""

from __future__ import annotations

import logging
import sys
from datetime import datetime, timezone
from typing import Any

_LEVELS = {
    "debug": logging.DEBUG,
    "info": logging.INFO,
    "warning": logging.WARNING,
    "warn": logging.WARNING,
    "error": logging.ERROR,
    "critical": logging.CRITICAL,
}

_RESERVED = set(
    logging.LogRecord("", 0, "", 0, "", (), None).__dict__.keys()
) | {"message", "asctime", "taskName"}


class StructuredFormatter(logging.Formatter):
    """``<iso> level=INFO logger=name event=... key=value`` single-line records."""

    def format(self, record: logging.LogRecord) -> str:
        timestamp = datetime.fromtimestamp(record.created, tz=timezone.utc).strftime(
            "%Y-%m-%dT%H:%M:%S.%f"
        )[:-3] + "Z"
        message = record.getMessage()
        extras: list[str] = []
        for key, value in record.__dict__.items():
            if key in _RESERVED or key.startswith("_"):
                continue
            extras.append(f"{key}={_format_value(value)}")
        line = f"{timestamp} level={record.levelname} logger={record.name} msg={_quote(message)}"
        if extras:
            line += " " + " ".join(extras)
        if record.exc_info:
            exc_text = self.formatException(record.exc_info)
            line += "\n" + exc_text
        return line


def _quote(value: str) -> str:
    if any(ch.isspace() or ch in '"=' for ch in value):
        escaped = value.replace("\\", "\\\\").replace('"', '\\"')
        return f'"{escaped}"'
    return value


def _format_value(value: Any) -> str:
    if isinstance(value, (int, float, bool)) or value is None:
        return str(value)
    return _quote(str(value))


def setup_logging(level: str = "info", *, stream: Any = None) -> None:
    """Configure the root ``nexora_engine`` logger (idempotent)."""
    logger = logging.getLogger("nexora_engine")
    logger.setLevel(_LEVELS.get(level.strip().lower(), logging.INFO))
    logger.propagate = False
    target = stream if stream is not None else sys.stderr
    handler = None
    for existing in logger.handlers:
        if getattr(existing, "_nexora_engine", False):
            handler = existing
            break
    if handler is None:
        handler = logging.StreamHandler(target)
        handler._nexora_engine = True  # type: ignore[attr-defined]
        handler.setFormatter(StructuredFormatter())
        logger.addHandler(handler)
    else:
        handler.setStream(target)
    logger.handlers = [h for h in logger.handlers if getattr(h, "_nexora_engine", False)]


def get_logger(name: str) -> logging.Logger:
    if name == "nexora_engine" or name.startswith("nexora_engine."):
        return logging.getLogger(name)
    return logging.getLogger(f"nexora_engine.{name}")
