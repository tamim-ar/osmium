"""Playwright (async) browser job runner."""

from __future__ import annotations

import contextlib
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from ..config import Settings
from ..jobs.errors import CapabilityUnavailableError, JobExecutionError
from ..jobs.outcome import ExecutionOutcome
from ..logging_config import get_logger
from ..models import BrowserCheckConfig, BrowserJobConfig, CheckResult, JobSummary
from ..security import redact_url
from ..util import elapsed_ms

logger = get_logger("browser_testing")

MAX_EVENTS = 50


@dataclass
class BrowserObservation:
    """What a browser run collected (useful for unit tests and summaries)."""

    checks: list[CheckResult] = field(default_factory=list)
    status_code: int | None = None
    page_load_ms: int | None = None
    title: str = ""
    final_url: str | None = None
    console_errors: list[str] = field(default_factory=list)
    failed_requests: list[dict[str, Any]] = field(default_factory=list)


async def evaluate_checks(
    page: Any,
    checks: list[BrowserCheckConfig],
    response: Any,
) -> list[CheckResult]:
    """Run configured checks against a Playwright-like page object.

    Any exception raised by a check (including timeouts) becomes a failed check
    rather than a job error.
    """
    results: list[CheckResult] = []
    for check in checks:
        kind = check.type
        expected = check.expected
        name = "status" if kind == "status" else f"{kind}: {expected}"
        try:
            if kind == "status":
                actual = getattr(response, "status", None) if response is not None else None
                try:
                    expected_code = int(str(expected).strip())
                except ValueError:
                    results.append(
                        CheckResult(
                            name=name,
                            ok=False,
                            detail=f"Invalid expected status: {expected!r}",
                        )
                    )
                    continue
                ok = actual == expected_code
                detail = (
                    f"HTTP {actual}"
                    if ok
                    else f"Expected HTTP {expected_code} but received {actual}"
                )
            elif kind == "text_visible":
                locator = page.get_by_text(expected).first
                visible = bool(await locator.is_visible())
                ok = visible
                detail = "Text is visible" if visible else "Text is not visible"
            elif kind == "selector_visible":
                locator = page.locator(expected).first
                visible = bool(await locator.is_visible())
                ok = visible
                detail = "Selector is visible" if visible else "Selector is not visible"
            elif kind == "title_contains":
                title = await page.title()
                ok = expected.lower() in (title or "").lower()
                detail = f"Page title is {title!r}"
            else:  # pragma: no cover - config validation prevents this
                ok = False
                detail = f"Unknown check type: {kind}"
        except Exception as exc:
            ok = False
            detail = f"Check error: {type(exc).__name__}: {exc}"[:300]
        results.append(CheckResult(name=name, ok=ok, detail=detail))
    return results


def _is_missing_browser_error(message: str) -> bool:
    lowered = message.lower()
    return (
        "executable doesn't exist" in lowered
        or "please run the following command" in lowered
        or ("browser" in lowered and "is not installed" in lowered)
    )


