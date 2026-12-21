"""Pydantic request/response models for the engine's public HTTP API."""

from __future__ import annotations

from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator


def to_camel(value: str) -> str:
    parts = value.split("_")
    return parts[0] + "".join(part[:1].upper() + part[1:] for part in parts[1:])


class EngineModel(BaseModel):
    """Base model: snake_case in Python, camelCase on the wire."""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="ignore")


def _empty_list(value: Any) -> Any:
    return [] if value is None else value


def _empty_dict(value: Any) -> Any:
    return {} if value is None else value


# ---------------------------------------------------------------------------
# Workspaces
# ---------------------------------------------------------------------------


class WorkspaceRegisterRequest(EngineModel):
    path: str


class WorkspacesResponse(EngineModel):
    allowed_roots: list[str]


class WorkspaceRegisterResponse(EngineModel):
    path: str
    allowed_roots: list[str]


# ---------------------------------------------------------------------------
# Jobs
# ---------------------------------------------------------------------------


class CheckResult(EngineModel):
    name: str
    ok: bool
    detail: str | None = None


class JobSummary(EngineModel):
    message: str | None = None
    total: int | None = None
    passed: int | None = None
    failed: int | None = None
    skipped: int | None = None
    errors: int | None = None
    duration_ms: int | None = None
    url: str | None = None
    status_code: int | None = None
    response_time_ms: int | None = None
    checks: list[CheckResult] = Field(default_factory=list)
    extra: dict[str, Any] = Field(default_factory=dict)


class ArtifactInfo(EngineModel):
    name: str
    kind: str
    size: int
    content_type: str


class EngineJob(EngineModel):
    id: str
    kind: str
    name: str
    status: Literal["queued", "running", "succeeded", "failed", "cancelled", "timed_out", "error"]
    isolation_requested: str
    isolation_used: str | None = None
    created_at: str
    started_at: str | None = None
    finished_at: str | None = None
    duration_ms: int | None = None
    exit_code: int | None = None
    error: str | None = None
    summary: JobSummary | None = None
    artifacts: list[ArtifactInfo] = Field(default_factory=list)
    log_bytes: int = 0
    stdout_truncated: bool = False
    timeout_seconds: int = 120
    queue_position: int | None = None


class JobsListResponse(EngineModel):
    jobs: list[EngineJob]


class JobLogsResponse(EngineModel):
    job_id: str
    offset: int
    total_bytes: int
    content: str
    truncated: bool


class CancelJobResponse(EngineModel):
    ok: bool
    job: EngineJob


class ArtifactsResponse(EngineModel):
    artifacts: list[ArtifactInfo]


class JobCreateRequest(EngineModel):
    kind: str
    name: str = Field(min_length=1, max_length=200)
    isolation: Literal["auto", "docker", "local"] = "auto"
    timeout_seconds: int = 120
    repository_path: str | None = None
    config: dict[str, Any] = Field(default_factory=dict)


# ---------------------------------------------------------------------------
# API testing
# ---------------------------------------------------------------------------


class HeaderItem(EngineModel):
    key: str
    value: str = ""
    enabled: bool = True


class AuthSpec(EngineModel):
    type: Literal["none", "bearer", "basic", "api_key"] = "none"
    token: str | None = None
    username: str | None = None
    password: str | None = None
    api_key_name: str | None = None
    api_key_in: Literal["header", "query"] = "header"
    api_key_value: str | None = None


class AssertionSpec(EngineModel):
    id: str = ""
    type: str
    target: str | None = None
    expected: Any = None
    enabled: bool = True

    @field_validator("id", mode="before")
    @classmethod
    def _coerce_id(cls, value: Any) -> str:
        return "" if value is None else str(value)


