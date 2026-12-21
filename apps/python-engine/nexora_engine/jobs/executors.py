"""Dispatch and in-process job executors (API, API collection, browser, mobile)."""

from __future__ import annotations

import asyncio
import json
import time
from typing import Any

from ..api_testing.executor import execute_api_request
from ..automation.custom_runner import run_custom_job
from ..automation.pytest_runner import run_pytest_job
from ..browser_testing.runner import run_browser_test
from ..config import Settings
from ..errors import EngineError
from ..mobile_testing.runner import AppiumConnectionError, run_mobile_test
from ..models import (
    ApiCollectionConfig,
    ApiJobConfig,
    ApiResponse,
    CheckResult,
    JobSummary,
)
from ..security import redact_url
from ..util import elapsed_ms
from .errors import JobExecutionError
from .outcome import ExecutionOutcome

COLLECTION_REQUEST_TIMEOUT_MS = 30000


async def run_job(job: Any, settings: Settings) -> ExecutionOutcome:
    """Run one job and return its outcome (raises only for fatal job errors)."""
    kind = job.kind
    if kind == "pytest":
        return await run_pytest_job(job, job.config, settings)
    if kind == "custom":
        return await run_custom_job(job, job.config, settings)
    if kind == "api":
        return await _run_api_job(job, settings)
    if kind == "api_collection":
        return await _run_api_collection_job(job, settings)
    if kind == "browser":
        return await run_browser_test(job, job.config, settings)
    if kind == "mobile":
        try:
            return await run_mobile_test(job, job.config, settings)
        except AppiumConnectionError as exc:
            return ExecutionOutcome(status="failed", error=str(exc))
    raise JobExecutionError(f"Unknown job kind: {kind}", status="error")


async def _run_api_job(job: Any, settings: Settings) -> ExecutionOutcome:
    config: ApiJobConfig = job.config
    job.log.write_line(f"API {config.method} {redact_url(config.url)}")
    try:
        response = await execute_api_request(
            config,
            {},
            config.timeout_ms,
            response_body_cap=settings.response_body_cap,
            timeout_cap_ms=settings.sync_timeout_cap_ms,
        )
    except EngineError as exc:
        raise JobExecutionError(exc.message, status="error") from exc

    job.add_artifact_bytes(
        "result.json",
        response.model_dump_json(by_alias=True, indent=2).encode("utf-8"),
        "json",
        "application/json",
    )
    checks: list[CheckResult] = []
    for result in response.assertions:
        assertion_type = str(result.assertion.get("type", "assertion"))
        target = result.assertion.get("target")
        name = f"{assertion_type} {target}".strip() if target else assertion_type
        checks.append(CheckResult(name=name, ok=result.passed, detail=result.message))
    passed_assertions = sum(1 for r in response.assertions if r.passed)
    failed_assertions = len(response.assertions) - passed_assertions
    assertion_summary = f"{passed_assertions}/{len(response.assertions)} assertions passed"
    message = response.error or assertion_summary
    summary = JobSummary(
        message=message,
        total=1,
        passed=1 if response.ok else 0,
        failed=0 if response.ok else 1,
        duration_ms=response.duration_ms,
        url=response.url,
        status_code=response.status_code,
        response_time_ms=response.response_time_ms,
        checks=checks,
        extra={
            "assertionsPassed": passed_assertions,
            "assertionsFailed": failed_assertions,
            "method": response.method,
        },
    )
    job.log.write_line(
        f"API result ok={response.ok} status={response.status_code} "
        f"responseTimeMs={response.response_time_ms}"
        + (f" error={response.error}" if response.error else "")
    )
    if response.ok:
        return ExecutionOutcome(status="succeeded", summary=summary)
    if response.error:
        error = response.error
    elif not response.assertions:
        error = f"HTTP {response.status_code} was not successful"
    else:
        error = f"{failed_assertions} of {len(response.assertions)} assertions failed"
    return ExecutionOutcome(status="failed", error=error, summary=summary)


def _collection_artifact(responses: list[ApiResponse]) -> bytes:
    payload = [response.model_dump(by_alias=True, mode="json") for response in responses]
    return json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8")


