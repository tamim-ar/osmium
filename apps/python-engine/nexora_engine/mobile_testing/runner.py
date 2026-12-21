"""Appium mobile runner (Appium client is imported lazily)."""

from __future__ import annotations

import asyncio
import contextlib
import re
import time
from typing import Any

from ..config import Settings
from ..jobs.errors import CapabilityUnavailableError, JobExecutionError
from ..jobs.outcome import ExecutionOutcome
from ..logging_config import get_logger
from ..models import (
    AssertTextAction,
    CheckResult,
    FindAndClickAction,
    IsDisplayedAction,
    JobSummary,
    MobileJobConfig,
    ScreenshotAction,
    SendKeysAction,
    WaitAction,
)
from ..util import elapsed_ms

logger = get_logger("mobile_testing")

DEFAULT_ACTION_TIMEOUT_MS = 10_000
POLL_INTERVAL_SECONDS = 0.05
MAX_DETAIL_CHARS = 300


class AppiumConnectionError(Exception):
    """Raised when the Appium session could not be created."""


class _ActionFailed(Exception):
    def __init__(self, detail: str) -> None:
        super().__init__(detail)
        self.detail = detail


def create_driver(config: MobileJobConfig) -> Any:
    """Create an Appium WebDriver session (lazy imports; blocking)."""
    try:
        from appium.options.common.base import AppiumOptions
        from appium.webdriver.webdriver import WebDriver
    except ImportError as exc:  # pragma: no cover - dependency is declared
        raise CapabilityUnavailableError(
            "Appium-Python-Client is not installed"
        ) from exc
    options = AppiumOptions()
    options.load_capabilities(config.capabilities)
    return WebDriver(command_executor=config.server_url, options=options)


def _safe_artifact_name(name: str | None, fallback: str) -> str:
    if not name:
        return fallback
    cleaned = re.sub(r"[^A-Za-z0-9._-]", "_", name).strip("._-")
    if not cleaned:
        return fallback
    if "." not in cleaned:
        cleaned += ".png"
    return cleaned


async def _find(driver: Any, using: str, value: str, timeout_ms: int) -> Any:
    deadline = time.monotonic() + max(0.0, timeout_ms / 1000.0)
    last_error: Exception | None = None
    while True:
        try:
            return await asyncio.to_thread(driver.find_element, using, value)
        except Exception as exc:  # noqa: BLE001 - Appium raises several types
            last_error = exc
        if time.monotonic() >= deadline:
            raise _ActionFailed(
                f"Element not found within {timeout_ms}ms ({using}={value}): "
                f"{type(last_error).__name__}: {last_error}"[:MAX_DETAIL_CHARS]
            )
        await asyncio.sleep(POLL_INTERVAL_SECONDS)


async def _capture_screenshot(driver: Any, name: str, job: Any) -> str:
    data = await asyncio.to_thread(driver.get_screenshot_as_png)
    if not data:
        raise RuntimeError("Appium returned an empty screenshot")
    artifact = job.add_artifact_bytes(name, bytes(data), "screenshot", "image/png")
    if artifact is None:
        raise RuntimeError(f"Screenshot artifact '{name}' was rejected by artifact limits")
    return artifact.name


