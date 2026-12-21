"""Runtime capability detection for the health endpoint and isolation logic."""

from __future__ import annotations

import asyncio
import importlib.metadata
import importlib.util
import os
import shutil
import sys
import time
from dataclasses import dataclass
from pathlib import Path

from .config import DEFAULT_CAPABILITY_CACHE_SECONDS
from .logging_config import get_logger

logger = get_logger("capabilities")


@dataclass(frozen=True)
class Capability:
    available: bool
    version: str | None = None
    detail: str | None = None


_package_cache: tuple[float, dict[str, Capability]] | None = None
_docker_cache: tuple[float, Capability] | None = None
_DOCKER_TIMEOUT_SECONDS = 2.5


def reset_capability_cache() -> None:
    """Clear cached detection results (mainly for tests)."""
    global _package_cache, _docker_cache
    _package_cache = None
    _docker_cache = None


def _version(distribution: str) -> str | None:
    try:
        return importlib.metadata.version(distribution)
    except importlib.metadata.PackageNotFoundError:
        return None
    except Exception:  # pragma: no cover - defensive
        return None


def playwright_browsers_dir() -> Path:
    env_dir = os.environ.get("PLAYWRIGHT_BROWSERS_PATH")
    if env_dir and env_dir != "0":
        return Path(env_dir)
    if sys.platform.startswith("win"):
        local = os.environ.get("LOCALAPPDATA")
        base = Path(local) if local else Path.home() / "AppData" / "Local"
        return base / "ms-playwright"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Caches" / "ms-playwright"
    xdg = os.environ.get("XDG_CACHE_HOME")
    base = Path(xdg) if xdg else Path.home() / ".cache"
    return base / "ms-playwright"


def detect_playwright_browsers() -> list[str]:
    """Return browser engines with an installed Playwright build directory."""
    base = playwright_browsers_dir()
    installed: list[str] = []
    for browser in ("chromium", "firefox", "webkit"):
        try:
            matches = [
                p
                for p in base.glob(f"{browser}-*")
                if p.is_dir() and not p.name.startswith(f"{browser}_")
            ]
        except OSError:
            matches = []
        if matches:
            installed.append(browser)
    return installed


async def _docker_capability() -> Capability:
    executable = shutil.which("docker")
    if not executable:
        return Capability(False, None, "docker CLI not found on PATH")
    process: asyncio.subprocess.Process | None = None
    try:
        process = await asyncio.create_subprocess_exec(
            executable,
            "version",
            "--format",
            "{{.Server.Version}}",
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await asyncio.wait_for(
            process.communicate(), timeout=_DOCKER_TIMEOUT_SECONDS
        )
    except asyncio.TimeoutError:
        if process is not None and process.returncode is None:
            try:
                process.kill()
                await asyncio.wait_for(process.wait(), timeout=2)
            except Exception:
                pass
        return Capability(
            False, None, f"docker daemon did not respond within {_DOCKER_TIMEOUT_SECONDS}s"
        )
    except OSError as exc:
        return Capability(False, None, f"docker CLI could not be executed: {exc}")
    version = stdout.decode("utf-8", errors="replace").strip()
    if process.returncode == 0 and version:
        return Capability(True, version, None)
    error_text = stderr.decode("utf-8", errors="replace").strip()
    detail = error_text.splitlines()[-1] if error_text else "docker daemon is unavailable"
    return Capability(False, None, detail[:300])


async def get_docker_capability(
    *, max_age: float = DEFAULT_CAPABILITY_CACHE_SECONDS, force: bool = False
) -> Capability:
    """Detect (and cache) the Docker daemon version."""
    global _docker_cache
    now = time.monotonic()
    if not force and _docker_cache is not None and now - _docker_cache[0] < max_age:
        return _docker_cache[1]
    try:
        capability = await _docker_capability()
    except Exception as exc:  # pragma: no cover - defensive, health must stay up
        capability = Capability(False, None, f"docker detection failed: {type(exc).__name__}")
    _docker_cache = (now, capability)
    return capability


async def _newman_capability() -> Capability | None:
    executable = shutil.which("newman")
    if not executable:
        return None
    version: str | None = None
    try:
        process = await asyncio.create_subprocess_exec(
            executable,
            "--version",
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        stdout, _ = await asyncio.wait_for(process.communicate(), timeout=1.5)
        text = stdout.decode("utf-8", errors="replace").strip()
        if text:
            version = text.splitlines()[0][:60]
    except Exception:
        version = None
    return Capability(True, version, "newman binary found on PATH")


def _static_capabilities() -> dict[str, Capability]:
    pytest_version = _version("pytest")
    playwright_version = _version("playwright")
    browsers = detect_playwright_browsers()
    if browsers:
        playwright_detail = "browsers installed: " + ", ".join(browsers)
    else:
        playwright_detail = (
            "no browsers installed — run: python -m playwright install chromium"
        )
    appium_installed = importlib.util.find_spec("appium") is not None
    appium_version = _version("Appium-Python-Client")
    return {
        "pytest": Capability(pytest_version is not None, pytest_version, None),
        "playwright": Capability(
            playwright_version is not None, playwright_version, playwright_detail
        ),
        "appium": Capability(
            appium_installed,
            appium_version,
            None if appium_installed else "Appium-Python-Client is not installed",
        ),
        "httpx": Capability(importlib.util.find_spec("httpx") is not None, _version("httpx"), None),
        "jsonschema": Capability(
            importlib.util.find_spec("jsonschema") is not None,
            _version("jsonschema"),
            None,
        ),
    }


async def detect_capabilities(
    *, max_age: float = DEFAULT_CAPABILITY_CACHE_SECONDS, force: bool = False
) -> dict[str, Capability]:
    """Return all capabilities, cached for ``max_age`` seconds."""
    global _package_cache
    now = time.monotonic()
    if not force and _package_cache is not None and now - _package_cache[0] < max_age:
        return dict(_package_cache[1])

    capabilities = _static_capabilities()
    docker_cap, newman_cap = await asyncio.gather(
        get_docker_capability(max_age=max_age, force=force), _newman_capability()
    )
    capabilities["docker"] = docker_cap
    if newman_cap is not None:
        capabilities["newman"] = newman_cap
    _package_cache = (now, capabilities)
    return dict(capabilities)
