"""Security helpers: path guards, redaction, artifact names, request size limits."""

from __future__ import annotations

import json
import os
import re
from collections.abc import Iterable, Mapping
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from .errors import EngineError

ARTIFACT_NAME_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_ENV_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_DRIVE_RE = re.compile(r"^[A-Za-z]:")

SENSITIVE_QUERY_KEYS = frozenset(
    {
        "token",
        "access_token",
        "api_key",
        "apikey",
        "key",
        "secret",
        "password",
        "auth",
        "sig",
        "signature",
        "authorization",
        "refresh_token",
        "client_secret",
    }
)

SENSITIVE_HEADER_KEYS = frozenset(
    {
        "authorization",
        "proxy-authorization",
        "cookie",
        "set-cookie",
        "api-key",
        "x-api-key",
        "x-auth-token",
    }
)


# ---------------------------------------------------------------------------
# Path guards
# ---------------------------------------------------------------------------


def _is_absolute_any_platform(value: str) -> bool:
    if _DRIVE_RE.match(value):
        return True
    if value.startswith(("/", "\\")):
        return True
    return Path(value).is_absolute()


def resolve_within(base: Path, untrusted_relative: str) -> Path:
    """Resolve ``untrusted_relative`` inside ``base`` or raise ``PATH_NOT_ALLOWED``.

    Rejects absolute paths, drive letters, ``..`` segments and symlink escapes.
    """
    base_resolved = Path(base).resolve()
    raw = untrusted_relative or ""
    if "\x00" in raw:
        raise EngineError("PATH_NOT_ALLOWED", "Path contains a null byte", status=400)
    stripped = raw.strip()
    if stripped in ("", "."):
        return base_resolved
    if _is_absolute_any_platform(stripped):
        raise EngineError(
            "PATH_NOT_ALLOWED",
            f"Absolute paths are not allowed: {raw!r}",
            status=400,
        )
    parts = re.split(r"[\\/]+", stripped)
    if any(part == ".." for part in parts):
        raise EngineError(
            "PATH_NOT_ALLOWED",
            f"Path traversal is not allowed: {raw!r}",
            status=400,
        )
    candidate = (base_resolved / Path(*[p for p in parts if p and p != "."])).resolve()
    if candidate != base_resolved and not candidate.is_relative_to(base_resolved):
        raise EngineError(
            "PATH_NOT_ALLOWED",
            f"Path escapes the allowed base directory: {raw!r}",
            status=400,
        )
    return candidate


def is_within(candidate: Path, base: Path) -> bool:
    try:
        resolved = Path(candidate).resolve()
        root = Path(base).resolve()
    except OSError:
        return False
    return resolved == root or resolved.is_relative_to(root)


def find_allowed_root(path: Path, allowed_roots: Iterable[Path]) -> Path | None:
    for root in allowed_roots:
        try:
            resolved_root = Path(root).resolve()
        except OSError:
            continue
        if path == resolved_root or path.is_relative_to(resolved_root):
            return resolved_root
    return None


def assert_allowed_repo_path(
    path: str | Path,
    allowed_roots: Iterable[Path],
    *,
    must_exist: bool = True,
    require_dir: bool = True,
    label: str = "repositoryPath",
) -> Path:
    """Verify ``path`` resolves inside one of ``allowed_roots`` (and exists)."""
    raw = str(path)
    if not raw.strip():
        raise EngineError("VALIDATION_FAILED", f"{label} must not be empty", status=422)
    if "\x00" in raw:
        raise EngineError("VALIDATION_FAILED", f"{label} contains a null byte", status=422)
    candidate_path = Path(os.path.expandvars(raw)).expanduser()
    if not candidate_path.is_absolute():
        # Relative paths are never accepted here; callers must supply host paths.
        raise EngineError(
            "VALIDATION_FAILED",
            f"{label} must be an absolute path",
            status=422,
            details={"path": raw},
        )
    try:
        resolved = candidate_path.resolve()
    except OSError as exc:
        raise EngineError(
            "PATH_NOT_ALLOWED", f"Unable to resolve {label}: {exc}", status=400
        ) from exc
    roots = [Path(root).resolve() for root in allowed_roots]
    if find_allowed_root(resolved, roots) is None:
        raise EngineError(
            "PATH_NOT_ALLOWED",
            f"{label} is not inside an allowed workspace root",
            status=403,
            details={"path": str(resolved), "allowedRoots": [str(r) for r in roots]},
        )
    if must_exist and not resolved.exists():
        raise EngineError(
            "VALIDATION_FAILED",
            f"{label} does not exist",
            status=422,
            details={"path": str(resolved)},
        )
    if require_dir and resolved.exists() and not resolved.is_dir():
        raise EngineError(
            "VALIDATION_FAILED",
            f"{label} is not a directory",
            status=422,
            details={"path": str(resolved)},
        )
    return resolved


