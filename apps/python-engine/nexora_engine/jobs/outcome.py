"""Result of executing one job (returned by executors to the manager)."""

from __future__ import annotations

from dataclasses import dataclass

from ..models import JobSummary


@dataclass
class ExecutionOutcome:
    status: str  # succeeded | failed | cancelled | timed_out | error
    error: str | None = None
    summary: JobSummary | None = None
    exit_code: int | None = None
