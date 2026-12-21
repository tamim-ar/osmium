"""Engine configuration, environment loading and platform defaults.

All configuration is read from environment variables (with an optional tiny
``.env`` parser that loads ``<repo root>/.env`` without overriding variables
that are already set in the environment).
"""

from __future__ import annotations

import os
import re
import sys
from collections.abc import Mapping, MutableMapping
from dataclasses import dataclass, field
from pathlib import Path

SERVICE_NAME = "osmium-python-engine"
SERVICE_VERSION = "0.1.0"

KiB = 1024
MiB = 1024 * 1024

# Hard limits (overridable on Settings for tests only).
DEFAULT_MAX_REQUEST_BODY = 3 * MiB
DEFAULT_JOB_LOG_CAP = 512 * KiB
DEFAULT_ARTIFACT_MAX_BYTES = 20 * MiB
DEFAULT_JOB_ARTIFACT_TOTAL_BYTES = 100 * MiB
DEFAULT_MAX_ARTIFACTS = 50
DEFAULT_JOB_TIMEOUT = 120
MIN_JOB_TIMEOUT = 5
MAX_JOB_TIMEOUT = 1800
DEFAULT_SYNC_TIMEOUT_CAP_MS = 60_000
DEFAULT_RESPONSE_BODY_CAP = 256 * KiB
LOG_ANALYSIS_CAP = 1 * MiB
DEFAULT_MAX_TERMINAL_JOBS = 500
DEFAULT_CAPABILITY_CACHE_SECONDS = 30.0

_DOTENV_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_ENV_REF_RE = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}")


def find_repo_root(start: Path | None = None) -> Path:
    """Locate the monorepo root (falls back to parents[3] of this file)."""
    here = (start or Path(__file__).resolve()).resolve()
    if here.is_file():
        here = here.parent
    for candidate in (here, *here.parents):
        if (candidate / "pnpm-workspace.yaml").is_file():
            return candidate
    for candidate in (here, *here.parents):
        if (candidate / "package.json").is_file() and (candidate / "apps").is_dir():
            return candidate
    # osmium_engine/config.py -> apps/python-engine/osmium_engine -> repo root
    try:
        return Path(__file__).resolve().parents[3]
    except IndexError:  # pragma: no cover - defensive
        return here


def parse_dotenv(text: str) -> dict[str, str]:
    """Parse a minimal ``KEY=VALUE`` dotenv file.

    Supports comments, blank lines, an optional ``export`` prefix and single or
    double quoted values. Malformed lines are ignored.
    """
    values: dict[str, str] = {}
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[len("export ") :].strip()
        if "=" not in line:
            continue
        key, raw_value = line.split("=", 1)
        key = key.strip()
        if not _DOTENV_KEY_RE.match(key):
            continue
        value = raw_value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            quote = value[0]
            value = value[1:-1]
            if quote == '"':
                value = (
                    value.replace("\\n", "\n")
                    .replace("\\r", "\r")
                    .replace("\\t", "\t")
                    .replace('\\"', '"')
                    .replace("\\\\", "\\")
                )
        else:
            # Strip unquoted inline comments (only when preceded by whitespace).
            hash_idx = value.find(" #")
            if hash_idx != -1:
                value = value[:hash_idx].rstrip()
        values[key] = value
    return values


def load_dotenv_file(path: Path, environ: MutableMapping[str, str]) -> dict[str, str]:
    """Load ``path`` into ``environ`` without overriding existing variables."""
    loaded: dict[str, str] = {}
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return loaded
    for key, value in parse_dotenv(text).items():
        if key not in environ:
            environ[key] = value
            loaded[key] = value
    return loaded


def default_data_dir(
    *,
    platform: str | None = None,
    environ: Mapping[str, str] | None = None,
    home: Path | None = None,
) -> Path:
    """OS-appropriate user data directory for OSMIUM."""
    env = os.environ if environ is None else environ
    plat = sys.platform if platform is None else platform
    home_dir = Path.home() if home is None else home
    if plat.startswith("win"):
        local = env.get("LOCALAPPDATA")
        base = Path(local) if local else home_dir / "AppData" / "Local"
        return base / "Osmium" / "data"
    if plat == "darwin":
        return home_dir / "Library" / "Application Support" / "Osmium" / "data"
    xdg = env.get("XDG_DATA_HOME")
    base = Path(xdg) if xdg else home_dir / ".local" / "share"
    return base / "osmium" / "data"


def _parse_bool(value: str | None, default: bool) -> bool:
    if value is None:
        return default
    normalized = value.strip().lower()
    if normalized in ("1", "true", "yes", "on"):
        return True
    if normalized in ("0", "false", "no", "off"):
        return False
    return default


