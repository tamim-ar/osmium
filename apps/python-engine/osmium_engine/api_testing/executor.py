"""HTTPX-based API request executor shared by the sync endpoint and api jobs."""

from __future__ import annotations

import json
import re
import time
from collections.abc import Mapping
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import httpx

from ..config import DEFAULT_RESPONSE_BODY_CAP, DEFAULT_SYNC_TIMEOUT_CAP_MS
from ..errors import EngineError
from ..models import (
    ApiRequestSpec,
    ApiResponse,
    AssertionResult,
    HeaderItem,
)
from ..security import redact_url, validate_http_url
from ..util import elapsed_ms, iso_now
from .assertions import HttpObservation, evaluate_assertions

_VARIABLE_RE = re.compile(r"\{\{\s*([^{}]+?)\s*\}\}")


def substitute_variables(template: str, variables: Mapping[str, Any]) -> str:
    """Replace ``{{name}}`` placeholders (whitespace trimmed)."""
    if not template:
        return template

    def replace(match: re.Match[str]) -> str:
        name = match.group(1).strip()
        if name not in variables:
            raise EngineError(
                "VALIDATION_FAILED",
                f"Unresolved variable: {{{{{name}}}}}",
                status=400,
                details={"variable": name},
            )
        value = variables[name]
        return "" if value is None else str(value)

    return _VARIABLE_RE.sub(replace, template)


def _substitute_optional(value: str | None, variables: Mapping[str, Any]) -> str | None:
    if value is None:
        return None
    return substitute_variables(value, variables)


def _enabled_headers(items: list[HeaderItem], variables: Mapping[str, Any]) -> list[tuple[str, str]]:
    result: list[tuple[str, str]] = []
    for item in items:
        if not item.enabled:
            continue
        key = substitute_variables(item.key, variables).strip()
        if not key:
            raise EngineError("VALIDATION_FAILED", "Header names must not be empty", status=400)
        value = substitute_variables(item.value, variables)
        result.append((key, value))
    return result


def _merge_headers(pairs: list[tuple[str, str]]) -> dict[str, str]:
    merged: dict[str, str] = {}
    for key, value in pairs:
        for existing in list(merged):
            if existing.lower() == key.lower():
                del merged[existing]
        merged[key] = value
    return merged


def _remove_header(headers: dict[str, str], name: str) -> None:
    for existing in list(headers):
        if existing.lower() == name.lower():
            del headers[existing]


def _has_header(headers: Mapping[str, str], name: str) -> bool:
    return any(key.lower() == name.lower() for key in headers)


def _clamp_timeout(timeout_ms: int | None, cap_ms: int) -> int:
    value = 30000 if timeout_ms is None else int(timeout_ms)
    return max(500, min(value, cap_ms))


def _parse_form_body(body: str) -> list[tuple[str, str]]:
    stripped = body.strip()
    if not stripped:
        return []
    if stripped.startswith("{"):
        try:
            parsed = json.loads(stripped)
        except ValueError as exc:
            raise EngineError(
                "VALIDATION_FAILED", f"Invalid form body JSON: {exc}", status=400
            ) from exc
        if not isinstance(parsed, dict):
            raise EngineError(
                "VALIDATION_FAILED", "Form body JSON must be an object", status=400
            )
        return [(str(k), "" if v is None else str(v)) for k, v in parsed.items()]
    if stripped.startswith("["):
        raise EngineError("VALIDATION_FAILED", "Form body JSON must be an object", status=400)
    try:
        pairs = parse_qsl(body, keep_blank_values=True, strict_parsing=True)
    except ValueError as exc:
        raise EngineError(
            "VALIDATION_FAILED",
            "Form body must be a JSON object or an urlencoded 'a=1&b=2' string",
            status=400,
        ) from exc
    if not pairs and stripped:
        raise EngineError(
            "VALIDATION_FAILED",
            "Form body must be a JSON object or an urlencoded 'a=1&b=2' string",
            status=400,
        )
    return pairs


def _content_length(headers: Mapping[str, str]) -> int | None:
    raw = headers.get("content-length")
    if raw is None:
        return None
    try:
        value = int(raw.strip())
    except (TypeError, ValueError):
        return None
    return value if value >= 0 else None


def _sanitize_error(exc: Exception, raw_url: str) -> str:
    message = f"{type(exc).__name__}: {exc}"
    if raw_url:
        message = message.replace(raw_url, redact_url(raw_url))
    if len(message) > 1000:
        message = message[:997] + "..."
    return message