# ---------------------------------------------------------------------------
# URLs
# ---------------------------------------------------------------------------


def validate_http_url(url: str, *, label: str = "url") -> str:
    """Allow only absolute http/https URLs."""
    if not isinstance(url, str) or not url.strip():
        raise EngineError("VALIDATION_FAILED", f"{label} must not be empty", status=400)
    candidate = url.strip()
    if any(ch in candidate for ch in ("\r", "\n", "\x00")):
        raise EngineError("VALIDATION_FAILED", f"{label} contains control characters", status=400)
    if any(ch.isspace() for ch in candidate):
        raise EngineError("VALIDATION_FAILED", f"{label} must not contain whitespace", status=400)
    try:
        parts = urlsplit(candidate)
        _ = parts.port  # raises ValueError for invalid ports
    except ValueError as exc:
        raise EngineError("VALIDATION_FAILED", f"{label} is not a valid URL: {exc}", status=400) from exc
    scheme = parts.scheme.lower()
    if scheme not in ("http", "https"):
        raise EngineError(
            "VALIDATION_FAILED",
            f"{label} must use http or https (got {parts.scheme or 'no scheme'!r})",
            status=400,
        )
    if not parts.hostname:
        raise EngineError("VALIDATION_FAILED", f"{label} is missing a host", status=400)
    return candidate


def redact_url(url: str) -> str:
    """Strip userinfo and redact well-known secret query parameters."""
    try:
        parts = urlsplit(url)
    except ValueError:
        return "<invalid-url>"
    netloc = parts.netloc.rsplit("@", 1)[-1]
    try:
        pairs = parse_qsl(parts.query, keep_blank_values=True)
        redacted = [
            (key, "REDACTED" if key.lower() in SENSITIVE_QUERY_KEYS else value)
            for key, value in pairs
        ]
        query = urlencode(redacted, doseq=True)
    except ValueError:
        query = "REDACTED"
    return urlunsplit((parts.scheme, netloc, parts.path, query, parts.fragment))


def redact_headers(headers: Mapping[str, str]) -> dict[str, str]:
    """Return a copy of headers safe for logging."""
    result: dict[str, str] = {}
    for key, value in headers.items():
        if key.lower() in SENSITIVE_HEADER_KEYS:
            result[key] = "REDACTED"
        else:
            result[key] = value
    return result


# ---------------------------------------------------------------------------
# Artifact names
# ---------------------------------------------------------------------------


def validate_artifact_name(name: str) -> str:
    if (
        not isinstance(name, str)
        or not name
        or len(name) > 255
        or name in (".", "..")
        or not ARTIFACT_NAME_RE.fullmatch(name)
    ):
        raise EngineError(
            "VALIDATION_FAILED",
            "Invalid artifact name",
            status=400,
            details={"name": name},
        )
    return name


def resolve_artifact_path(artifacts_dir: Path, name: str) -> Path:
    """Validate ``name`` and return the contained artifact path."""
    validate_artifact_name(name)
    base = Path(artifacts_dir).resolve()
    candidate = (base / name).resolve()
    if candidate.parent != base or not candidate.is_relative_to(base):
        raise EngineError("PATH_NOT_ALLOWED", "Artifact path escapes the artifact directory", status=400)
    return candidate


# ---------------------------------------------------------------------------
# Environment overrides
# ---------------------------------------------------------------------------