def _parse_int(value: str | None, default: int) -> int:
    if value is None or not value.strip():
        return default
    try:
        return int(value.strip())
    except ValueError:
        return default


def _absolutize(value: str, base: Path) -> Path:
    expanded = os.path.expandvars(value.strip())
    path = Path(expanded).expanduser()
    if not path.is_absolute():
        path = base / path
    return path.resolve()


@dataclass(frozen=True)
class Settings:
    """Resolved engine settings."""

    host: str = "127.0.0.1"
    port: int = 8000
    data_dir: Path = field(default_factory=lambda: default_data_dir())
    work_dir: Path = field(default_factory=lambda: default_data_dir() / "test-results" / "engine")
    allowed_roots: tuple[Path, ...] = ()
    max_workers: int = 2
    allow_local_fallback: bool = True
    docker_image: str | None = None
    log_level: str = "info"
    repo_root: Path | None = None

    # Limits (test-overridable).
    max_request_body: int = DEFAULT_MAX_REQUEST_BODY
    job_log_cap: int = DEFAULT_JOB_LOG_CAP
    artifact_max_bytes: int = DEFAULT_ARTIFACT_MAX_BYTES
    job_artifact_total_bytes: int = DEFAULT_JOB_ARTIFACT_TOTAL_BYTES
    max_artifacts: int = DEFAULT_MAX_ARTIFACTS
    default_job_timeout: int = DEFAULT_JOB_TIMEOUT
    min_job_timeout: int = MIN_JOB_TIMEOUT
    max_job_timeout: int = MAX_JOB_TIMEOUT
    sync_timeout_cap_ms: int = DEFAULT_SYNC_TIMEOUT_CAP_MS
    response_body_cap: int = DEFAULT_RESPONSE_BODY_CAP
    log_analysis_cap: int = LOG_ANALYSIS_CAP
    max_terminal_jobs: int = DEFAULT_MAX_TERMINAL_JOBS
    capability_cache_seconds: float = DEFAULT_CAPABILITY_CACHE_SECONDS

    @property
    def jobs_dir(self) -> Path:
        return self.work_dir / "jobs"

    @classmethod
    def from_env(
        cls,
        environ: Mapping[str, str] | None = None,
        *,
        repo_root: Path | None = None,
        load_dotenv: bool = True,
    ) -> Settings:
        """Build settings from environment variables (and repo ``.env``)."""
        env: dict[str, str] = dict(os.environ if environ is None else environ)
        root = (repo_root or find_repo_root()).resolve()
        if load_dotenv:
            load_dotenv_file(root / ".env", env)
            # Allow the .env file itself to point at a different repo root.
            if "OSMIUM_REPO_ROOT" in env and "OSMIUM_REPO_ROOT" not in (environ or {}):
                root = _absolutize(env["OSMIUM_REPO_ROOT"], root)

        data_value = env.get("OSMIUM_DATA_DIR")
        if data_value:
            data_dir = _absolutize(data_value, root)
        else:
            data_dir = default_data_dir(environ=env).resolve()

        work_value = env.get("OSMIUM_ENGINE_WORK_DIR")
        work_dir = _absolutize(work_value, root) if work_value else (data_dir / "test-results" / "engine")

        roots: list[Path] = []
        raw_roots = env.get("OSMIUM_ENGINE_ALLOWED_ROOTS", "")
        for raw in raw_roots.split(os.pathsep):
            raw = raw.strip()
            if not raw:
                continue
            resolved = _absolutize(raw, root)
            if resolved not in roots:
                roots.append(resolved)

        docker_image = (env.get("OSMIUM_ENGINE_DOCKER_IMAGE") or "").strip() or None
        max_workers = max(1, _parse_int(env.get("OSMIUM_ENGINE_MAX_WORKERS"), 2))
        log_level = (env.get("OSMIUM_ENGINE_LOG_LEVEL") or "info").strip().lower() or "info"
        port = _parse_int(env.get("OSMIUM_ENGINE_PORT"), 8000)
        host = (env.get("OSMIUM_ENGINE_HOST") or "127.0.0.1").strip() or "127.0.0.1"

        return cls(
            host=host,
            port=port,
            data_dir=data_dir,
            work_dir=work_dir,
            allowed_roots=tuple(roots),
            max_workers=max_workers,
            allow_local_fallback=_parse_bool(env.get("OSMIUM_ENGINE_ALLOW_LOCAL_FALLBACK"), True),
            docker_image=docker_image,
            log_level=log_level,
            repo_root=root,
        )


def env_reference(value: str, environ: Mapping[str, str]) -> str:
    """Expand ``${VAR}`` references using ``environ`` (used by dotenv tests)."""
    return _ENV_REF_RE.sub(lambda m: environ.get(m.group(1), m.group(0)), value)
