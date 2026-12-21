"""Controlled subprocess environments for user repositories."""

from __future__ import annotations

import os
from collections.abc import Mapping

from ..logging_config import get_logger

logger = get_logger("automation.env")

# Environment variables inherited from the engine process (allowlist only).
ALLOWED_PARENT_ENV = (
    "PATH",
    "SYSTEMROOT",
    "COMSPEC",
    "TEMP",
    "TMP",
    "HOME",
    "USERPROFILE",
    "LANG",
    "PATHEXT",
    "WINDIR",
    "SYSTEMDRIVE",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "OS",
)

FIXED_ENV = {
    "PYTHONIOENCODING": "utf-8",
    "PYTHONUNBUFFERED": "1",
    "PYTHONDONTWRITEBYTECODE": "1",
}


def _lookup_parent_env(key: str, parent: Mapping[str, str]) -> str | None:
    if key in parent:
        return parent[key]
    upper = key.upper()
    for candidate, value in parent.items():
        if candidate.upper() == upper:
            return value
    return None


def build_controlled_env(
    overrides: Mapping[str, str] | None = None,
    job_id: str | None = None,
    *,
    parent_env: Mapping[str, str] | None = None,
) -> dict[str, str]:
    """Build a minimal environment: allowlist + fixed values + job overrides.

    Parent variables outside :data:`ALLOWED_PARENT_ENV` (for example API keys in
    the engine's own environment) never reach user test processes.
    """
    parent = os.environ if parent_env is None else parent_env
    env: dict[str, str] = {}
    for key in ALLOWED_PARENT_ENV:
        value = _lookup_parent_env(key, parent)
        if value is not None:
            env[key] = value
    env.update(FIXED_ENV)
    if job_id:
        env["OSMIUM_JOB_ID"] = job_id
    for key, value in (overrides or {}).items():
        env[str(key)] = str(value)
    return env
