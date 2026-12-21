"""Small shared time/serialization helpers."""

from __future__ import annotations

import time
from datetime import datetime, timezone


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def iso(moment: datetime | None = None) -> str:
    value = moment or utc_now()
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    value = value.astimezone(timezone.utc)
    return value.strftime("%Y-%m-%dT%H:%M:%S.") + f"{value.microsecond // 1000:03d}Z"


def iso_now() -> str:
    return iso(utc_now())


def iso_from_timestamp(timestamp: float) -> str:
    return iso(datetime.fromtimestamp(timestamp, tz=timezone.utc))


def elapsed_ms(started: float, finished: float | None = None) -> int:
    end = time.perf_counter() if finished is None else finished
    return max(0, int(round((end - started) * 1000)))
