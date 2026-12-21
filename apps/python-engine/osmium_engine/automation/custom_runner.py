"""Authorized custom command jobs (exec form only, no shell)."""

from __future__ import annotations

import shutil
import sys
from pathlib import Path
from typing import Any

from ..config import Settings
from ..jobs.errors import CapabilityUnavailableError, JobExecutionError
from ..jobs.outcome import ExecutionOutcome
from ..jobs.runner import ProcessHandle, run_process
from ..models import CustomJobConfig, JobSummary
from .env import build_controlled_env
from .isolation import plan_isolation
from .pytest_runner import docker_run_prefix

_ALLOWED_COMMANDS = ("pytest", "python", "node", "pnpm", "npm", "npx")


def resolve_local_command(name: str, args: list[str]) -> list[str]:
    """Resolve an allowed command name to an exec-form argv list."""
    if name not in _ALLOWED_COMMANDS:
        raise JobExecutionError(f"Unsupported command: {name}", status="error")
    if name == "pytest":
        return [sys.executable, "-m", "pytest", *args]
    if name == "python":
        return [sys.executable, *args]
    executable = shutil.which(name)
    if not executable:
        raise CapabilityUnavailableError(f"{name} was not found on PATH")
    return [executable, *args]


def _container_command(name: str, args: list[str]) -> list[str]:
    if name == "pytest":
        return ["python", "-m", "pytest", *args]
    if name == "python":
        return ["python", *args]
    return [name, *args]


async def run_custom_job(job: Any, config: CustomJobConfig, settings: Settings) -> ExecutionOutcome:
    if config.authorized is not True:
        # Defense in depth: submission already enforces this.
        raise JobExecutionError(
            "AUTHORIZATION_REQUIRED: custom commands require authorized: true", status="error"
        )
    repo: Path | None = job.repository_path
    if repo is None:
        raise JobExecutionError("custom jobs require repositoryPath", status="error")

    plan = await plan_isolation(job.isolation_requested, settings)
    if plan.warning:
        job.log.write_line(plan.warning)

    env = build_controlled_env(config.env, job.id)
    job.tmp_dir.mkdir(parents=True, exist_ok=True)

    async def _run_local() -> Any:
        command = resolve_local_command(config.command, config.args)
        job.isolation_used = "local_process"

        async def on_started(handle: ProcessHandle) -> None:
            job.process_handle = handle

        return await run_process(
            command,
            cwd=repo,
            env=env,
            timeout_seconds=job.timeout_seconds,
            log=job.log,
            cancel_event=job.cancel_event,
            on_started=on_started,
        )

    async def _run_docker() -> tuple[Any, str]:
        docker_exe = shutil.which("docker")
        if not docker_exe:
            raise CapabilityUnavailableError("docker CLI not found on PATH")
        container_name = f"osmium-{job.id}"
        command = docker_run_prefix(
            executable=docker_exe,
            container_name=container_name,
            repo=repo,
            artifact_dir=job.artifact_dir,
            tmp_dir=job.tmp_dir,
            workdir="/workspace",
            env=env,
            image=settings.docker_image or "",
        )
        command.extend(_container_command(config.command, config.args))

        async def on_started(handle: ProcessHandle) -> None:
            job.process_handle = handle
            job.isolation_used = "docker"

        result = await run_process(
            command,
            cwd=repo,
            env=env,
            timeout_seconds=job.timeout_seconds,
            log=job.log,
            cancel_event=job.cancel_event,
            on_started=on_started,
            docker_name=container_name,
        )
        return result, "docker"

    if plan.mode == "docker":
        result, _ = await _run_docker()
        if result.spawn_error and settings.allow_local_fallback:
            job.log.write_line("WARNING: docker isolation unavailable — running as local process")
            job.isolation_used = None
            result = await _run_local()
        elif result.spawn_error:
            raise JobExecutionError(
                f"Docker isolation failed to start and local fallback is disabled: {result.spawn_error}",
                status="error",
            )
    else:
        result = await _run_local()
    job.process_handle = None

    if result.spawn_error:
        if "not found" in result.spawn_error.lower():
            raise CapabilityUnavailableError(result.spawn_error)
        raise JobExecutionError(result.spawn_error, status="error")
    if result.cancelled:
        return ExecutionOutcome(
            status="cancelled", error="Job cancelled", exit_code=result.exit_code
        )
    if result.timed_out:
        return ExecutionOutcome(
            status="timed_out",
            error=f"Job exceeded timeout of {job.timeout_seconds}s",
            exit_code=result.exit_code,
        )

    exit_code = result.exit_code if result.exit_code is not None else -1
    summary = JobSummary(
        message=(
            f"Command '{config.command}' exited with code {exit_code}"
            if exit_code == 0
            else f"Command '{config.command}' failed with exit code {exit_code}"
        ),
        extra={"exitCode": exit_code},
    )
    if result.log_truncated:
        summary.extra["stdoutTruncated"] = True
    if exit_code == 0:
        return ExecutionOutcome(status="succeeded", summary=summary, exit_code=0)
    return ExecutionOutcome(
        status="failed",
        error=f"Command '{config.command}' failed with exit code {exit_code}",
        summary=summary,
        exit_code=exit_code,
    )
