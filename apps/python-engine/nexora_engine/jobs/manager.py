"""Job queue, worker pool, lifecycle, logs, cancellation and artifact storage."""

from __future__ import annotations

import asyncio
import contextlib
import json
import mimetypes
import os
import secrets
import shutil
import time
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any

from pydantic import BaseModel, ValidationError

from ..config import Settings
from ..errors import EngineError
from ..logging_config import get_logger
from ..models import (
    ApiCollectionConfig,
    ApiJobConfig,
    ApiRequestSpec,
    ArtifactInfo,
    BrowserJobConfig,
    CustomJobConfig,
    EngineJob,
    JobCreateRequest,
    JobLogsResponse,
    JobSummary,
    MobileJobConfig,
    PytestJobConfig,
)
from ..security import (
    assert_allowed_repo_path,
    resolve_artifact_path,
    resolve_within,
    validate_artifact_name,
    validate_env_overrides,
    validate_http_url,
)
from ..util import iso, utc_now
from .errors import JobExecutionError
from .executors import run_job
from .outcome import ExecutionOutcome

logger = get_logger("jobs.manager")

JOB_KINDS = frozenset({"pytest", "browser", "api", "api_collection", "mobile", "custom"})
JOB_STATUSES = frozenset({"queued", "running", "succeeded", "failed", "cancelled", "timed_out", "error"})
TERMINAL_STATUSES = frozenset({"succeeded", "failed", "cancelled", "timed_out", "error"})
_SUBPROCESS_KINDS = frozenset({"pytest", "custom"})


class JobLog:
    """Append-only job log capped at ``cap`` bytes (extra output is drained and dropped)."""

    def __init__(self, path: Path, cap: int) -> None:
        self.path = path
        self.cap = cap
        self.stored_bytes = 0
        self.total_bytes = 0
        self.truncated = False
        self._fh: Any = path.open("wb")

    def write_bytes(self, data: bytes) -> None:
        if not data or self._fh is None:
            return
        self.total_bytes += len(data)
        remaining = self.cap - self.stored_bytes
        if remaining <= 0:
            self.truncated = True
            return
        chunk = data[:remaining]
        if len(chunk) < len(data):
            self.truncated = True
        try:
            self._fh.write(chunk)
            self._fh.flush()
        except (OSError, ValueError):  # pragma: no cover - disk failure
            return
        self.stored_bytes += len(chunk)

    def write_line(self, text: str) -> None:
        self.write_bytes(text.encode("utf-8", errors="replace") + b"\n")

    def flush(self) -> None:
        if self._fh is not None:
            with contextlib.suppress(OSError, ValueError):
                self._fh.flush()

    def close(self) -> None:
        if self._fh is not None:
            with contextlib.suppress(OSError, ValueError):
                self._fh.flush()
                self._fh.close()
            self._fh = None


