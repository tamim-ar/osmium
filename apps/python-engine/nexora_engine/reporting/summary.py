"""Normalize parser output into the public ``JobSummary`` model."""

from __future__ import annotations

from ..models import JobSummary
from .junit import JUnitSummary


def junit_job_summary(parsed: JUnitSummary, exit_code: int | None) -> JobSummary:
    return JobSummary(
        message=parsed.message,
        total=parsed.total,
        passed=parsed.passed,
        failed=parsed.failed,
        skipped=parsed.skipped,
        errors=parsed.errors,
        duration_ms=parsed.duration_ms,
        extra={"junit": True, "exitCode": exit_code},
    )


def missing_junit_summary(exit_code: int | None) -> JobSummary:
    return JobSummary(
        message=(
            f"pytest finished with exit code {exit_code} but no junit.xml report was produced"
        ),
        total=None,
        passed=None,
        failed=None,
        skipped=None,
        errors=None,
        duration_ms=None,
        extra={"junit": False, "exitCode": exit_code},
    )