async def run_browser_test(
    job: Any, config: BrowserJobConfig, settings: Settings
) -> ExecutionOutcome:
    """Launch a browser, load ``config.url``, evaluate checks and capture artifacts."""
    del settings
    started = time.perf_counter()
    try:
        from playwright.async_api import async_playwright
    except ImportError as exc:  # pragma: no cover - dependency is declared
        raise CapabilityUnavailableError("playwright is not installed") from exc

    job.log.write_line(
        f"browser={config.browser} url={redact_url(config.url)} waitUntil={config.wait_until}"
    )
    artifact_dir: Path = job.artifact_dir
    video_dir: Path = job.tmp_dir / "video"
    video_dir.mkdir(parents=True, exist_ok=True)

    console_errors: list[str] = []
    failed_requests: list[dict[str, Any]] = []
    headers = {item.key: item.value for item in config.headers if item.enabled}

    def _add_console(text: str) -> None:
        if config.capture_console_errors and len(console_errors) < MAX_EVENTS:
            console_errors.append(text[:500])

    def _on_console(message: Any) -> None:
        try:
            if getattr(message, "type", None) == "error":
                _add_console(str(message.text))
        except Exception:  # pragma: no cover - defensive
            pass

    def _on_page_error(error: Any) -> None:
        _add_console(f"pageerror: {error}")

    def _on_request_failed(request: Any) -> None:
        if not config.capture_failed_requests or len(failed_requests) >= MAX_EVENTS:
            return
        failure: Any = None
        try:
            failure = request.failure
        except Exception:  # pragma: no cover - defensive
            failure = None
        if isinstance(failure, dict):
            failure = failure.get("errorText") or str(failure)
        try:
            url = redact_url(str(request.url))
        except Exception:  # pragma: no cover - defensive
            url = "<unknown>"
        failed_requests.append(
            {
                "url": url,
                "method": getattr(request, "method", None),
                "failure": None if failure is None else str(failure)[:300],
            }
        )

    async with async_playwright() as pw:
        browser_type = getattr(pw, config.browser)
        try:
            browser = await browser_type.launch()
        except Exception as exc:
            message = str(exc)
            if _is_missing_browser_error(message):
                raise CapabilityUnavailableError(
                    f"Playwright browser '{config.browser}' is not installed. "
                    f"Run: python -m playwright install {config.browser}"
                ) from exc
            raise JobExecutionError(
                f"Failed to launch {config.browser}: {message[:400]}", status="error"
            ) from exc

        context_kwargs: dict[str, Any] = {
            "viewport": {"width": config.viewport.width, "height": config.viewport.height},
        }
        if headers:
            context_kwargs["extra_http_headers"] = headers
        if config.video:
            context_kwargs["record_video_dir"] = str(video_dir)

        context = None
        page = None
        try:
            context = await browser.new_context(**context_kwargs)
            page = await context.new_page()
            page.on("console", _on_console)
            page.on("pageerror", _on_page_error)
            if config.capture_failed_requests:
                page.on("requestfailed", _on_request_failed)

            load_started = time.perf_counter()
            try:
                response = await page.goto(
                    config.url,
                    wait_until=config.wait_until,
                    timeout=config.timeout_ms,
                )
            except Exception as exc:
                if config.screenshot:
                    with contextlib.suppress(BaseException):
                        await page.screenshot(
                            path=str(artifact_dir / "screenshot-failure.png"),
                            timeout=min(config.timeout_ms, 5000),
                        )
                        job.add_existing_artifact(
                            "screenshot-failure.png", "screenshot", "image/png"
                        )
                raise JobExecutionError(
                    f"Page load failed: {type(exc).__name__}: {str(exc)[:400]}",
                    status="failed",
                ) from exc
            page_load_ms = elapsed_ms(load_started)
            status_code = getattr(response, "status", None) if response is not None else None

            observed_checks = config.checks or []
            checks = await evaluate_checks(page, observed_checks, response)
            if not observed_checks:
                checks = [CheckResult(name="page_load", ok=True, detail=f"Page loaded with HTTP {status_code}")]

            title = ""
            with contextlib.suppress(Exception):
                title = await page.title()
            try:
                final_url = redact_url(str(page.url))
            except Exception:
                final_url = redact_url(config.url)

            if config.screenshot:
                try:
                    screenshot_path = artifact_dir / "screenshot.png"
                    await page.screenshot(
                        path=str(screenshot_path),
                        full_page=config.full_page_screenshot,
                        timeout=min(config.timeout_ms, 30000),
                    )
                    job.add_existing_artifact("screenshot.png", "screenshot", "image/png")
                except Exception as exc:
                    job.log.write_line(f"WARNING: screenshot failed: {exc}")

            # Close the context so the video is flushed, then copy it.
            with contextlib.suppress(BaseException):
                await context.close()
            context = None
            if config.video:
                try:
                    video = page.video if page is not None else None
                    video_path = await video.path() if video is not None else None
                    if video_path and Path(video_path).is_file():
                        job.add_artifact_file(
                            Path(video_path), "video.webm", "video", "video/webm"
                        )
                except Exception as exc:
                    job.log.write_line(f"WARNING: video capture failed: {exc}")
        finally:
            if context is not None:
                with contextlib.suppress(BaseException):
                    await context.close()
            with contextlib.suppress(BaseException):
                await browser.close()

        passed = sum(1 for c in checks if c.ok)
        failed = len(checks) - passed
        total = len(checks)
        ok = failed == 0
        duration_ms = elapsed_ms(started)
        summary = JobSummary(
            message=f"{passed}/{total} checks passed",
            total=total,
            passed=passed,
            failed=failed,
            duration_ms=duration_ms,
            url=redact_url(config.url),
            status_code=status_code,
            response_time_ms=page_load_ms,
            checks=checks,
            extra={
                "title": title,
                "finalUrl": final_url,
                "pageLoadMs": page_load_ms,
                "consoleErrors": console_errors,
                "failedRequests": failed_requests,
                "browser": config.browser,
            },
        )
        if ok:
            return ExecutionOutcome(status="succeeded", summary=summary)
        return ExecutionOutcome(
            status="failed",
            error=f"{failed} of {total} browser checks failed",
            summary=summary,
        )