@dataclass(eq=False)
class Job:
    """Mutable internal job record."""

    id: str
    kind: str
    name: str
    isolation_requested: str
    timeout_seconds: int
    repository_path: Path | None
    config: Any
    created_at: datetime
    settings: Settings
    created_seq: int = 0
    status: str = "queued"
    started_at: datetime | None = None
    finished_at: datetime | None = None
    exit_code: int | None = None
    error: str | None = None
    summary: JobSummary | None = None
    artifacts: list[ArtifactInfo] = field(default_factory=list)
    total_artifact_bytes: int = 0
    isolation_used: str | None = None
    queue_position: int | None = None
    cancel_requested: bool = False
    cancel_event: asyncio.Event = field(default_factory=asyncio.Event)
    finished_event: asyncio.Event = field(default_factory=asyncio.Event)
    task: asyncio.Task[Any] | None = None
    process_handle: Any = None
    log: JobLog | None = None
    finalized: bool = False
    slot_reserved: bool = False

    @property
    def job_dir(self) -> Path:
        return self.settings.jobs_dir / self.id

    @property
    def artifact_dir(self) -> Path:
        return self.job_dir / "artifacts"

    @property
    def tmp_dir(self) -> Path:
        return self.job_dir / "tmp"

    # -- artifacts ---------------------------------------------------------

    def _reserve_artifact(
        self, name: str, size: int, kind: str, content_type: str | None
    ) -> ArtifactInfo | None:
        validate_artifact_name(name)
        limits = self.settings
        others = [a for a in self.artifacts if a.name != name]
        existing = next((a for a in self.artifacts if a.name == name), None)
        if size > limits.artifact_max_bytes:
            self._artifact_warning(
                f"artifact '{name}' exceeds per-file limit ({size} > {limits.artifact_max_bytes} bytes)"
            )
            return None
        if len(others) >= limits.max_artifacts:
            self._artifact_warning(
                f"artifact '{name}' rejected: job already has {len(others)} artifacts"
            )
            return None
        other_total = sum(a.size for a in others)
        if other_total + size > limits.job_artifact_total_bytes:
            self._artifact_warning(
                f"artifact '{name}' rejected: total size limit ({limits.job_artifact_total_bytes} bytes) exceeded"
            )
            return None
        if existing is not None:
            self.artifacts = others
            self.total_artifact_bytes -= existing.size
        info = ArtifactInfo(
            name=name,
            kind=kind,
            size=size,
            content_type=content_type or mimetypes.guess_type(name)[0] or "application/octet-stream",
        )
        self.artifacts.append(info)
        self.total_artifact_bytes += size
        return info

    def _artifact_warning(self, message: str) -> None:
        logger.warning(message, extra={"jobId": self.id})
        if self.log is not None:
            self.log.write_line(f"WARNING: {message}")

    def add_existing_artifact(self, name: str, kind: str, content_type: str | None = None) -> ArtifactInfo | None:
        """Register a file already written directly into the artifacts dir."""
        validate_artifact_name(name)
        base = self.artifact_dir.resolve()
        base.mkdir(parents=True, exist_ok=True)
        path = (base / name).resolve()
        if path.parent != base or not path.is_file():
            return None
        size = path.stat().st_size
        info = self._reserve_artifact(name, size, kind, content_type)
        if info is None and size > self.settings.artifact_max_bytes:
            with contextlib.suppress(OSError):
                path.unlink()
        return info

    def add_artifact_bytes(
        self, name: str, data: bytes, kind: str, content_type: str | None = None
    ) -> ArtifactInfo | None:
        validate_artifact_name(name)
        info = self._reserve_artifact(name, len(data), kind, content_type)
        if info is None:
            return None
        self.artifact_dir.mkdir(parents=True, exist_ok=True)
        (self.artifact_dir / name).write_bytes(data)
        return info

    def add_artifact_file(
        self, src: Path, name: str, kind: str, content_type: str | None = None
    ) -> ArtifactInfo | None:
        validate_artifact_name(name)
        source = Path(src)
        if not source.is_file():
            return None
        size = source.stat().st_size
        info = self._reserve_artifact(name, size, kind, content_type)
        if info is None:
            return None
        self.artifact_dir.mkdir(parents=True, exist_ok=True)
        target = self.artifact_dir / name
        if source.resolve() != target.resolve():
            shutil.copyfile(source, target)
        return info

    # -- serialization -----------------------------------------------------

    def to_model(self) -> EngineJob:
        duration_ms: int | None = None
        if self.started_at is not None:
            end = self.finished_at or utc_now()
            duration_ms = max(0, int(round((end - self.started_at).total_seconds() * 1000)))
        log = self.log
        return EngineJob(
            id=self.id,
            kind=self.kind,
            name=self.name,
            status=self.status,  # type: ignore[arg-type]
            isolation_requested=self.isolation_requested,
            isolation_used=self.isolation_used,
            created_at=iso(self.created_at),
            started_at=iso(self.started_at) if self.started_at else None,
            finished_at=iso(self.finished_at) if self.finished_at else None,
            duration_ms=duration_ms,
            exit_code=self.exit_code,
            error=self.error,
            summary=self.summary,
            artifacts=list(self.artifacts),
            log_bytes=log.stored_bytes if log is not None else 0,
            stdout_truncated=log.truncated if log is not None else False,
            timeout_seconds=self.timeout_seconds,
            queue_position=self.queue_position if self.status == "queued" else None,
        )


def _validation_details(exc: ValidationError) -> list[dict[str, Any]]:
    details: list[dict[str, Any]] = []
    for err in exc.errors():
        item = {
            "loc": [str(part) for part in err.get("loc", [])],
            "msg": str(err.get("msg", "Invalid value")),
            "type": str(err.get("type", "value_error")),
        }
        details.append(item)
    return details


