"""Pure log parsing/analysis: counts, normalization, top messages, anomalies."""

from __future__ import annotations

import re
from collections import Counter
from dataclasses import dataclass

from ..models import (
    ErrorLine,
    LogAnalysisResponse,
    LogLevels,
    LogSummaryCounts,
    TopMessage,
)
from ..security import truncate_text

MAX_TOP_MESSAGES = 15
MAX_ERROR_LINES = 50
MAX_SAMPLE_CHARS = 300
MAX_ERROR_TEXT_CHARS = 500

ERROR_RE = re.compile(
    r"\b(error|err|fatal|exception|traceback|critical|panic|failed|failure)\b", re.IGNORECASE
)
WARN_RE = re.compile(r"\b(warn|warning)\b", re.IGNORECASE)
INFO_RE = re.compile(r"\binfo\b", re.IGNORECASE)
DEBUG_RE = re.compile(r"\b(debug|trace|verbose)\b", re.IGNORECASE)

_ISO_TS_RE = re.compile(
    r"\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b"
)
_TIME_TS_RE = re.compile(r"\b\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\b")
_UUID_RE = re.compile(
    r"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b"
)
_IPV4_RE = re.compile(
    r"\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b"
)
_MEM_ADDR_RE = re.compile(r"\b0x[0-9a-fA-F]+\b")
_HEX_RE = re.compile(r"\b[0-9a-fA-F]{8,}\b")
_QUOTED_ID_RE = re.compile(r"(['\"])([A-Za-z0-9][A-Za-z0-9_\-:.]{5,})\1")
_NUMBER_RE = re.compile(r"\b\d+(?:\.\d+)?\b")

_STACK_LINE_RE = re.compile(
    r"^\s*(?:Traceback\b|File \".*\", line \d+|at\s+[\w.$#<>/]+\(.*\))"
)


def classify_line(line: str) -> str:
    """Classify a line into error/warn/info/debug/other by keyword priority."""
    if ERROR_RE.search(line):
        return "error"
    if WARN_RE.search(line):
        return "warn"
    if INFO_RE.search(line):
        return "info"
    if DEBUG_RE.search(line):
        return "debug"
    return "other"


def normalize_message(line: str) -> str:
    """Replace volatile tokens (timestamps, ids, numbers, ...) with placeholders."""
    text = line
    text = _ISO_TS_RE.sub("<ts>", text)
    text = _TIME_TS_RE.sub("<ts>", text)
    text = _UUID_RE.sub("<uuid>", text)
    text = _IPV4_RE.sub("<ip>", text)
    text = _MEM_ADDR_RE.sub("<hex>", text)
    text = _HEX_RE.sub("<hex>", text)
    text = _QUOTED_ID_RE.sub("<id>", text)
    text = _NUMBER_RE.sub("<num>", text)
    return " ".join(text.split())


@dataclass
class _Group:
    message: str
    level: str
    count: int
    first_line: int
    sample: str


def analyze_logs(
    content: str,
    filename: str | None = None,
    max_lines: int = 200000,
) -> LogAnalysisResponse:
    """Analyze log text (pure function; deterministic and side-effect free)."""
    del filename  # accepted for API symmetry; not needed for the analysis result
    all_lines = content.splitlines()
    truncated_input = len(all_lines) > max_lines
    lines = all_lines[:max_lines]

    counts: Counter[str] = Counter()
    groups: dict[tuple[str, str], _Group] = {}
    errors: list[ErrorLine] = []
    non_empty = 0

    consecutive_stack = 0
    max_consecutive_stack = 0

    for index, line in enumerate(lines, start=1):
        if line.strip():
            non_empty += 1
        level = classify_line(line)
        counts[level] += 1
        if level == "error" and len(errors) < MAX_ERROR_LINES:
            errors.append(ErrorLine(line=index, text=truncate_text(line, MAX_ERROR_TEXT_CHARS)))

        normalized = normalize_message(line)
        if normalized:
            key = (normalized, level)
            group = groups.get(key)
            if group is None:
                groups[key] = _Group(
                    message=normalized,
                    level=level,
                    count=1,
                    first_line=index,
                    sample=truncate_text(line.strip(), MAX_SAMPLE_CHARS),
                )
            else:
                group.count += 1

        if _STACK_LINE_RE.match(line):
            consecutive_stack += 1
            max_consecutive_stack = max(max_consecutive_stack, consecutive_stack)
        else:
            consecutive_stack = 0

    ordered = sorted(groups.values(), key=lambda g: (-g.count, g.first_line))
    top_messages = [
        TopMessage(
            message=g.message,
            count=g.count,
            level=g.level,  # type: ignore[arg-type]
            first_line=g.first_line,
            sample=g.sample,
        )
        for g in ordered[:MAX_TOP_MESSAGES]
    ]

    anomalies: list[str] = []
    if truncated_input:
        anomalies.append(f"Input truncated to {max_lines} lines for analysis")
    if max_consecutive_stack >= 3:
        anomalies.append("Stack trace detected")
    repeated_errors = [g for g in ordered if g.level == "error" and g.count >= 3]
    for group in repeated_errors[:5]:
        anomalies.append(
            f"{group.count} repeated error messages: {truncate_text(group.message, 120)}"
        )
    if non_empty > 0 and (counts["error"] / non_empty) > 0.25:
        anomalies.append("Error rate above 25% of lines")

    total = len(lines)
    summary = LogSummaryCounts(
        total_lines=total,
        non_empty_lines=non_empty,
        error_count=counts["error"],
        warning_count=counts["warn"],
        info_count=counts["info"],
        debug_count=counts["debug"],
        other_count=counts["other"],
        bytes=len(content.encode("utf-8")),
    )
    levels = LogLevels(
        error=counts["error"],
        warn=counts["warn"],
        info=counts["info"],
        debug=counts["debug"],
        other=counts["other"],
    )
    return LogAnalysisResponse(
        summary=summary,
        levels=levels,
        top_messages=top_messages,
        errors=errors,
        anomalies=anomalies,
    )
