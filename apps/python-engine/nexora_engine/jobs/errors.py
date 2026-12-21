"""Errors raised while a job is executing (mapped to job status, not HTTP)."""

from __future__ import annotations


class JobExecutionError(Exception):
    """Fatal job setup/execution problem mapped to ``status``."""

    def __init__(self, message: str, *, status: str = "error", exit_code: int | None = None) -> None:
        super().__init__(message)
        self.message = message
        self.status = status
        self.exit_code = exit_code


class CapabilityUnavailableError(JobExecutionError):
    def __init__(self, message: str) -> None:
        if not message.startswith("CAPABILITY_UNAVAILABLE"):
            message = f"CAPABILITY_UNAVAILABLE: {message}"
        super().__init__(message, status="error")


class IsolationUnavailableError(JobExecutionError):
    def __init__(self, message: str) -> None:
        super().__init__(message, status="error")