class JobManager:
    """Owns the job registry, worker pool and artifact/log access."""

    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self._jobs: dict[str, Job] = {}
        self._terminal_ids: deque[str] = deque()
        self._pending: deque[Job] = deque()
        self._busy = 0
        self._next_seq = 0
        self._shutdown = False
        self._started = False
        self._started_perf = time.perf_counter()
        self._workers: list[asyncio.Task[Any]] = []
        self._condition = asyncio.Condition()
        self._allowed_roots: set[Path] = {Path(r).resolve() for r in settings.allowed_roots}
        self._allowed_roots.add(Path(settings.work_dir).resolve())

    # -- lifecycle ---------------------------------------------------------

    async def start(self) -> None:
        if self._started:
            return
        self.settings.jobs_dir.mkdir(parents=True, exist_ok=True)
        self._started_perf = time.perf_counter()
        self._shutdown = False
        # Recreate primitives bound to the current event loop.
        self._condition = asyncio.Condition()
        self._workers = [
            asyncio.create_task(self._worker_loop(i), name=f"osmium-worker-{i}")
            for i in range(max(1, self.settings.max_workers))
        ]
        self._started = True

    async def stop(self) -> None:
        if not self._started:
            return
        self._shutdown = True
        async with self._condition:
            pending = list(self._pending)
            self._pending.clear()
            running = [
                job for job in self._jobs.values()
                if job.status == "running" and not job.finalized
            ]
            self._busy = 0
            self._condition.notify_all()
        for job in pending:
            if not job.finalized:
                job.cancel_requested = True
                job.slot_reserved = False
                self._finalize(job, status="cancelled", error="Engine shutting down")
        for job in running:
            job.cancel_requested = True
            job.cancel_event.set()
            if job.kind not in _SUBPROCESS_KINDS and job.task is not None and not job.task.done():
                job.task.cancel()
        workers = list(self._workers)
        if workers:
            done, not_done = await asyncio.wait(workers, timeout=10)
            for task in not_done:
                task.cancel()
            if not_done:
                await asyncio.gather(*not_done, return_exceptions=True)
        for job in list(self._jobs.values()):
            if not job.finalized:
                self._finalize(job, status="cancelled", error="Engine shutting down")
        self._workers = []
        self._started = False

    # -- workspaces --------------------------------------------------------

    def allowed_roots(self) -> list[Path]:
        return sorted(self._allowed_roots, key=lambda p: str(p).lower())

    def register_workspace(self, raw_path: str) -> Path:
        raw = (raw_path or "").strip()
        if not raw:
            raise EngineError("VALIDATION_FAILED", "Workspace path must not be empty", status=422)
        if "\x00" in raw:
            raise EngineError("VALIDATION_FAILED", "Workspace path contains a null byte", status=422)
        candidate = Path(os.path.expandvars(raw)).expanduser()
        if not candidate.is_absolute():
            raise EngineError(
                "VALIDATION_FAILED",
                "Workspace path must be an absolute host path",
                status=422,
                details={"path": raw},
            )
        try:
            resolved = candidate.resolve(strict=True)
        except OSError as exc:
            raise EngineError(
                "VALIDATION_FAILED",
                f"Workspace path does not exist: {exc}",
                status=422,
                details={"path": raw},
            ) from exc
        if not resolved.is_dir():
            raise EngineError(
                "VALIDATION_FAILED",
                "Workspace path must be a directory",
                status=422,
                details={"path": str(resolved)},
            )
        self._allowed_roots.add(resolved)
        return resolved

    # -- submission / validation ------------------------------------------

    def _new_job_id(self) -> str:
        while True:
            candidate = f"job_{secrets.token_hex(8)}"
            if candidate not in self._jobs:
                return candidate

    def _parse_config(self, model_cls: type[BaseModel], raw: Any, kind: str) -> Any:
        try:
            return model_cls.model_validate(raw or {})
        except ValidationError as exc:
            raise EngineError(
                "VALIDATION_FAILED",
                f"Invalid {kind} job config",
                status=422,
                details=_validation_details(exc),
            ) from exc

    def _validate_api_request(self, request: ApiRequestSpec, label: str) -> None:
        from ..api_testing.executor import _parse_form_body, substitute_variables

        # API jobs have no variable map, so any ``{{placeholder}}`` is a config error.
        fields: list[tuple[str, str | None]] = [
            ("url", request.url),
            ("body", request.body),
            ("auth.token", request.auth.token),
            ("auth.username", request.auth.username),
            ("auth.password", request.auth.password),
            ("auth.apiKeyName", request.auth.api_key_name),
            ("auth.apiKeyValue", request.auth.api_key_value),
        ]
        for index, header in enumerate(request.headers):
            fields.append((f"headers[{index}].key", header.key))
            fields.append((f"headers[{index}].value", header.value))
        for index, param in enumerate(request.query_params):
            fields.append((f"queryParams[{index}].key", param.key))
            fields.append((f"queryParams[{index}].value", param.value))
        for field_label, value in fields:
            if not value:
                continue
            try:
                substitute_variables(value, {})
            except EngineError as exc:
                raise EngineError(
                    "VALIDATION_FAILED",
                    f"{label}.{field_label}: {exc.message}",
                    status=422,
                    details={"field": field_label, **({"variable": exc.details["variable"]} if isinstance(exc.details, dict) and "variable" in exc.details else {})},
                ) from exc
        try:
            validate_http_url(request.url, label=f"{label}.url")
        except EngineError as exc:
            raise EngineError("VALIDATION_FAILED", exc.message, status=422, details=exc.details) from exc
        if request.body_type == "form":
            try:
                _parse_form_body(request.body or "")
            except EngineError as exc:
                raise EngineError("VALIDATION_FAILED", f"{label}: {exc.message}", status=422) from exc
        elif request.body_type == "json" and (request.body or ""):
            try:
                json.loads(request.body or "")
            except ValueError as exc:
                raise EngineError(
                    "VALIDATION_FAILED", f"{label}: body is not valid JSON: {exc}", status=422
                ) from exc

    def _validate_config(self, kind: str, raw_config: dict[str, Any], repo: Path | None) -> Any:
        if kind == "pytest":
            assert repo is not None
            config: PytestJobConfig = self._parse_config(PytestJobConfig, raw_config, kind)
            config.env = validate_env_overrides(config.env)
            if config.working_dir:
                cwd = resolve_within(repo, config.working_dir)
                if not cwd.is_dir():
                    raise EngineError(
                        "VALIDATION_FAILED",
                        f"workingDir does not exist inside the repository: {config.working_dir!r}",
                        status=422,
                        details={"workingDir": config.working_dir},
                    )
            return config
        if kind == "custom":
            config = self._parse_config(CustomJobConfig, raw_config, kind)
            if config.authorized is not True:
                raise EngineError(
                    "AUTHORIZATION_REQUIRED",
                    "Custom command execution requires config.authorized to be true",
                    status=422,
                )
            config.env = validate_env_overrides(config.env)
            return config
        if kind == "api":
            config = self._parse_config(ApiJobConfig, raw_config, kind)
            self._validate_api_request(config, "api request")
            return config
        if kind == "api_collection":
            config = self._parse_config(ApiCollectionConfig, raw_config, kind)
            for index, item in enumerate(config.requests):
                self._validate_api_request(item, f"requests[{index}]")
            return config
        if kind == "browser":
            config = self._parse_config(BrowserJobConfig, raw_config, kind)
            try:
                validate_http_url(config.url, label="url")
            except EngineError as exc:
                raise EngineError("VALIDATION_FAILED", exc.message, status=422, details=exc.details) from exc
            for index, header in enumerate(config.headers):
                if header.enabled and not header.key.strip():
                    raise EngineError(
                        "VALIDATION_FAILED",
                        f"headers[{index}].key must not be empty",
                        status=422,
                    )
            return config
        if kind == "mobile":
            config = self._parse_config(MobileJobConfig, raw_config, kind)
            try:
                validate_http_url(config.server_url, label="serverUrl")
            except EngineError as exc:
                raise EngineError("VALIDATION_FAILED", exc.message, status=422, details=exc.details) from exc
            return config
        raise EngineError("VALIDATION_FAILED", f"Unknown job kind: {kind}", status=422)

    async def submit(self, request: JobCreateRequest) -> Job:
        if self._shutdown:
            raise EngineError("ENGINE_ERROR", "Engine is shutting down", status=503)
        kind = request.kind
        if kind not in JOB_KINDS:
            raise EngineError(
                "VALIDATION_FAILED",
                f"Unknown job kind: {kind}",
                status=422,
                details={"kind": kind, "allowed": sorted(JOB_KINDS)},
            )
        timeout = request.timeout_seconds
        if timeout < self.settings.min_job_timeout or timeout > self.settings.max_job_timeout:
            raise EngineError(
                "VALIDATION_FAILED",
                f"timeoutSeconds must be between {self.settings.min_job_timeout} and {self.settings.max_job_timeout}",
                status=422,
                details={"timeoutSeconds": timeout},
            )

        repo_path: Path | None = None
        if kind in ("pytest", "custom"):
            if not request.repository_path:
                raise EngineError(
                    "VALIDATION_FAILED",
                    f"repositoryPath is required for {kind} jobs",
                    status=422,
                )
            repo_path = assert_allowed_repo_path(
                request.repository_path, self.allowed_roots(), label="repositoryPath"
            )

        config = self._validate_config(kind, request.config, repo_path)

        job_id = self._new_job_id()
        created_at = utc_now()
        job = Job(
            id=job_id,
            kind=kind,
            name=request.name,
            isolation_requested=request.isolation,
            timeout_seconds=timeout,
            repository_path=repo_path,
            config=config,
            created_at=created_at,
            settings=self.settings,
        )
        job.job_dir.mkdir(parents=True, exist_ok=True)
        job.artifact_dir.mkdir(parents=True, exist_ok=True)
        job.tmp_dir.mkdir(parents=True, exist_ok=True)
        job.log = JobLog(job.job_dir / "job.log", self.settings.job_log_cap)
        job.log.write_line(
            f"job created id={job.id} kind={kind} name={request.name!r} "
            f"isolationRequested={request.isolation} timeoutSeconds={timeout}"
        )

        async with self._condition:
            if self._shutdown:
                job.log.close()
                raise EngineError("ENGINE_ERROR", "Engine is shutting down", status=503)
            job.created_seq = self._next_seq
            self._next_seq += 1
            queued_waiting = sum(1 for j in self._pending if j.status == "queued" and not j.finalized)
            free_slots = self.settings.max_workers - self._busy - queued_waiting
            if free_slots > 0:
                # Reserve a worker slot immediately so callers see the job running.
                job.status = "running"
                job.started_at = created_at
                job.slot_reserved = True
                self._busy += 1
            else:
                job.status = "queued"
            self._jobs[job.id] = job
            self._pending.append(job)
            self._update_queue_positions_locked()
            self._condition.notify_all()
        logger.info(
            "Job submitted",
            extra={"jobId": job.id, "kind": kind, "status": job.status},
        )
        return job

    def _update_queue_positions_locked(self) -> None:
        queued = sorted(
            (j for j in self._jobs.values() if j.status == "queued" and not j.finalized),
            key=lambda j: j.created_seq,
        )
        position = {job.id: index + 1 for index, job in enumerate(queued)}
        for job in self._jobs.values():
            job.queue_position = position.get(job.id)

    # -- worker pool / execution ------------------------------------------

    async def _worker_loop(self, index: int) -> None:
        del index
        while True:
            try:
                async with self._condition:
                    while not self._pending and not self._shutdown:
                        await self._condition.wait()
                    if not self._pending and self._shutdown:
                        return
                    job = self._pending.popleft()
                    if job.finalized or job.status == "cancelled":
                        if job.slot_reserved:
                            job.slot_reserved = False
                            self._busy = max(0, self._busy - 1)
                        self._condition.notify_all()
                        continue
                    if not job.slot_reserved:
                        self._busy += 1
                    job.slot_reserved = False
                    if job.status == "queued":
                        job.status = "running"
                        job.started_at = utc_now()
                    if job.log is not None:
                        job.log.write_line("Job execution started")
                    self._update_queue_positions_locked()
                try:
                    await self._execute(job)
                finally:
                    async with self._condition:
                        self._busy = max(0, self._busy - 1)
                        self._condition.notify_all()
            except asyncio.CancelledError:
                return

    async def _execute(self, job: Job) -> None:
        job.task = asyncio.current_task()
        outcome: ExecutionOutcome
        try:
            if job.kind not in _SUBPROCESS_KINDS:
                job.isolation_used = "local_process"
                if job.isolation_requested == "docker" and job.log is not None:
                    job.log.write_line(
                        "WARNING: docker isolation is not available for "
                        f"{job.kind} jobs — running as local process"
                    )
            if job.kind in _SUBPROCESS_KINDS:
                outcome = await run_job(job, self.settings)
            else:
                if job.cancel_requested:
                    raise asyncio.CancelledError()
                outcome = await asyncio.wait_for(
                    run_job(job, self.settings), timeout=job.timeout_seconds
                )
        except asyncio.TimeoutError:
            if job.log is not None:
                job.log.write_line(f"Timeout after {job.timeout_seconds}s — aborting job")
            outcome = ExecutionOutcome(
                status="timed_out",
                error=f"Job exceeded timeout of {job.timeout_seconds}s",
                summary=job.summary,
            )
        except asyncio.CancelledError:
            if job.log is not None:
                job.log.write_line("Job cancelled")
            outcome = ExecutionOutcome(status="cancelled", error="Job cancelled", summary=job.summary)
        except JobExecutionError as exc:
            if job.log is not None:
                job.log.write_line(f"ERROR: {exc.message}")
            outcome = ExecutionOutcome(
                status=exc.status,
                error=exc.message,
                exit_code=exc.exit_code,
                summary=job.summary,
            )
        except EngineError as exc:
            if job.log is not None:
                job.log.write_line(f"ERROR: {exc.message}")
            outcome = ExecutionOutcome(status="error", error=exc.message, summary=job.summary)
        except Exception as exc:  # noqa: BLE001 - never crash the worker
            logger.exception("Job execution crashed", extra={"jobId": job.id})
            if job.log is not None:
                job.log.write_line(f"ERROR: unexpected {type(exc).__name__}: {exc}")
            outcome = ExecutionOutcome(
                status="error", error=f"{type(exc).__name__}: {exc}", summary=job.summary
            )
        finally:
            job.process_handle = None
        self._finalize(job, outcome=outcome)

    def _finalize(
        self,
        job: Job,
        *,
        outcome: ExecutionOutcome | None = None,
        status: str | None = None,
        error: str | None = None,
    ) -> None:
        if job.finalized:
            return
        job.finalized = True
        if outcome is not None:
            job.status = outcome.status
            job.error = outcome.error
            if outcome.summary is not None:
                job.summary = outcome.summary
            if outcome.exit_code is not None:
                job.exit_code = outcome.exit_code
        else:
            job.status = status or "error"
            job.error = error
        job.finished_at = utc_now()
        job.queue_position = None
        duration_ms: int | None = None
        if job.started_at is not None and job.finished_at is not None:
            duration_ms = max(
                0, int(round((job.finished_at - job.started_at).total_seconds() * 1000))
            )
        if job.summary is not None and job.summary.duration_ms is None:
            job.summary.duration_ms = duration_ms
        if job.log is not None:
            job.log.write_line(
                f"job finished status={job.status} exitCode={job.exit_code} durationMs={duration_ms}"
            )
            job.log.close()
        job.finished_event.set()
        self._terminal_ids.append(job.id)
        while len(self._terminal_ids) > self.settings.max_terminal_jobs:
            old_id = self._terminal_ids.popleft()
            old = self._jobs.get(old_id)
            if old is not None and old.finalized:
                if old.log is not None:
                    old.log.close()
                self._jobs.pop(old_id, None)
                logger.info("Dropped oldest terminal job record from memory", extra={"jobId": old_id})
        logger.info(
            "Job finished",
            extra={"jobId": job.id, "status": job.status, "exitCode": job.exit_code},
        )

    # -- queries -----------------------------------------------------------

    def _get(self, job_id: str) -> Job:
        job = self._jobs.get(job_id)
        if job is None:
            raise EngineError("JOB_NOT_FOUND", f"Job not found: {job_id}", status=404)
        return job

    def counts(self) -> tuple[int, int]:
        active = sum(1 for j in self._jobs.values() if j.status == "running" and not j.finalized)
        queued = sum(1 for j in self._jobs.values() if j.status == "queued" and not j.finalized)
        return active, queued

    def uptime_seconds(self) -> float:
        return round(time.perf_counter() - self._started_perf, 1)

    def get_job(self, job_id: str) -> EngineJob:
        self._update_queue_positions_locked()
        return self._get(job_id).to_model()

    def list_jobs(
        self, *, status: str | None = None, kind: str | None = None, limit: int = 50
    ) -> list[EngineJob]:
        if status is not None and status not in JOB_STATUSES:
            raise EngineError(
                "VALIDATION_FAILED",
                f"Unknown job status filter: {status}",
                status=422,
                details={"status": status, "allowed": sorted(JOB_STATUSES)},
            )
        if kind is not None and kind not in JOB_KINDS:
            raise EngineError(
                "VALIDATION_FAILED",
                f"Unknown job kind filter: {kind}",
                status=422,
                details={"kind": kind, "allowed": sorted(JOB_KINDS)},
            )
        limit = max(1, min(int(limit), 500))
        self._update_queue_positions_locked()
        jobs = sorted(self._jobs.values(), key=lambda j: j.created_seq, reverse=True)
        if status is not None:
            jobs = [j for j in jobs if j.status == status]
        if kind is not None:
            jobs = [j for j in jobs if j.kind == kind]
        return [job.to_model() for job in jobs[:limit]]

    def get_logs(self, job_id: str, offset: int = 0, limit: int = 65536) -> JobLogsResponse:
        job = self._get(job_id)
        if offset < 0:
            raise EngineError("VALIDATION_FAILED", "offset must be >= 0", status=422)
        if limit <= 0:
            raise EngineError("VALIDATION_FAILED", "limit must be > 0", status=422)
        limit = min(int(limit), 1024 * 1024)
        path = job.log.path if job.log is not None else job.job_dir / "job.log"
        if not path.is_file():
            return JobLogsResponse(
                job_id=job.id, offset=offset, total_bytes=0, content="", truncated=False
            )
        total = path.stat().st_size
        with path.open("rb") as handle:
            handle.seek(offset)
            chunk = handle.read(limit)
        return JobLogsResponse(
            job_id=job.id,
            offset=offset,
            total_bytes=total,
            content=chunk.decode("utf-8", errors="replace"),
            truncated=(offset + len(chunk)) < total,
        )

    async def cancel_job(self, job_id: str) -> Job:
        async with self._condition:
            job = self._jobs.get(job_id)
            if job is None:
                raise EngineError("JOB_NOT_FOUND", f"Job not found: {job_id}", status=404)
            if job.status in TERMINAL_STATUSES or job.finalized:
                raise EngineError(
                    "JOB_NOT_CANCELLABLE",
                    f"Job {job_id} is already finished with status '{job.status}'",
                    status=409,
                    details={"status": job.status},
                )
            job.cancel_requested = True
            if job.status == "queued":
                if job.log is not None:
                    job.log.write_line("Cancellation requested while queued")
                if job in self._pending:
                    self._pending.remove(job)
                self._finalize(job, status="cancelled", error="Job cancelled before start")
                self._update_queue_positions_locked()
                self._condition.notify_all()
                return job
            if job in self._pending:
                # Slot was reserved, but the worker has not picked the job up yet.
                self._pending.remove(job)
                if job.slot_reserved:
                    job.slot_reserved = False
                    self._busy = max(0, self._busy - 1)
                if job.log is not None:
                    job.log.write_line("Cancellation requested before execution started")
                self._finalize(job, status="cancelled", error="Job cancelled before start")
                self._update_queue_positions_locked()
                self._condition.notify_all()
                return job
            if job.log is not None:
                job.log.write_line("Cancellation requested")

        job.cancel_event.set()
        if job.kind not in _SUBPROCESS_KINDS and job.task is not None and not job.task.done():
            job.task.cancel()
        try:
            await asyncio.wait_for(job.finished_event.wait(), timeout=5.0)
        except asyncio.TimeoutError:
            logger.warning(
                "Job did not finish within 5s after cancellation request",
                extra={"jobId": job.id},
            )
        if job.finalized and job.status != "cancelled":
            raise EngineError(
                "JOB_NOT_CANCELLABLE",
                f"Job {job_id} finished with status '{job.status}' before cancellation",
                status=409,
                details={"status": job.status},
            )
        return job

    # -- artifacts ---------------------------------------------------------

    def list_artifacts(self, job_id: str) -> list[ArtifactInfo]:
        return list(self._get(job_id).artifacts)

    def get_artifact(self, job_id: str, name: str) -> tuple[Path, str]:
        job = self._get(job_id)
        path = resolve_artifact_path(job.artifact_dir, name)
        record = next((a for a in job.artifacts if a.name == name), None)
        if record is None or not path.is_file():
            # Do not leak whether an unregistered file exists on disk.
            raise EngineError("NOT_FOUND", f"Artifact not found: {name}", status=404)
        return path, record.content_type


__all__ = ["JobManager", "Job", "JobLog", "JOB_KINDS", "TERMINAL_STATUSES"]
