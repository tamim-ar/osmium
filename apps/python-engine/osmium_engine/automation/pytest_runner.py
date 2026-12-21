"""Pytest job execution with controlled env, JUnit reporting and optional Docker."""

from __future__ import annotations

import shutil
import sys
from pathlib import Path
from typing import Any

from ..config import Settings
from ..jobs.errors import CapabilityUnavailableError, JobExecutionError
from ..jobs.outcome import ExecutionOutcome
from ..jobs.runner import ProcessHandle, run_process
from ..models import JobSummary, PytestJobConfig
from ..reporting.junit import JUnitParseError, parse_junit_file
from ..reporting.summary import junit_job_summary, missing_junit_summary
from ..security import resolve_within
from .env import build_controlled_env
from .isolation import plan_isolation


def has_junit_flag(args: list[str]) -> bool:
    for arg in args:
        if arg == "--junitxml" or arg.startswith("--junitxml="):
            return True
    return False


def build_pytest_args(args: list[str], junit_path: str, cache_dir: str) -> list[str]:
    """Append JUnit XML output (unless specified) and force cache_dir into the job dir."""
    result = list(args)
    if not has_junit_flag(result):
        result.extend(["--junitxml", junit_path])
    result.extend(["-o", f"cache_dir={cache_dir}"])
    return result


def docker_run_prefix(
    *,
    executable: str,
    container_name: str,
    repo: Path,
    artifact_dir: Path,
    tmp_dir: Path,
    workdir: str,
    env: dict[str, str],
    image: str,
) -> list[str]:
    """Build the ``docker run`` argument list (exec form, no shell)."""
    command: list[str] = [
        executable,
        "run",
        "--rm",
        "--network",
        "none",
        "--cpus",
        "1",
        "--memory",
        "512m",
        "--pids-limit",
        "128",
        "--name",
        container_name,
        "-v",
        f"{repo}:/workspace:ro",
        "-v",
        f"{artifact_dir}:/artifacts",
        "-v",
        f"{tmp_dir}:/tmp",
        "-w",
        workdir,
    ]
    for key, value in env.items():
        command.extend(["-e", f"{key}={value}"])
    command.append(image)
    return command


def docker_workdir(relative: Path) -> str:
    posix = relative.as_posix()
    if posix in ("", "."):
        return "/workspace"
    return f"/workspace/{posix}"


async def run_pytest_job(job: Any, config: PytestJobConfig, settings: Settings) -> ExecutionOutcome:
    repo: Path = job.repository_path
    if repo is None:
        raise JobExecutionError("pytest jobs require repositoryPath", status="error")
    cwd = resolve_within(repo, config.working_dir or "")
    if not cwd.is_dir():
        raise JobExecutionError(
            f"workingDir does not exist inside the repository: {config.working_dir!r}",
            status="error",
        )
    plan = await plan_isolation(job.isolation_requested, settings)
    if plan.warning:
        job.log.write_line(plan.warning)

    env = build_controlled_env(config.env, job.id)
    junit_local = job.artifact_dir / "junit.xml"
    job.tmp_dir.mkdir(parents=True, exist_ok=True)

    async def _run_docker() -> tuple[Any, str]:
        docker_exe = shutil.which("docker")
        if not docker_exe:
            raise CapabilityUnavailableError("docker CLI not found on PATH")
        relative = cwd.relative_to(repo)
        inner_args = build_pytest_args(
            config.args, "/artifacts/junit.xml", "/tmp/pytest_cache"
        )
        container_name = f"osmium-{job.id}"
        command = docker_run_prefix(
            executable=docker_exe,
            container_name=container_name,
            repo=repo,
            artifact_dir=job.artifact_dir,
            tmp_dir=job.tmp_dir,
            workdir=docker_workdir(relative),
            env=env,
            image=settings.docker_image or "",
        )
        command.extend(["python", "-m", "pytest", *inner_args])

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

    async def _run_local() -> tuple[Any, str]:
        job.isolation_used = "local_process"
        command = [
            sys.executable,
            "-m",
            "pytest",
            *build_pytest_args(
                config.args,
                str(junit_local),
                str(job.job_dir / "pytest_cache"),
            ),
        ]

        async def on_started(handle: ProcessHandle) -> None:
            job.process_handle = handle

        result = await run_process(
            command,
            cwd=cwd,
            env=env,
            timeout_seconds=job.timeout_seconds,
            log=job.log,
            cancel_event=job.cancel_event,
            on_started=on_started,
        )
        return result, "local_process"

    if plan.mode == "docker":
        result, _ = await _run_docker()
        if result.spawn_error and settings.allow_local_fallback:
            job.log.write_line("WARNING: docker isolation unavailable — running as local process")
            job.isolation_used = None
            result, _ = await _run_local()
        elif result.spawn_error:
            raise JobExecutionError(
                f"Docker isolation failed to start and local fallback is disabled: {result.spawn_error}",
                status="error",
            )
    else:
        result, _ = await _run_local()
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
    summary: JobSummary
    if junit_local.is_file():
        job.add_existing_artifact("junit.xml", "report", "application/xml")
        try:
            parsed = parse_junit_file(junit_local)
            summary = junit_job_summary(parsed, exit_code)
        except JUnitParseError as exc:
            summary = JobSummary(
                message=f"pytest finished with exit code {exit_code} but junit.xml could not be parsed: {exc}",
                extra={"junit": False, "exitCode": exit_code},
            )
    else:
        summary = missing_junit_summary(exit_code)

    if result.log_truncated:
        summary.extra["stdoutTruncated"] = True

    if exit_code == 0:
        return ExecutionOutcome(status="succeeded", summary=summary, exit_code=exit_code)
    return ExecutionOutcome(
        status="failed",
        error=summary.message or f"pytest exited with code {exit_code}",
        summary=summary,
        exit_code=exit_code,
    )
