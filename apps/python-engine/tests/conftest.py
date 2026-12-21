"""Shared pytest fixtures: isolated engine app, local HTTP test server, helpers."""

from __future__ import annotations

import asyncio
import base64
import json
import threading
import time
from contextlib import asynccontextmanager
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, AsyncIterator, Callable
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
import pytest_asyncio

from nexora_engine.capabilities import reset_capability_cache
from nexora_engine.config import Settings
from nexora_engine.main import create_app

TERMINAL_STATUSES = {"succeeded", "failed", "cancelled", "timed_out", "error"}

JSON_DOCUMENT: dict[str, Any] = {
    "status": "ok",
    "message": "Hello OSMIUM world",
    "data": {
        "count": 2,
        "items": [
            {"id": 1, "name": "alpha", "tags": ["a", "b"], "price": 9.5},
            {"id": 2, "name": "beta", "tags": [], "price": 20},
        ],
        "user": {"id": "u-1", "name": "Ada", "admin": True},
        "nullable": None,
    },
    "numbers": [1, 2, 3],
}


class _TestHandler(BaseHTTPRequestHandler):
    server_version = "OsmiumTestHTTP/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        return

    # -- helpers -----------------------------------------------------------

    def _send(
        self,
        status: int,
        body: bytes = b"",
        content_type: str = "text/plain; charset=utf-8",
        headers: dict[str, str] | None = None,
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD" and body:
            self.wfile.write(body)

    def _json(self, status: int, payload: Any, headers: dict[str, str] | None = None) -> None:
        body = json.dumps(payload).encode("utf-8")
        self._send(status, body, "application/json; charset=utf-8", headers)

    def _read_body(self) -> bytes:
        length = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(length) if length > 0 else b""

    # -- dispatch ----------------------------------------------------------

    def _handle(self) -> None:
        parsed = urlsplit(self.path)
        path = parsed.path
        query = parse_qs(parsed.query, keep_blank_values=True)
        body = self._read_body()
        body_text = body.decode("utf-8", errors="replace")

        if path == "/ok":
            self._send(200, b"ok")
        elif path == "/text":
            self._send(200, b"Hello plain text world")
        elif path == "/json":
            self._json(200, JSON_DOCUMENT)
        elif path == "/html":
            html = (
                "<!doctype html><html><head><title>OSMIUM Test Page</title></head>"
                "<body><h1>Hello Browser</h1><p>Hello Browser text</p>"
                '<div id="target">Visible Target</div>'
                "<button id='btn' onclick=\"document.getElementById('out').textContent='clicked'\">Click</button>"
                "<div id='out'></div>"
                "<script>console.error('osmium console error')</script>"
                "</body></html>"
            ).encode("utf-8")
            self._send(200, html, "text/html; charset=utf-8")
        elif path == "/large":
            payload = json.dumps({"data": "x" * 400_000}).encode("utf-8")
            self._send(200, payload, "application/json")
        elif path == "/slow":
            time.sleep(1.5)
            self._send(200, b"slow response")
        elif path == "/status/503":
            self._json(503, {"error": "service unavailable"})
        elif path == "/redirect":
            self._send(302, b"redirecting", headers={"Location": "/ok"})
        elif path == "/counter":
            with self.server.counter_lock:  # type: ignore[attr-defined]
                self.server.counter += 1  # type: ignore[attr-defined]
                count = self.server.counter  # type: ignore[attr-defined]
            self._json(200, {"count": count})
        elif path == "/echo":
            self._json(
                200,
                {
                    "method": self.command,
                    "path": path,
                    "query": query,
                    "headers": {k.lower(): v for k, v in self.headers.items()},
                    "body": body_text,
                    "contentType": self.headers.get("Content-Type"),
                },
            )
        elif path == "/auth/bearer":
            if self.headers.get("Authorization") == "Bearer secret-token":
                self._json(200, {"authenticated": True, "user": "bearer"})
            else:
                self._json(401, {"error": "unauthorized"})
        elif path == "/auth/basic":
            expected = "Basic " + base64.b64encode(b"alice:secret").decode("ascii")
            if self.headers.get("Authorization") == expected:
                self._json(200, {"authenticated": True, "user": "alice"})
            else:
                self._json(401, {"error": "unauthorized"})
        elif path == "/auth/header-key":
            if self.headers.get("X-API-Key") == "key-123":
                self._json(200, {"authenticated": True})
            else:
                self._json(401, {"error": "missing api key"})
        elif path == "/auth/query-key":
            if query.get("api_key", [None])[0] == "key-123":
                self._json(200, {"authenticated": True})
            else:
                self._json(401, {"error": "missing api key"})
        elif path == "/cookies":
            self._send(200, b"cookies", headers={"Set-Cookie": "session=xyz; Path=/"})
        else:
            self._json(404, {"error": "not found", "path": path})

    do_GET = _handle
    do_POST = _handle
    do_PUT = _handle
    do_PATCH = _handle
    do_DELETE = _handle
    do_HEAD = _handle
    do_OPTIONS = _handle


class TestHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address: tuple[str, int]) -> None:
        super().__init__(address, _TestHandler)
        self.counter = 0
        self.counter_lock = threading.Lock()

    def reset_counter(self) -> None:
        with self.counter_lock:
            self.counter = 0


