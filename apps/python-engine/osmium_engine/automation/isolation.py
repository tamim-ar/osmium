"""Isolation planning for pytest/custom jobs (Docker or local process)."""

from __future__ import annotations

from dataclasses import dataclass

from ..capabilities import get_docker_capability
from ..config import Settings
from ..jobs.errors import IsolationUnavailableError


@dataclass(frozen=True)
class IsolationPlan:
    mode: str  # "docker" | "local_process"
    warning: str | None = None


DOCKER_FALLBACK_WARNING = (
    "WARNING: docker isolation unavailable — running as local process"
)


async def plan_isolation(isolation_requested: str, settings: Settings) -> IsolationPlan:
    """Decide how to run a pytest/custom job.

    - ``local`` → always local.
    - ``docker`` → Docker when image + daemon available; otherwise fall back to a
      local process when allowed, or raise ``IsolationUnavailableError``.
    - ``auto`` → Docker when image + daemon available, otherwise local silently.
    """
    if isolation_requested == "local":
        return IsolationPlan("local_process")

    image = settings.docker_image
    docker_cap = await get_docker_capability(max_age=settings.capability_cache_seconds)
    docker_ready = bool(image) and docker_cap.available

    if docker_ready:
        return IsolationPlan("docker")

    if isolation_requested == "auto":
        return IsolationPlan("local_process")

    # Explicit docker request could not be satisfied.
    reasons: list[str] = []
    if not image:
        reasons.append("OSMIUM_ENGINE_DOCKER_IMAGE is not configured")
    if not docker_cap.available:
        reasons.append(f"docker daemon unavailable ({docker_cap.detail or 'not detected'})")
    reason = "; ".join(reasons) or "docker is unavailable"
    if settings.allow_local_fallback:
        return IsolationPlan("local_process", DOCKER_FALLBACK_WARNING)
    raise IsolationUnavailableError(
        f"Docker isolation requested but unavailable: {reason}. "
        "Local fallback is disabled (OSMIUM_ENGINE_ALLOW_LOCAL_FALLBACK=0)."
    )
