"""HTTP + SSL health checks for monitored endpoints."""

from __future__ import annotations

import asyncio
import socket
import ssl
import time
from datetime import datetime, timezone
from urllib.parse import urlsplit

import httpx

from ..errors import EngineError, validation_error
from ..models import MonitoringRequest, MonitoringResponse, SslInfo
from ..security import redact_url, validate_http_url
from ..util import elapsed_ms, iso

MONITORING_BODY_CAP = 256 * 1024


def _format_name(entries: object) -> str | None:
    """Format an X.509 name tuple-of-RDNs into ``CN=..., O=...``."""
    if not isinstance(entries, (list, tuple)):
        return None
    parts: list[str] = []
    for rdn in entries:
        if not isinstance(rdn, (list, tuple)):
            continue
        for item in rdn:
            if isinstance(item, (list, tuple)) and len(item) == 2:
                key, value = item
                parts.append(f"{key}={value}")
    return ", ".join(parts) if parts else None


def _extract_cn(formatted: str | None) -> str | None:
    if not formatted:
        return None
    for part in formatted.split(", "):
        if part.startswith("CN="):
            return part[3:]
    return formatted


def inspect_ssl(hostname: str, port: int, timeout_seconds: float) -> SslInfo:
    """Open a TLS connection and read certificate metadata (blocking)."""
    timeout = max(0.5, min(5.0, timeout_seconds))
    context = ssl.create_default_context()
    sock: socket.socket | None = None
    try:
        sock = socket.create_connection((hostname, port), timeout=timeout)
        with context.wrap_socket(sock, server_hostname=hostname) as tls_sock:
            sock = None
            cert = tls_sock.getpeercert()
    except ssl.SSLCertVerificationError as exc:
        return SslInfo(valid=False, error=f"Certificate verification failed: {exc}")
    except (ssl.SSLError, socket.timeout, TimeoutError, OSError) as exc:
        return SslInfo(valid=False, error=f"{type(exc).__name__}: {exc}")
    except Exception as exc:  # pragma: no cover - defensive
        return SslInfo(valid=False, error=f"{type(exc).__name__}: {exc}")
    finally:
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass

    if not isinstance(cert, dict) or not cert:
        return SslInfo(valid=False, error="No certificate information was returned")

    not_after = cert.get("notAfter")
    expires_at: str | None = None
    days_remaining: int | None = None
    if isinstance(not_after, str):
        try:
            expiry_ts = ssl.cert_time_to_seconds(not_after)
            expiry = datetime.fromtimestamp(expiry_ts, tz=timezone.utc)
            expires_at = iso(expiry)
            days_remaining = int((expiry - datetime.now(timezone.utc)).total_seconds() // 86400)
        except (ValueError, OverflowError):
            expires_at = None
            days_remaining = None

    issuer_full = _format_name(cert.get("issuer"))
    subject_full = _format_name(cert.get("subject"))
    return SslInfo(
        valid=True,
        expires_at=expires_at,
        days_remaining=days_remaining,
        issuer=issuer_full,
        subject=_extract_cn(subject_full),
        error=None,
    )


def _decode_body(raw: bytes) -> str:
    return raw.decode("utf-8", errors="replace")


async def check_monitoring(request: MonitoringRequest) -> MonitoringResponse:
    """Run one HTTP health check (and optional TLS certificate inspection)."""
    if request.authorized is not True:
        raise EngineError(
            "AUTHORIZATION_REQUIRED",
            "Monitoring checks require authorized: true",
            status=403,
        )
    url = validate_http_url(request.url, label="url")
    timeout_ms = max(500, min(int(request.timeout_ms), 60000))
    started = time.perf_counter()
    checked_at = iso()

    status_code: int | None = None
    response_time_ms: int | None = None
    error: str | None = None
    raw_body = b""
    network_error = False

    client = httpx.AsyncClient(
        follow_redirects=True,
        verify=True,
        timeout=httpx.Timeout(timeout_ms / 1000.0),
    )
    try:
        request_started = time.perf_counter()
        async with client.stream(
            request.method, url, headers=request.headers or None
        ) as response:
            status_code = response.status_code
            buffer = bytearray()
            if request.method != "HEAD":
                async for chunk in response.aiter_bytes():
                    if len(buffer) >= MONITORING_BODY_CAP:
                        break
                    buffer.extend(chunk[: MONITORING_BODY_CAP - len(buffer)])
            raw_body = bytes(buffer)
        response_time_ms = elapsed_ms(request_started)
    except httpx.TimeoutException:
        network_error = True
        error = f"Request timed out after {timeout_ms}ms"
    except (httpx.HTTPError, OSError, ValueError) as exc:
        network_error = True
        message = f"{type(exc).__name__}: {exc}"
        redacted = redact_url(url)
        if url != redacted:
            message = message.replace(url, redacted)
        error = message[:500]
    finally:
        await client.aclose()

    ssl_info: SslInfo | None = None
    if urlsplit(url).scheme.lower() == "https" and request.ssl_check:
        hostname = urlsplit(url).hostname or ""
        port = urlsplit(url).port or 443
        ssl_info = await asyncio.to_thread(
            inspect_ssl, hostname, port, timeout_ms / 1000.0
        )

    body_check = "skipped"
    if network_error or status_code is None:
        return MonitoringResponse(
            checked_at=checked_at,
            ok=False,
            status="down",
            status_code=None,
            response_time_ms=None,
            error=error or "Request failed",
            ssl=ssl_info,
            body_check="skipped",
            source="engine",
            duration_ms=elapsed_ms(started),
        )

    body_text = _decode_body(raw_body)
    if request.body_contains is not None:
        body_check = "passed" if request.body_contains in body_text else "failed"

    problems: list[str] = []
    if status_code != request.expected_status:
        problems.append(
            f"Expected status {request.expected_status} but received {status_code}"
        )
    if body_check == "failed":
        problems.append(
            f"Response body did not contain expected text: {request.body_contains!r}"
        )
    ok = not problems
    return MonitoringResponse(
        checked_at=checked_at,
        ok=ok,
        status="up" if ok else "degraded",
        status_code=status_code,
        response_time_ms=response_time_ms,
        error="; ".join(problems) if problems else None,
        ssl=ssl_info,
        body_check=body_check,  # type: ignore[arg-type]
        source="engine",
        duration_ms=elapsed_ms(started),
    )


__all__ = ["MONITORING_BODY_CAP", "check_monitoring", "inspect_ssl", "validation_error"]