@dataclass
class HttpServerInfo:
    base_url: str
    server: TestHTTPServer
    thread: threading.Thread

    def url(self, path: str) -> str:
        return f"{self.base_url}{path}"


@pytest.fixture(scope="session")
def http_server() -> HttpServerInfo:
    server = TestHTTPServer(("127.0.0.1", 0))
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, name="osmium-test-http", daemon=True)
    thread.start()
    info = HttpServerInfo(base_url=f"http://127.0.0.1:{port}", server=server, thread=thread)
    try:
        yield info
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def make_settings(tmp_path: Path, **overrides: Any) -> Settings:
    repo = tmp_path / "repo"
    repo.mkdir(exist_ok=True)
    outside = tmp_path / "outside"
    outside.mkdir(exist_ok=True)
    data_dir = tmp_path / "data"
    defaults: dict[str, Any] = {
        "host": "127.0.0.1",
        "port": 0,
        "data_dir": data_dir,
        "work_dir": data_dir / "test-results" / "engine",
        "allowed_roots": (repo,),
        "max_workers": 2,
        "allow_local_fallback": True,
        "docker_image": None,
        "log_level": "warning",
        "repo_root": tmp_path,
        "capability_cache_seconds": 30.0,
    }
    defaults.update(overrides)
    return Settings(**defaults)


@dataclass
class EngineHarness:
    app: Any
    client: httpx.AsyncClient
    settings: Settings
    tmp_path: Path
    repo: Path
    outside: Path
    http: HttpServerInfo

    @property
    def base_url(self) -> str:
        return self.http.base_url

    def url(self, path: str) -> str:
        return self.http.url(path)


@pytest.fixture(autouse=True)
def _fresh_capability_cache() -> Any:
    reset_capability_cache()
    yield
    reset_capability_cache()


@pytest_asyncio.fixture
async def engine(
    tmp_path: Path, http_server: HttpServerInfo
) -> AsyncIterator[EngineHarness]:
    settings = make_settings(tmp_path)
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://engine.test") as client:
            yield EngineHarness(
                app=app,
                client=client,
                settings=settings,
                tmp_path=tmp_path,
                repo=tmp_path / "repo",
                outside=tmp_path / "outside",
                http=http_server,
            )


def set_docker_capability(
    available: bool, version: str | None = None, detail: str | None = None
) -> None:
    """Pin the cached Docker capability for deterministic isolation tests."""
    import time as _time

    import nexora_engine.capabilities as capabilities

    capabilities._docker_cache = (
        _time.monotonic(),
        capabilities.Capability(available=available, version=version, detail=detail),
    )


@asynccontextmanager
async def open_engine(
    tmp_path: Path, http_server: HttpServerInfo, **overrides: Any
) -> AsyncIterator[EngineHarness]:
    settings = make_settings(tmp_path, **overrides)
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://engine.test") as client:
            yield EngineHarness(
                app=app,
                client=client,
                settings=settings,
                tmp_path=tmp_path,
                repo=tmp_path / "repo",
                outside=tmp_path / "outside",
                http=http_server,
            )


@pytest.fixture
def engine_with(tmp_path: Path, http_server: HttpServerInfo):
    """Async context-manager factory for engines with custom settings."""
    opened: list[Any] = []

    def _open(**overrides: Any) -> Any:
        cm = open_engine(tmp_path, http_server, **overrides)
        opened.append(cm)
        return cm

    return _open


@pytest.fixture
def wait_job() -> Callable[..., Any]:
    async def _wait(
        client: httpx.AsyncClient,
        job_id: str,
        *,
        timeout: float = 30.0,
        until: set[str] | None = None,
    ) -> dict[str, Any]:
        wanted = until or TERMINAL_STATUSES
        deadline = time.monotonic() + timeout
        last: dict[str, Any] | None = None
        while time.monotonic() < deadline:
            response = await client.get(f"/jobs/{job_id}")
            assert response.status_code == 200, response.text
            last = response.json()
            if last["status"] in wanted:
                return last
            await asyncio.sleep(0.05)
        raise AssertionError(f"Job {job_id} did not reach {sorted(wanted)} in {timeout}s; last={last}")

    return _wait


async def open_client(app: Any) -> tuple[Any, httpx.AsyncClient]:
    """Enter an app lifespan manually and return (context_manager, client)."""
    cm = app.router.lifespan_context(app)
    await cm.__aenter__()
    client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://engine.test")
    return cm, client