async def run_mobile_actions(
    driver: Any,
    config: MobileJobConfig,
    job: Any,
) -> tuple[list[CheckResult], int]:
    """Execute configured mobile actions in order.

    Returns ``(checks, explicit_screenshot_count)``. Stops at the first failed
    action; a failure screenshot is captured when ``screenshot_on_failure``.
    """
    checks: list[CheckResult] = []
    screenshot_index = 0
    failure_screenshot_taken = False
    failed = False

    async def take_failure_screenshot() -> None:
        nonlocal failure_screenshot_taken
        if not config.screenshot_on_failure or failure_screenshot_taken:
            return
        failure_screenshot_taken = True
        try:
            await _capture_screenshot(driver, "screenshot-failure.png", job)
        except Exception as exc:  # noqa: BLE001
            job.log.write_line(f"WARNING: failure screenshot failed: {exc}")

    for action in config.actions:
        if failed:
            break
        timeout_ms = getattr(action, "timeout_ms", None) or DEFAULT_ACTION_TIMEOUT_MS
        try:
            if isinstance(action, FindAndClickAction):
                name = f"findAndClick {action.value}"
                element = await _find(driver, action.using, action.value, timeout_ms)
                await asyncio.to_thread(element.click)
                checks.append(CheckResult(name=name, ok=True, detail="Element clicked"))
            elif isinstance(action, SendKeysAction):
                name = f"sendKeys {action.value}"
                element = await _find(driver, action.using, action.value, timeout_ms)
                if action.clear_first:
                    await asyncio.to_thread(element.clear)
                await asyncio.to_thread(element.send_keys, action.text)
                checks.append(
                    CheckResult(
                        name=name,
                        ok=True,
                        detail="Text entered"
                        + (" (cleared first)" if action.clear_first else ""),
                    )
                )
            elif isinstance(action, AssertTextAction):
                name = f"assertText {action.value}"
                element = await _find(driver, action.using, action.value, timeout_ms)
                actual = await asyncio.to_thread(lambda: element.text)
                if actual != action.expected:
                    raise _ActionFailed(
                        f"Expected text {action.expected!r} but got {actual!r}"[
                            :MAX_DETAIL_CHARS
                        ]
                    )
                checks.append(
                    CheckResult(name=name, ok=True, detail=f"Text matched: {actual!r}")
                )
            elif isinstance(action, IsDisplayedAction):
                name = f"isDisplayed {action.value}"
                element = await _find(driver, action.using, action.value, timeout_ms)
                actual_displayed = bool(await asyncio.to_thread(element.is_displayed))
                if actual_displayed != action.expect:
                    raise _ActionFailed(
                        f"Expected isDisplayed={action.expect} but got {actual_displayed}"
                    )
                checks.append(
                    CheckResult(
                        name=name,
                        ok=True,
                        detail=f"isDisplayed={actual_displayed}",
                    )
                )
            elif isinstance(action, ScreenshotAction):
                screenshot_index += 1
                fallback = f"screenshot-{screenshot_index}.png"
                artifact_name = _safe_artifact_name(action.name, fallback)
                name = f"screenshot {action.name or artifact_name}"
                saved = await _capture_screenshot(driver, artifact_name, job)
                checks.append(
                    CheckResult(name=name, ok=True, detail=f"Saved artifact {saved}")
                )
            elif isinstance(action, WaitAction):
                name = f"wait {action.ms}ms"
                await asyncio.sleep(action.ms / 1000.0)
                checks.append(CheckResult(name=name, ok=True, detail=f"Waited {action.ms}ms"))
            else:  # pragma: no cover - discriminated union validated by pydantic
                raise _ActionFailed(f"Unsupported action: {type(action).__name__}")
        except Exception as exc:  # noqa: BLE001 - failure recorded as a check
            detail = (
                exc.detail
                if isinstance(exc, _ActionFailed)
                else f"{type(exc).__name__}: {exc}"
            )[:MAX_DETAIL_CHARS]
            action_name = _action_check_name(action, screenshot_index)
            checks.append(CheckResult(name=action_name, ok=False, detail=detail))
            failed = True
            await take_failure_screenshot()
            break
    return checks, screenshot_index


def _action_check_name(action: Any, screenshot_index: int) -> str:
    if isinstance(action, FindAndClickAction):
        return f"findAndClick {action.value}"
    if isinstance(action, SendKeysAction):
        return f"sendKeys {action.value}"
    if isinstance(action, AssertTextAction):
        return f"assertText {action.value}"
    if isinstance(action, IsDisplayedAction):
        return f"isDisplayed {action.value}"
    if isinstance(action, ScreenshotAction):
        fallback = f"screenshot-{screenshot_index}.png"
        return f"screenshot {action.name or fallback}"
    if isinstance(action, WaitAction):
        return f"wait {action.ms}ms"
    return type(action).__name__


async def run_mobile_test(
    job: Any, config: MobileJobConfig, settings: Settings
) -> ExecutionOutcome:
    """Connect to Appium, execute actions and always quit the driver."""
    del settings
    started = time.perf_counter()
    job.log.write_line(
        f"Connecting to Appium at {config.server_url} (actions={len(config.actions)})"
    )
    try:
        driver = await asyncio.to_thread(create_driver, config)
    except CapabilityUnavailableError:
        raise
    except JobExecutionError:
        raise
    except Exception as exc:  # noqa: BLE001
        raise AppiumConnectionError(
            f"APPIUM_CONNECTION_FAILED: {type(exc).__name__}: {str(exc)[:300]}"
        ) from exc

    session_id = getattr(driver, "session_id", None)
    checks: list[CheckResult] = []
    try:
        with contextlib.suppress(Exception):
            await asyncio.to_thread(driver.implicitly_wait, 0)
        checks, _ = await run_mobile_actions(driver, config, job)
    finally:
        try:
            await asyncio.to_thread(driver.quit)
        except BaseException as exc:  # noqa: BLE001 - never fail cleanup
            with contextlib.suppress(Exception):
                job.log.write_line(f"WARNING: driver.quit() failed: {type(exc).__name__}")

    total = len(checks)
    failed = sum(1 for check in checks if not check.ok)
    passed = total - failed
    ok = failed == 0
    duration_ms = elapsed_ms(started)
    summary = JobSummary(
        message=(
            f"{passed}/{total} mobile actions passed"
            if total
            else "No mobile actions were configured"
        ),
        total=total,
        passed=passed,
        failed=failed,
        duration_ms=duration_ms,
        checks=checks,
        extra={
            "sessionId": session_id,
            "capabilityKeys": sorted(config.capabilities.keys()),
        },
    )
    if ok:
        return ExecutionOutcome(status="succeeded", summary=summary)
    failure_detail = next((c.detail for c in checks if not c.ok), None)
    return ExecutionOutcome(
        status="failed",
        error=failure_detail or f"{failed} mobile action(s) failed",
        summary=summary,
    )