def validate_env_overrides(env: Mapping[str, Any] | None) -> dict[str, str]:
    """Validate user-supplied subprocess env overrides."""
    if env is None:
        return {}
    if not isinstance(env, Mapping):
        raise EngineError("VALIDATION_FAILED", "env must be an object of string values", status=422)
    result: dict[str, str] = {}
    for raw_key, raw_value in env.items():
        key = str(raw_key)
        if key.upper().startswith("OSMIUM_ENGINE_"):
            raise EngineError(
                "VALIDATION_FAILED",
                f"Environment variable {key!r} is reserved by the engine",
                status=422,
                details={"key": key},
            )
        if not _ENV_KEY_RE.match(key):
            raise EngineError(
                "VALIDATION_FAILED",
                f"Invalid environment variable name: {key!r}",
                status=422,
                details={"key": key},
            )
        if not isinstance(raw_value, str):
            if isinstance(raw_value, (int, float, bool)):
                raw_value = str(raw_value)
            else:
                raise EngineError(
                    "VALIDATION_FAILED",
                    f"Environment variable {key!r} must be a string",
                    status=422,
                    details={"key": key},
                )
        result[key] = raw_value
    return result


# ---------------------------------------------------------------------------
# Misc helpers
# ---------------------------------------------------------------------------


def truncate_text(text: str, max_chars: int = 300) -> str:
    if len(text) <= max_chars:
        return text
    return text[: max(0, max_chars - 1)] + "…"


def safe_json_dumps(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, default=str)


def json_depth_size(value: Any) -> int:
    return len(safe_json_dumps(value).encode("utf-8"))


# ---------------------------------------------------------------------------
# Request body limit (pure ASGI middleware so streaming bodies are covered)
# ---------------------------------------------------------------------------


class _BodyTooLargeError(Exception):
    pass


def content_length_exceeds(headers: Mapping[str, str], max_bytes: int) -> bool:
    """Return True when a valid Content-Length header exceeds ``max_bytes``."""
    raw = None
    for key, value in headers.items():
        if key.lower() == "content-length":
            raw = value
            break
    if raw is None:
        return False
    try:
        length = int(raw.strip())
    except (TypeError, ValueError):
        return False
    return length > max_bytes


def _make_replay_receive(
    disconnect_message: dict[str, Any] | None,
    full_body: bytes | None,
    original_receive: Any,
) -> Any:
    """Return a receive callable replaying an already-consumed request body."""
    body_sent = False

    async def replay() -> dict[str, Any]:
        nonlocal body_sent
        if disconnect_message is not None:
            return disconnect_message
        if not body_sent:
            body_sent = True
            return {"type": "http.request", "body": full_body or b"", "more_body": False}
        return await original_receive()

    return replay


class BodySizeLimitMiddleware:
    """Reject HTTP request bodies larger than ``max_bytes`` with 413."""

    def __init__(self, app: Any, max_bytes: int) -> None:
        self.app = app
        self.max_bytes = max_bytes

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return
        headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope.get("headers", [])}
        if content_length_exceeds(headers, self.max_bytes):
            await self._reject(send)
            return

        async def send_rejection() -> None:
            await self._reject(send)

        # Buffer the request body (bounded by max_bytes) so we can enforce the
        # limit for both Content-Length and chunked/streaming requests without
        # disturbing FastAPI's body parsing.
        chunks: list[bytes] = []
        total = 0
        while True:
            message = await receive()
            message_type = message.get("type")
            if message_type == "http.disconnect":
                replay = _make_replay_receive(message, None, receive)
                await self.app(scope, replay, send)
                return
            if message_type != "http.request":
                continue
            body = message.get("body", b"") or b""
            total += len(body)
            if total > self.max_bytes:
                await send_rejection()
                return
            if body:
                chunks.append(body)
            if not message.get("more_body", False):
                break
        full_body = b"".join(chunks)
        replay = _make_replay_receive(None, full_body, receive)
        await self.app(scope, replay, send)

    async def _reject(self, send: Any) -> None:
        payload = json.dumps(
            {
                "code": "PAYLOAD_TOO_LARGE",
                "message": f"Request body exceeds the maximum allowed size of {self.max_bytes} bytes",
                "details": {"maxBytes": self.max_bytes},
            }
        ).encode("utf-8")
        await send(
            {
                "type": "http.response.start",
                "status": 413,
                "headers": [
                    (b"content-type", b"application/json"),
                    (b"content-length", str(len(payload)).encode("ascii")),
                ],
            }
        )
        await send({"type": "http.response.body", "body": payload, "more_body": False})