async def execute_api_request(
    spec: ApiRequestSpec,
    variables: Mapping[str, Any] | None = None,
    timeout_ms: int | None = 30000,
    *,
    response_body_cap: int = DEFAULT_RESPONSE_BODY_CAP,
    timeout_cap_ms: int = DEFAULT_SYNC_TIMEOUT_CAP_MS,
) -> ApiResponse:
    """Execute a single API request and evaluate its assertions.

    Network failures are reported via ``ok=False``/``error`` rather than raised.
    Configuration errors (bad URL, unresolved variables, invalid form body) raise
    :class:`EngineError` with ``VALIDATION_FAILED``.
    """
    started = time.perf_counter()
    executed_at = iso_now()
    vars_map: dict[str, Any] = {
        str(key): ("" if value is None else value) for key, value in (variables or {}).items()
    }
    effective_timeout = _clamp_timeout(timeout_ms, timeout_cap_ms)

    # Substitute variables everywhere user content is accepted.
    raw_url = substitute_variables(spec.url, vars_map)
    url = validate_http_url(raw_url)
    header_pairs = _enabled_headers(spec.headers, vars_map)
    headers = _merge_headers(header_pairs)
    query_pairs: list[tuple[str, str]] = []
    for item in spec.query_params:
        if not item.enabled:
            continue
        key = substitute_variables(item.key, vars_map)
        query_pairs.append((key, substitute_variables(item.value, vars_map)))
    body_text = substitute_variables(spec.body or "", vars_map)

    auth = spec.auth
    auth_type = auth.type
    bearer_token = _substitute_optional(auth.token, vars_map)
    basic_username = _substitute_optional(auth.username, vars_map)
    basic_password = _substitute_optional(auth.password, vars_map)
    api_key_name = _substitute_optional(auth.api_key_name, vars_map)
    api_key_value = _substitute_optional(auth.api_key_value, vars_map)

    if auth_type == "bearer":
        _remove_header(headers, "authorization")
        headers["Authorization"] = f"Bearer {bearer_token or ''}"
    elif auth_type == "api_key":
        name = (api_key_name or "X-API-Key").strip() or "X-API-Key"
        value = api_key_value or ""
        if auth.api_key_in == "query":
            query_pairs.append((name, value))
        else:
            _remove_header(headers, name)
            headers[name] = value

    # Build the request body.
    content: bytes | None = None
    if spec.body_type == "json":
        if body_text:
            try:
                json.loads(body_text)
            except ValueError as exc:
                raise EngineError(
                    "VALIDATION_FAILED", f"Body is not valid JSON: {exc}", status=400
                ) from exc
            content = body_text.encode("utf-8")
            if not _has_header(headers, "content-type"):
                headers["Content-Type"] = "application/json"
    elif spec.body_type == "raw":
        content = body_text.encode("utf-8")
    elif spec.body_type == "form":
        form_pairs = _parse_form_body(body_text)
        # Encode form bodies ourselves: passing ``data=list[tuple]`` to
        # httpx.AsyncClient yields a sync stream and raises at send time.
        content = urlencode(form_pairs).encode("utf-8")
        if not _has_header(headers, "content-type"):
            headers["Content-Type"] = "application/x-www-form-urlencoded"

    parts = urlsplit(url)
    request_url = urlunsplit((parts.scheme, parts.netloc, parts.path, "", ""))
    request_params: list[tuple[str, str]] | None = None
    if query_pairs:
        # Preserve any query string already present in the URL and append ours.
        existing_pairs = parse_qsl(parts.query, keep_blank_values=True)
        request_params = existing_pairs + query_pairs
        effective_url = urlunsplit(
            (parts.scheme, parts.netloc, parts.path, urlencode(request_params), parts.fragment)
        )
    else:
        effective_url = url
        request_url = url

    request_kwargs: dict[str, Any] = {
        "headers": headers or None,
        "params": request_params,
    }
    if content is not None:
        request_kwargs["content"] = content
    if auth_type == "basic":
        _remove_header(headers, "authorization")
        request_kwargs["headers"] = headers or None
        request_kwargs["auth"] = (basic_username or "", basic_password or "")

    status_code: int | None = None
    status_text = ""
    response_headers: dict[str, str] = {}
    body_bytes = b""
    body_truncated = False
    body_size_bytes = 0
    content_type: str | None = None
    response_time_ms: int | None = None
    error: str | None = None

    client = httpx.AsyncClient(
        follow_redirects=False,
        verify=True,
        timeout=httpx.Timeout(effective_timeout / 1000.0),
    )
    try:
        request_started = time.perf_counter()
        async with client.stream(spec.method, request_url, **request_kwargs) as response:
            status_code = response.status_code
            status_text = response.reason_phrase or ""
            response_headers = {
                key.lower(): value for key, value in response.headers.items()
            }
            content_type = response_headers.get("content-type")
            buffer = bytearray()
            truncated = False
            async for chunk in response.aiter_bytes():
                if len(buffer) >= response_body_cap:
                    truncated = True
                    break
                take = chunk[: response_body_cap - len(buffer)]
                buffer.extend(take)
                if len(take) < len(chunk):
                    truncated = True
                    break
            body_bytes = bytes(buffer)
            body_truncated = truncated
            declared = _content_length(response_headers)
            if declared is not None:
                body_size_bytes = declared
            else:
                body_size_bytes = len(body_bytes) + (1 if truncated else 0)
        response_time_ms = elapsed_ms(request_started)
    except httpx.TimeoutException as exc:
        error = f"Request timed out after {effective_timeout}ms"
        if "ConnectTimeout" in type(exc).__name__:
            error = f"Connection timed out after {effective_timeout}ms"
    except (httpx.HTTPError, OSError, ValueError) as exc:
        error = _sanitize_error(exc, effective_url)
    except Exception as exc:  # pragma: no cover - defensive
        error = _sanitize_error(exc, effective_url)
    finally:
        await client.aclose()

    body_text_response = body_bytes.decode("utf-8", errors="replace")
    observation = HttpObservation(
        status_code=status_code,
        headers=response_headers,
        body_text=body_text_response,
        response_time_ms=response_time_ms,
        body_truncated=body_truncated,
    )
    assertion_results: list[AssertionResult] = evaluate_assertions(spec.assertions, observation)
    enabled_assertions = [item for item in spec.assertions if item.enabled]
    if error is not None:
        ok = False
    elif enabled_assertions:
        ok = all(result.passed for result in assertion_results)
    else:
        ok = status_code is not None and status_code < 400

    return ApiResponse(
        ok=ok,
        name=spec.name,
        method=spec.method,
        url=redact_url(effective_url),
        status_code=status_code,
        status_text=status_text,
        headers=response_headers,
        body_text=body_text_response,
        body_truncated=body_truncated,
        body_size_bytes=body_size_bytes,
        content_type=content_type,
        response_time_ms=response_time_ms,
        assertions=assertion_results,
        error=error,
        executed_at=executed_at,
        duration_ms=elapsed_ms(started),
    )
