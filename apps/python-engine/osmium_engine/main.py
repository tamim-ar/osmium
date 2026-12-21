"""FastAPI application factory and HTTP routes for the OSMIUM Python engine."""

from __future__ import annotations

import time
from contextlib import asynccontextmanager
from typing import Any, AsyncIterator

from fastapi import FastAPI, Query
from fastapi.responses import FileResponse

from .api_testing.executor import execute_api_request
from .capabilities import detect_capabilities
from .config import SERVICE_NAME, SERVICE_VERSION, Settings
from .errors import register_exception_handlers
from .jobs.manager import JobManager
from .log_analysis.analyzer import analyze_logs
from .logging_config import get_logger, setup_logging
from .models import (
    ApiExecuteRequest,
    ApiResponse,
    ArtifactsResponse,
    CancelJobResponse,
    EngineJob,
    HealthCapability,
    HealthResponse,
    JobCreateRequest,
    JobLogsResponse,
    JobsListResponse,
    LogAnalysisResponse,
    LogAnalyzeRequest,
    MonitoringRequest,
    MonitoringResponse,
    WorkspaceRegisterRequest,
    WorkspaceRegisterResponse,
    WorkspacesResponse,
)
from .monitoring.checks import check_monitoring
from .security import BodySizeLimitMiddleware
from .util import iso_now

logger = get_logger("main")


def create_app(settings: Settings | None = None) -> FastAPI:
    """Build an isolated engine application (one JobManager per app)."""
    resolved = settings or Settings.from_env()
    setup_logging(resolved.log_level)
    manager = JobManager(resolved)

    @asynccontextmanager
    async def lifespan(application: FastAPI) -> AsyncIterator[None]:
        await manager.start()
        application.state.started_perf = time.perf_counter()
        logger.info(
            "OSMIUM python engine started",
            extra={
                "workDir": str(resolved.work_dir),
                "maxWorkers": resolved.max_workers,
                "host": resolved.host,
                "port": resolved.port,
            },
        )
        try:
            yield
        finally:
            await manager.stop()
            logger.info("OSMIUM python engine stopped")

    app = FastAPI(
        title="OSMIUM Python Engine",
        description=(
            "Local-first engineering service: API/browser/mobile testing, job "
            "execution, monitoring and log analysis."
        ),
        version=SERVICE_VERSION,
        lifespan=lifespan,
    )
    app.state.settings = resolved
    app.state.manager = manager
    app.state.started_perf = time.perf_counter()
    app.add_middleware(BodySizeLimitMiddleware, max_bytes=resolved.max_request_body)
    register_exception_handlers(app)

    # -- health ------------------------------------------------------------

    @app.get("/health", response_model=HealthResponse)
    async def health() -> HealthResponse:
        capabilities = await detect_capabilities(max_age=resolved.capability_cache_seconds)
        active_jobs, queued_jobs = manager.counts()
        return HealthResponse(
            time=iso_now(),
            uptime_seconds=manager.uptime_seconds(),
            capabilities={
                name: HealthCapability(
                    available=cap.available, version=cap.version, detail=cap.detail
                )
                for name, cap in capabilities.items()
            },
            active_jobs=active_jobs,
            queued_jobs=queued_jobs,
        )

    # -- workspaces --------------------------------------------------------

    @app.post("/workspaces/register", response_model=WorkspaceRegisterResponse)
    async def register_workspace(body: WorkspaceRegisterRequest) -> WorkspaceRegisterResponse:
        resolved_path = manager.register_workspace(body.path)
        return WorkspaceRegisterResponse(
            path=str(resolved_path),
            allowed_roots=[str(p) for p in manager.allowed_roots()],
        )

    @app.get("/workspaces", response_model=WorkspacesResponse)
    async def list_workspaces() -> WorkspacesResponse:
        return WorkspacesResponse(allowed_roots=[str(p) for p in manager.allowed_roots()])

    # -- jobs --------------------------------------------------------------

    @app.post("/jobs", status_code=202, response_model=EngineJob)
    async def create_job(body: JobCreateRequest) -> EngineJob:
        job = await manager.submit(body)
        return manager.get_job(job.id)

    @app.get("/jobs", response_model=JobsListResponse)
    async def list_jobs(
        status: str | None = Query(default=None),
        kind: str | None = Query(default=None),
        limit: int = Query(default=50, ge=1, le=500),
    ) -> JobsListResponse:
        jobs = manager.list_jobs(status=status, kind=kind, limit=limit)
        return JobsListResponse(jobs=jobs)

    @app.get("/jobs/{job_id}", response_model=EngineJob)
    async def get_job(job_id: str) -> EngineJob:
        return manager.get_job(job_id)

    @app.get("/jobs/{job_id}/logs", response_model=JobLogsResponse)
    async def get_job_logs(
        job_id: str,
        offset: int = Query(default=0, ge=0),
        limit: int = Query(default=65536, ge=1),
    ) -> JobLogsResponse:
        return manager.get_logs(job_id, offset=offset, limit=limit)

    @app.post("/jobs/{job_id}/cancel", response_model=CancelJobResponse)
    async def cancel_job(job_id: str) -> CancelJobResponse:
        job = await manager.cancel_job(job_id)
        return CancelJobResponse(ok=True, job=manager.get_job(job.id))

    @app.get("/jobs/{job_id}/artifacts", response_model=ArtifactsResponse)
    async def list_job_artifacts(job_id: str) -> ArtifactsResponse:
        return ArtifactsResponse(artifacts=manager.list_artifacts(job_id))

    @app.get("/jobs/{job_id}/artifacts/{name}")
    async def download_job_artifact(job_id: str, name: str) -> Any:
        path, content_type = manager.get_artifact(job_id, name)
        return FileResponse(path=str(path), media_type=content_type)

    # -- API testing (synchronous) ----------------------------------------

    @app.post("/api-testing/execute", response_model=ApiResponse)
    async def api_testing_execute(body: ApiExecuteRequest) -> ApiResponse:
        return await execute_api_request(
            body.request,
            body.variables,
            body.timeout_ms,
            response_body_cap=resolved.response_body_cap,
            timeout_cap_ms=resolved.sync_timeout_cap_ms,
        )

    # -- monitoring --------------------------------------------------------

    @app.post("/monitoring/check", response_model=MonitoringResponse)
    async def monitoring_check(body: MonitoringRequest) -> MonitoringResponse:
        return await check_monitoring(body)

    # -- log analysis ------------------------------------------------------

    @app.post("/logs/analyze", response_model=LogAnalysisResponse)
    async def logs_analyze(body: LogAnalyzeRequest) -> LogAnalysisResponse:
        return analyze_logs(body.content, body.filename, body.max_lines)

    return app


app = create_app()


def run() -> None:  # pragma: no cover - CLI entry helper
    import uvicorn

    settings = Settings.from_env()
    uvicorn.run(
        "osmium_engine.main:app",
        host=settings.host,
        port=settings.port,
        log_level=settings.log_level,
    )


if __name__ == "__main__":  # pragma: no cover
    run()


__all__ = ["app", "create_app", "SERVICE_NAME", "SERVICE_VERSION"]
