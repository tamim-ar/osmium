"""Engine error type and FastAPI exception handlers.

Every error response uses the shape ``{"code", "message", "details"}``.
"""

from __future__ import annotations

from typing import Any

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from .logging_config import get_logger

logger = get_logger("errors")

_HTTP_CODES = {
    400: "VALIDATION_FAILED",
    401: "AUTHORIZATION_REQUIRED",
    403: "AUTHORIZATION_REQUIRED",
    404: "NOT_FOUND",
    405: "METHOD_NOT_ALLOWED",
    409: "CONFLICT",
    413: "PAYLOAD_TOO_LARGE",
    415: "UNSUPPORTED_MEDIA_TYPE",
    422: "VALIDATION_FAILED",
    429: "RATE_LIMITED",
    500: "ENGINE_ERROR",
    502: "ENGINE_ERROR",
    503: "ENGINE_ERROR",
    504: "REQUEST_TIMEOUT",
}


class EngineError(Exception):
    """Domain error carrying the public error shape."""

    def __init__(
        self,
        code: str,
        message: str,
        status: int = 400,
        details: Any = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status
        self.details = details

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"code": self.code, "message": self.message}
        if self.details is not None:
            payload["details"] = self.details
        return payload


def error_payload(code: str, message: str, details: Any = None) -> dict[str, Any]:
    payload: dict[str, Any] = {"code": code, "message": message}
    if details is not None:
        payload["details"] = details
    return payload


def validation_error(message: str, details: Any = None, *, status: int = 422) -> EngineError:
    return EngineError("VALIDATION_FAILED", message, status=status, details=details)


def _safe_details(value: Any) -> Any:
    """Make arbitrary validation details JSON-serializable."""
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if isinstance(value, dict):
        return {str(k): _safe_details(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_safe_details(v) for v in value]
    return str(value)


def _sanitize_validation_errors(errors: list[dict[str, Any]]) -> list[dict[str, Any]]:
    sanitized: list[dict[str, Any]] = []
    for err in errors:
        item: dict[str, Any] = {
            "loc": [str(part) for part in err.get("loc", [])],
            "msg": str(err.get("msg", "Invalid value")),
            "type": str(err.get("type", "value_error")),
        }
        if "ctx" in err:
            item["ctx"] = _safe_details(err["ctx"])
        sanitized.append(item)
    return sanitized


def register_exception_handlers(app: FastAPI) -> None:
    """Attach all exception handlers to ``app``."""

    @app.exception_handler(EngineError)
    async def _engine_error_handler(_request: Request, exc: EngineError) -> JSONResponse:
        return JSONResponse(status_code=exc.status, content=exc.to_dict())

    @app.exception_handler(RequestValidationError)
    async def _validation_handler(
        _request: Request, exc: RequestValidationError
    ) -> JSONResponse:
        errors = _sanitize_validation_errors(list(exc.errors()))
        first = errors[0] if errors else None
        message = "Request validation failed"
        if first:
            loc = ".".join(p for p in first["loc"] if p not in ("body", "query", "path"))
            message = f"Request validation failed: {loc}: {first['msg']}" if loc else (
                f"Request validation failed: {first['msg']}"
            )
        return JSONResponse(
            status_code=422,
            content=error_payload("VALIDATION_FAILED", message, errors),
        )

    @app.exception_handler(StarletteHTTPException)
    async def _http_exception_handler(
        _request: Request, exc: StarletteHTTPException
    ) -> JSONResponse:
        code = _HTTP_CODES.get(exc.status_code, "ENGINE_ERROR")
        detail = exc.detail
        message = detail if isinstance(detail, str) else "Request failed"
        details = None if isinstance(detail, str) else detail
        return JSONResponse(
            status_code=exc.status_code,
            content=error_payload(code, message, details),
            headers=getattr(exc, "headers", None),
        )

    @app.exception_handler(Exception)
    async def _unhandled_handler(_request: Request, exc: Exception) -> JSONResponse:
        logger.exception("Unhandled engine error", extra={"event": "unhandled_error"})
        return JSONResponse(
            status_code=500,
            content=error_payload("ENGINE_ERROR", f"Internal engine error: {type(exc).__name__}"),
        )