async def _run_api_collection_job(job: Any, settings: Settings) -> ExecutionOutcome:
    config: ApiCollectionConfig = job.config
    started = time.perf_counter()
    total = len(config.requests)
    checks: list[CheckResult] = []
    request_entries: list[dict[str, Any]] = []
    responses: list[ApiResponse] = []
    passed = 0
    stopped = False
    cancelled = False

    for index, request in enumerate(config.requests):
        name = request.name or f"{request.method} {redact_url(request.url)}"
        if not stopped and job.cancel_event.is_set():
            cancelled = True
            stopped = True
        if stopped:
            checks.append(
                CheckResult(
                    name=name,
                    ok=False,
                    detail=(
                        "Cancelled before execution"
                        if cancelled
                        else "Not executed (stopOnFailure)"
                    ),
                )
            )
            request_entries.append(
                {
                    "name": name,
                    "ok": False,
                    "statusCode": None,
                    "responseTimeMs": None,
                    "assertionsPassed": 0,
                    "assertionsFailed": 0,
                    "error": "cancelled" if cancelled else "not_executed",
                }
            )
            continue
        job.log.write_line(
            f"[{index + 1}/{total}] {request.method} {redact_url(request.url)}"
        )
        try:
            response = await execute_api_request(
                request,
                {},
                COLLECTION_REQUEST_TIMEOUT_MS,
                response_body_cap=settings.response_body_cap,
                timeout_cap_ms=settings.sync_timeout_cap_ms,
            )
        except asyncio.CancelledError:
            # The job was cancelled while this request was in flight: keep a
            # partial report instead of losing everything gathered so far.
            cancelled = True
            stopped = True
            checks.append(
                CheckResult(name=name, ok=False, detail="Cancelled during request execution")
            )
            request_entries.append(
                {
                    "name": name,
                    "ok": False,
                    "statusCode": None,
                    "responseTimeMs": None,
                    "assertionsPassed": 0,
                    "assertionsFailed": 0,
                    "error": "cancelled",
                }
            )
            continue
        except EngineError as exc:
            checks.append(CheckResult(name=name, ok=False, detail=exc.message))
            request_entries.append(
                {
                    "name": name,
                    "ok": False,
                    "statusCode": None,
                    "responseTimeMs": None,
                    "assertionsPassed": 0,
                    "assertionsFailed": 0,
                    "error": exc.message,
                }
            )
            if config.stop_on_failure:
                stopped = True
            continue

        responses.append(response)
        assertions_total = len(response.assertions)
        assertions_passed = sum(1 for r in response.assertions if r.passed)
        assertions_failed = assertions_total - assertions_passed
        if response.error:
            detail = response.error
        else:
            time_text = (
                f"{response.response_time_ms}ms"
                if response.response_time_ms is not None
                else "n/a"
            )
            detail = (
                f"HTTP {response.status_code} · {time_text} · "
                f"assertions {assertions_passed}/{assertions_total}"
            )
        checks.append(CheckResult(name=name, ok=response.ok, detail=detail))
        request_entries.append(
            {
                "name": name,
                "ok": response.ok,
                "statusCode": response.status_code,
                "responseTimeMs": response.response_time_ms,
                "assertionsPassed": assertions_passed,
                "assertionsFailed": assertions_failed,
                "error": response.error,
            }
        )
        if response.ok:
            passed += 1
        elif config.stop_on_failure:
            stopped = True

    failed = total - passed
    duration_ms = elapsed_ms(started)
    job.add_artifact_bytes(
        "collection-report.json",
        _collection_artifact(responses),
        "json",
        "application/json",
    )
    message = f"{passed}/{total} requests passed"
    summary = JobSummary(
        message=message,
        total=total,
        passed=passed,
        failed=failed,
        duration_ms=duration_ms,
        checks=checks,
        extra={
            "requests": request_entries,
            "stopOnFailure": config.stop_on_failure,
            "executed": len(responses),
        },
    )
    # Record the partial summary on the job so a cancellation delivered while
    # this coroutine is finishing still exposes what was gathered.
    job.summary = summary
    if cancelled:
        return ExecutionOutcome(status="cancelled", error="Job cancelled", summary=summary)
    if failed == 0:
        return ExecutionOutcome(status="succeeded", summary=summary)
    return ExecutionOutcome(
        status="failed",
        error=f"{failed} of {total} requests failed",
        summary=summary,
    )
