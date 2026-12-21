"""Subprocess execution with timeouts, log caps and process-tree termination."""

from __future__ import annotations

import asyncio
import contextlib
import os
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Awaitable, Callable

from ..logging_config import get_logger
from ..security import redact_url

logger = get_logger("jobs.runner")

_IS_WINDOWS = sys.platform.startswith("win")
_READ_CHUNK = 64 * 1024


@dataclass
class RunResult:
    exit_code: int | None = None
    timed_out: bool = False
    cancelled: bool = False
    spawn_error: str | None = None
    duration_ms: int = 0
    log_truncated: bool = False


@dataclass
class ProcessHandle:
    """A live subprocess plus optional docker container name."""

    process: Any
    docker_name: str | None = None


def redact_command_for_log(command: list[str]) -> str:
    """Render a command for logs without obvious secrets."""
    redacted: list[str] = []
    redact_next = False
    for arg in command:
        if redact_next:
            redacted.append("REDACTED")
            redact_next = False
            continue
        lowered = arg.lower()
        if lowered in ("--token", "--api-key", "--apikey", "--password", "--secret", "--auth"):
            redacted.append(arg)
            redact_next = True
            continue
        if "=" in arg:
            name, value = arg.split("=", 1)
            if name.lower().lstrip("-") in (
                "token",
                "api-key",
                "apikey",
                "password",
                "secret",
                "auth",
                "access_token",
            ):
                redacted.append(f"{name}=REDACTED")
                continue
        if "://" in arg:
            redacted.append(redact_url(arg))
            continue
        redacted.append(arg)
    return " ".join(redacted)


def _platform_spawn_kwargs() -> dict[str, Any]:
    if _IS_WINDOWS:
        return {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP}
    return {"start_new_session": True}


async def _pump(stream: asyncio.StreamReader | None, log: Any) -> None:
    if stream is None:
        return
    while True:
        chunk = await stream.read(_READ_CHUNK)
        if not chunk:
            break
        log.write_bytes(chunk)


async def _kill_process_tree(process: Any, docker_name: str | None = None) -> None:
    pid = process.pid
    if _IS_WINDOWS:
        try:
            killer = await asyncio.create_subprocess_exec(
                "taskkill",
                "/F",
                "/T",
                "/PID",
                str(pid),
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL,
            )
            with contextlib.suppress(Exception):
                await asyncio.wait_for(killer.wait(), timeout=5)
        except (OSError, asyncio.SubprocessError):
            pass
        if process.returncode is None:
            with contextlib.suppress(ProcessLookupError, OSError):
                process.kill()
    else:
        try:
            os.killpg(os.getpgid(pid), 15)  # SIGTERM
        except (ProcessLookupError, PermissionError, OSError):
            with contextlib.suppress(ProcessLookupError, OSError):
                process.terminate()
        try:
            await asyncio.wait_for(process.wait(), timeout=2)
        except (asyncio.TimeoutError, Exception):
            pass
        if process.returncode is None:
            try:
                os.killpg(os.getpgid(pid), 9)  # SIGKILL
            except (ProcessLookupError, PermissionError, OSError):
                with contextlib.suppress(ProcessLookupError, OSError):
                    process.kill()
    if docker_name:
        await _remove_docker_container(docker_name)


async def _remove_docker_container(name: str) -> None:
    docker = shutil.which("docker")
    if not docker:
        return
    try:
        proc = await asyncio.create_subprocess_exec(
            docker,
            "rm",
            "-f",
            name,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
        )
        with contextlib.suppress(Exception):
            await asyncio.wait_for(proc.wait(), timeout=10)
    except (OSError, asyncio.SubprocessError):
        pass


async def run_process(
    command: list[str],
    *,
    cwd: Path,
    env: dict[str, str],
    timeout_seconds: int,
    log: Any,
    cancel_event: asyncio.Event,
    on_started: Callable[[ProcessHandle], Awaitable[None]] | None = None,
    docker_name: str | None = None,
) -> RunResult:
    """Run ``command`` (exec form, no shell) and stream output into ``log``."""
    started = time.perf_counter()
    if cancel_event.is_set():
        return RunResult(cancelled=True, duration_ms=0)
    if not Path(cwd).exists():
        return RunResult(
            spawn_error=f"Working directory does not exist: {cwd}",
            duration_ms=0,
        )
    log.write_line(f"$ {redact_command_for_log(command)}")
    log.write_line(f"cwd={cwd}")
    try:
        process = await asyncio.create_subprocess_exec(
            *command,
            cwd=str(cwd),
            env=env,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
            **_platform_spawn_kwargs(),
        )
    except FileNotFoundError:
        message = f"Command not found: {command[0]}"
        log.write_line(f"ERROR: {message}")
        return RunResult(spawn_error=message, duration_ms=_elapsed(started))
    except (OSError, ValueError, NotImplementedError) as exc:
        message = f"Failed to start command: {exc}"
        log.write_line(f"ERROR: {message}")
        return RunResult(spawn_error=message, duration_ms=_elapsed(started))

    handle = ProcessHandle(process=process, docker_name=docker_name)
    if on_started is not None:
        try:
            await on_started(handle)
        except Exception:  # pragma: no cover - defensive
            logger.exception("on_started callback failed")

    readers = [asyncio.create_task(_pump(process.stdout, log))]
    wait_task = asyncio.create_task(process.wait())
    cancel_task = asyncio.create_task(cancel_event.wait())
    timed_out = False
    cancelled = False
    try:
        done, _ = await asyncio.wait(
            {wait_task, cancel_task},
            timeout=timeout_seconds,
            return_when=asyncio.FIRST_COMPLETED,
        )
        if wait_task not in done:
            if cancel_task in done:
                cancelled = True
                log.write_line("Cancellation requested — terminating process tree")
            else:
                timed_out = True
                log.write_line(
                    f"Timeout after {timeout_seconds}s — terminating process tree"
                )
            await _kill_process_tree(process, docker_name)
            with contextlib.suppress(asyncio.TimeoutError, Exception):
                await asyncio.wait_for(wait_task, timeout=10)
            if process.returncode is None:
                with contextlib.suppress(ProcessLookupError, OSError):
                    process.kill()
                with contextlib.suppress(asyncio.TimeoutError, Exception):
                    await asyncio.wait_for(wait_task, timeout=5)
    finally:
        cancel_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await cancel_task
        if readers:
            try:
                await asyncio.wait_for(
                    asyncio.gather(*readers, return_exceptions=True), timeout=10
                )
            except (asyncio.TimeoutError, Exception):
                for reader in readers:
                    reader.cancel()
        log.flush()

    exit_code = process.returncode
    if cancelled:
        log.write_line(f"Process terminated (exit code {exit_code})")
    elif timed_out:
        log.write_line(f"Process terminated after timeout (exit code {exit_code})")
    else:
        log.write_line(f"Process exited with code {exit_code}")
    return RunResult(
        exit_code=exit_code,
        timed_out=timed_out,
        cancelled=cancelled,
        duration_ms=_elapsed(started),
        log_truncated=bool(getattr(log, "truncated", False)),
    )


def _elapsed(started: float) -> int:
    return max(0, int(round((time.perf_counter() - started) * 1000)))
