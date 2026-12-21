"""Tolerant JUnit XML parsing and summary normalization."""

from __future__ import annotations

import xml.etree.ElementTree as ET
from dataclasses import dataclass
from pathlib import Path


class JUnitParseError(ValueError):
    pass


@dataclass(frozen=True)
class JUnitSummary:
    total: int
    passed: int
    failed: int
    skipped: int
    errors: int
    duration_ms: int
    message: str


def _local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def _as_int(value: str | None, default: int = 0) -> int:
    try:
        return int(value or default)
    except (TypeError, ValueError):
        return default


def _as_float(value: str | None, default: float = 0.0) -> float:
    try:
        return float(value or default)
    except (TypeError, ValueError):
        return default


def _duration_ms(root: ET.Element) -> int:
    root_time = root.attrib.get("time")
    if root_time is not None:
        return max(0, int(round(_as_float(root_time) * 1000)))
    total_seconds = 0.0
    for element in root.iter():
        if _local_name(element.tag) == "testsuite":
            total_seconds += _as_float(element.attrib.get("time"))
    return max(0, int(round(total_seconds * 1000)))


def _format_message(total: int, passed: int, failed: int, errors: int, skipped: int) -> str:
    if total == 0:
        return "No tests were collected"
    if failed == 0 and errors == 0:
        base = f"{total} test{'s' if total != 1 else ''} passed"
        if skipped:
            base += f", {skipped} skipped"
        return base
    return (
        f"{total} tests: {passed} passed, {failed} failed, "
        f"{errors} errors, {skipped} skipped"
    )


def parse_junit_xml(text: str) -> JUnitSummary:
    """Parse a JUnit XML document into a normalized summary."""
    if not text or not text.strip():
        raise JUnitParseError("JUnit XML is empty")
    try:
        root = ET.fromstring(text)
    except ET.ParseError as exc:
        raise JUnitParseError(f"Invalid JUnit XML: {exc}") from exc
    if _local_name(root.tag) not in ("testsuites", "testsuite", "testcase"):
        raise JUnitParseError(f"Unexpected JUnit root element: {_local_name(root.tag)}")

    total = 0
    failed = 0
    errors = 0
    skipped = 0
    for element in root.iter():
        if _local_name(element.tag) != "testcase":
            continue
        total += 1
        child_names = {_local_name(child.tag) for child in element}
        if "error" in child_names:
            errors += 1
        elif "failure" in child_names:
            failed += 1
        elif "skipped" in child_names:
            skipped += 1

    if total == 0:
        # Some generators only provide aggregate attributes.
        total = _as_int(root.attrib.get("tests"))
        failed = _as_int(root.attrib.get("failures"))
        errors = _as_int(root.attrib.get("errors"))
        skipped = _as_int(root.attrib.get("skipped"))
        if total == 0 and any(key in root.attrib for key in ("failures", "errors", "skipped")):
            total = failed + errors + skipped
        passed = max(0, total - failed - errors - skipped)
    else:
        passed = max(0, total - failed - errors - skipped)

    return JUnitSummary(
        total=total,
        passed=passed,
        failed=failed,
        skipped=skipped,
        errors=errors,
        duration_ms=_duration_ms(root),
        message=_format_message(total, passed, failed, errors, skipped),
    )


def parse_junit_file(path: str | Path, *, max_bytes: int = 20 * 1024 * 1024) -> JUnitSummary:
    file_path = Path(path)
    if not file_path.is_file():
        raise FileNotFoundError(f"JUnit report not found: {file_path}")
    size = file_path.stat().st_size
    if size > max_bytes:
        raise JUnitParseError(f"JUnit report is too large ({size} bytes)")
    return parse_junit_xml(file_path.read_text(encoding="utf-8", errors="replace"))