class ApiRequestSpec(EngineModel):
    name: str | None = None
    method: Literal["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] = "GET"
    url: str
    headers: list[HeaderItem] = Field(default_factory=list)
    query_params: list[HeaderItem] = Field(default_factory=list)
    body_type: Literal["none", "json", "raw", "form"] = "none"
    body: str | None = ""
    auth: AuthSpec = Field(default_factory=AuthSpec)
    assertions: list[AssertionSpec] = Field(default_factory=list)

    @field_validator("method", mode="before")
    @classmethod
    def _upper_method(cls, value: Any) -> Any:
        return value.strip().upper() if isinstance(value, str) else value

    @field_validator("headers", "query_params", "assertions", mode="before")
    @classmethod
    def _none_to_list(cls, value: Any) -> Any:
        return _empty_list(value)

    @field_validator("body", mode="before")
    @classmethod
    def _none_to_empty(cls, value: Any) -> Any:
        return "" if value is None else value

    @field_validator("auth", mode="before")
    @classmethod
    def _none_to_auth(cls, value: Any) -> Any:
        return {} if value is None else value


class ApiJobConfig(ApiRequestSpec):
    timeout_ms: int | None = None


class ApiExecuteRequest(EngineModel):
    request: ApiRequestSpec
    variables: dict[str, Any] = Field(default_factory=dict)
    timeout_ms: int = 30000

    @field_validator("variables", mode="before")
    @classmethod
    def _none_to_vars(cls, value: Any) -> Any:
        return _empty_dict(value)


class AssertionResult(EngineModel):
    assertion: dict[str, Any]
    passed: bool
    message: str
    actual: Any = None


class ApiResponse(EngineModel):
    ok: bool
    name: str | None = None
    method: str
    url: str
    status_code: int | None = None
    status_text: str = ""
    headers: dict[str, str] = Field(default_factory=dict)
    body_text: str = ""
    body_truncated: bool = False
    body_size_bytes: int = 0
    content_type: str | None = None
    response_time_ms: int | None = None
    assertions: list[AssertionResult] = Field(default_factory=list)
    error: str | None = None
    executed_at: str
    duration_ms: int = 0


class ApiCollectionConfig(EngineModel):
    requests: list[ApiRequestSpec]
    stop_on_failure: bool = False

    @field_validator("requests", mode="before")
    @classmethod
    def _none_to_list(cls, value: Any) -> Any:
        return _empty_list(value)


# ---------------------------------------------------------------------------
# Job configs: pytest / custom / browser / mobile
# ---------------------------------------------------------------------------


class PytestJobConfig(EngineModel):
    working_dir: str | None = None
    args: list[str] = Field(default_factory=list)
    env: dict[str, str] = Field(default_factory=dict)

    @field_validator("args", mode="before")
    @classmethod
    def _none_to_args(cls, value: Any) -> Any:
        return _empty_list(value)

    @field_validator("env", mode="before")
    @classmethod
    def _none_to_env(cls, value: Any) -> Any:
        return _empty_dict(value)


class CustomJobConfig(EngineModel):
    command: Literal["pytest", "python", "node", "pnpm", "npm", "npx"]
    args: list[str] = Field(default_factory=list)
    env: dict[str, str] = Field(default_factory=dict)
    authorized: Any = False

    @field_validator("args", mode="before")
    @classmethod
    def _none_to_args(cls, value: Any) -> Any:
        return _empty_list(value)

    @field_validator("env", mode="before")
    @classmethod
    def _none_to_env(cls, value: Any) -> Any:
        return _empty_dict(value)


class ViewportConfig(EngineModel):
    width: int = Field(default=1280, ge=1, le=10000)
    height: int = Field(default=720, ge=1, le=10000)


class BrowserCheckConfig(EngineModel):
    type: Literal["status", "text_visible", "selector_visible", "title_contains"]
    expected: str

    @field_validator("expected", mode="before")
    @classmethod
    def _expected_to_str(cls, value: Any) -> Any:
        return str(value)


class BrowserJobConfig(EngineModel):
    url: str
    browser: Literal["chromium", "firefox", "webkit"] = "chromium"
    viewport: ViewportConfig = Field(default_factory=ViewportConfig)
    wait_until: Literal["load", "domcontentloaded", "networkidle", "commit"] = "load"
    timeout_ms: int = Field(default=30000, ge=500, le=120000)
    screenshot: bool = True
    full_page_screenshot: bool = False
    video: bool = False
    capture_console_errors: bool = True
    capture_failed_requests: bool = True
    checks: list[BrowserCheckConfig] = Field(default_factory=list)
    headers: list[HeaderItem] = Field(default_factory=list)

    @field_validator("checks", "headers", mode="before")
    @classmethod
    def _none_to_list(cls, value: Any) -> Any:
        return _empty_list(value)


MobileUsing = Literal[
    "accessibility id", "id", "xpath", "class name", "name", "uiautomator"
]


class FindAndClickAction(EngineModel):
    type: Literal["findAndClick"]
    using: MobileUsing
    value: str
    timeout_ms: int | None = Field(default=None, ge=1, le=120000)


class SendKeysAction(EngineModel):
    type: Literal["sendKeys"]
    using: MobileUsing
    value: str
    text: str
    clear_first: bool = False
    timeout_ms: int | None = Field(default=None, ge=1, le=120000)


class AssertTextAction(EngineModel):
    type: Literal["assertText"]
    using: MobileUsing
    value: str
    expected: str
    timeout_ms: int | None = Field(default=None, ge=1, le=120000)


class IsDisplayedAction(EngineModel):
    type: Literal["isDisplayed"]
    using: MobileUsing
    value: str
    expect: bool = True
    timeout_ms: int | None = Field(default=None, ge=1, le=120000)


class ScreenshotAction(EngineModel):
    type: Literal["screenshot"]
    name: str | None = None


class WaitAction(EngineModel):
    type: Literal["wait"]
    ms: int = Field(ge=0, le=120000)


MobileAction = Annotated[
    FindAndClickAction
    | SendKeysAction
    | AssertTextAction
    | IsDisplayedAction
    | ScreenshotAction
    | WaitAction,
    Field(discriminator="type"),
]


class MobileJobConfig(EngineModel):
    server_url: str
    capabilities: dict[str, Any] = Field(default_factory=dict)
    actions: list[MobileAction] = Field(default_factory=list)
    screenshot_on_failure: bool = True

    @field_validator("actions", "capabilities", mode="before")
    @classmethod
    def _none_to_empty(cls, value: Any) -> Any:
        if value is None:
            return [] if isinstance(value, list) else {}
        return value


# ---------------------------------------------------------------------------
# Monitoring
# ---------------------------------------------------------------------------


class MonitoringRequest(EngineModel):
    url: str
    method: Literal["GET", "HEAD"] = "GET"
    headers: dict[str, str] = Field(default_factory=dict)
    timeout_ms: int = 10000
    expected_status: int = 200
    body_contains: str | None = None
    ssl_check: bool = True
    authorized: Any = False

    @field_validator("method", mode="before")
    @classmethod
    def _upper_method(cls, value: Any) -> Any:
        return value.strip().upper() if isinstance(value, str) else value

    @field_validator("headers", mode="before")
    @classmethod
    def _none_to_headers(cls, value: Any) -> Any:
        return _empty_dict(value)


class SslInfo(EngineModel):
    valid: bool
    expires_at: str | None = None
    days_remaining: int | None = None
    issuer: str | None = None
    subject: str | None = None
    error: str | None = None


class MonitoringResponse(EngineModel):
    checked_at: str
    ok: bool
    status: Literal["up", "down", "degraded"]
    status_code: int | None = None
    response_time_ms: int | None = None
    error: str | None = None
    ssl: SslInfo | None = None
    body_check: Literal["passed", "failed", "skipped"] = "skipped"
    source: Literal["engine"] = "engine"
    duration_ms: int = 0


# ---------------------------------------------------------------------------
# Log analysis
# ---------------------------------------------------------------------------


class LogAnalyzeRequest(EngineModel):
    content: str
    filename: str | None = Field(default=None, max_length=255)
    max_lines: int = Field(default=200000, ge=1, le=200000)

    @field_validator("content")
    @classmethod
    def _limit_content_bytes(cls, value: str) -> str:
        size = len(value.encode("utf-8"))
        if size > 1024 * 1024:
            raise ValueError(f"content exceeds the 1 MB limit ({size} bytes)")
        return value


class LogSummaryCounts(EngineModel):
    total_lines: int
    non_empty_lines: int
    error_count: int
    warning_count: int
    info_count: int
    debug_count: int
    other_count: int
    bytes: int


class LogLevels(EngineModel):
    error: int
    warn: int
    info: int
    debug: int
    other: int


class TopMessage(EngineModel):
    message: str
    count: int
    level: Literal["error", "warn", "info", "debug", "other"]
    first_line: int
    sample: str


class ErrorLine(EngineModel):
    line: int
    text: str


class LogAnalysisResponse(EngineModel):
    summary: LogSummaryCounts
    levels: LogLevels
    top_messages: list[TopMessage]
    errors: list[ErrorLine]
    anomalies: list[str]


# ---------------------------------------------------------------------------
# Health
# ---------------------------------------------------------------------------


class HealthCapability(EngineModel):
    available: bool
    version: str | None = None
    detail: str | None = None


class HealthResponse(EngineModel):
    status: Literal["ok"] = "ok"
    service: str = "osmium-python-engine"
    version: str = "0.1.0"
    time: str
    uptime_seconds: float
    capabilities: dict[str, HealthCapability]
    active_jobs: int
    queued_jobs: int
