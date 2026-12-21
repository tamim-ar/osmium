"""Security unit tests: path guards, URL validation, redaction, env, limits."""

from __future__ import annotations

import os
import sys
from pathlib import Path

import httpx
import pytest

from osmium_engine.config import (
    Settings,
    default_data_dir,
    find_repo_root,
    parse_dotenv,
)
from osmium_engine.errors import EngineError
from osmium_engine.main import create_app
from osmium_engine.security import (
    BodySizeLimitMiddleware,
    assert_allowed_repo_path,
    content_length_exceeds,
    redact_headers,
    redact_url,
    resolve_artifact_path,
    resolve_within,
    validate_artifact_name,
    validate_env_overrides,
    validate_http_url,
)
from tests.conftest import make_settings


def _expect_error(code: str, fn) -> EngineError:
    with pytest.raises(EngineError) as excinfo:
        fn()
    assert excinfo.value.code == code, excinfo.value
    return excinfo.value


# ---------------------------------------------------------------------------
# resolve_within
# ---------------------------------------------------------------------------


def test_resolve_within_accepts_relative_subpaths(tmp_path: Path) -> None:
    base = tmp_path / "repo"
    (base / "sub").mkdir(parents=True)
    assert resolve_within(base, "") == base.resolve()
    assert resolve_within(base, ".") == base.resolve()
    assert resolve_within(base, "sub") == (base / "sub").resolve()
    assert resolve_within(base, "sub/./nested") == (base / "sub" / "nested").resolve()


@pytest.mark.parametrize(
    "candidate",
    [
        "..",
        "../outside",
        "sub/../../outside",
        "sub\\..\\..\\outside",
        "sub/../sub",
        "/etc/passwd",
        "\\windows\\system32",
        "C:\\Windows\\System32",
        "D:relative-drive",
        "..\\..\\..\\Windows",
        "sub\x00evil",
    ],
)
def test_resolve_within_rejects_escapes(tmp_path: Path, candidate: str) -> None:
    base = tmp_path / "repo"
    base.mkdir()
    _expect_error("PATH_NOT_ALLOWED", lambda: resolve_within(base, candidate))


def test_resolve_within_rejects_symlink_escape(tmp_path: Path) -> None:
    base = tmp_path / "repo"
    base.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.txt").write_text("secret")
    link = base / "link"
    try:
        os.symlink(outside, link, target_is_directory=True)
    except (OSError, NotImplementedError):
        pytest.skip("symlinks are not permitted on this machine")
    _expect_error("PATH_NOT_ALLOWED", lambda: resolve_within(base, "link/secret.txt"))


# ---------------------------------------------------------------------------
# assert_allowed_repo_path
# ---------------------------------------------------------------------------


def test_assert_allowed_repo_path(tmp_path: Path) -> None:
    root = tmp_path / "repo"
    root.mkdir()
    sub = root / "sub"
    sub.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    file_inside = root / "file.txt"
    file_inside.write_text("x")

    assert assert_allowed_repo_path(str(root), [root]) == root.resolve()
    assert assert_allowed_repo_path(str(sub), [root]) == sub.resolve()
    # Case-insensitive on Windows is handled by Path.resolve / is_relative_to.
    err = _expect_error("PATH_NOT_ALLOWED", lambda: assert_allowed_repo_path(str(outside), [root]))
    assert err.status == 403
    assert err.details["allowedRoots"]
    _expect_error(
        "PATH_NOT_ALLOWED",
        lambda: assert_allowed_repo_path(str(root / ".." / "outside"), [root]),
    )
    _expect_error(
        "VALIDATION_FAILED", lambda: assert_allowed_repo_path(str(file_inside), [root])
    )
    _expect_error(
        "VALIDATION_FAILED", lambda: assert_allowed_repo_path(str(root / "missing"), [root])
    )
    _expect_error("VALIDATION_FAILED", lambda: assert_allowed_repo_path("relative/path", [root]))
    _expect_error("VALIDATION_FAILED", lambda: assert_allowed_repo_path("", [root]))


def test_assert_allowed_repo_path_symlink_escape(tmp_path: Path) -> None:
    root = tmp_path / "repo"
    root.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    link = root / "escape"
    try:
        os.symlink(outside, link, target_is_directory=True)
    except (OSError, NotImplementedError):
        pytest.skip("symlinks are not permitted on this machine")
    _expect_error("PATH_NOT_ALLOWED", lambda: assert_allowed_repo_path(str(link), [root]))


# ---------------------------------------------------------------------------
# Artifact names
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("name", ["result.json", "junit.xml", "screenshot-1.png", "a_b-c.d", "video.webm"])
def test_validate_artifact_name_accepts(name: str) -> None:
    assert validate_artifact_name(name) == name


@pytest.mark.parametrize(
    "name",
    ["", "..", ".", "../job.log", "a/b", "a\\b", "a b", "ümlaut.png", "a..b/../c", "x" * 256, "a:b", "a*b"],
)
def test_validate_artifact_name_rejects(name: str) -> None:
    _expect_error("VALIDATION_FAILED", lambda: validate_artifact_name(name))


def test_resolve_artifact_path_contained(tmp_path: Path) -> None:
    artifacts = tmp_path / "artifacts"
    artifacts.mkdir()
    assert resolve_artifact_path(artifacts, "result.json") == (artifacts / "result.json").resolve()
    _expect_error("VALIDATION_FAILED", lambda: resolve_artifact_path(artifacts, "../job.log"))
    _expect_error("VALIDATION_FAILED", lambda: resolve_artifact_path(artifacts, "..\\job.log"))
    _expect_error("VALIDATION_FAILED", lambda: resolve_artifact_path(artifacts, "sub/file"))


# ---------------------------------------------------------------------------
# URL validation and redaction
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "url",
    [
        "http://example.com",
        "https://example.com/path?x=1",
        "http://127.0.0.1:8080/a",
        "https://[::1]:8443/health",
    ],
)
def test_validate_http_url_accepts(url: str) -> None:
    assert validate_http_url(url) == url


@pytest.mark.parametrize(
    "url",
    [
        "file:///etc/passwd",
        "gopher://127.0.0.1:70/_x",
        "ftp://example.com/file",
        "javascript:alert(1)",
        "data:text/plain,hello",
        "ws://example.com/socket",
        "//example.com/no-scheme",
        "example.com",
        "http://",
        "http:///path",
        "http://exa mple.com",
        "",
        "   ",
        "http://example.com/\nInjected: yes",
    ],
)
def test_validate_http_url_rejects(url: str) -> None:
    _expect_error("VALIDATION_FAILED", lambda: validate_http_url(url))


def test_redact_url_strips_userinfo_and_query_secrets() -> None:
    url = (
        "https://user:pass@example.com:8443/api/v1/items?token=abc&access_token=def"
        "&api_key=ghi&key=jkl&secret=mno&password=pqr&auth=stu&sig=vwx&signature=yz"
        "&page=2&q=hello%20world#frag"
    )
    redacted = redact_url(url)
    assert "user:pass" not in redacted
    assert redacted.startswith("https://example.com:8443/api/v1/items?")
    for secret in ("abc", "def", "ghi", "jkl", "mno", "pqr", "stu", "vwx", "yz"):
        assert f"={secret}" not in redacted
    assert "token=REDACTED" in redacted
    assert "page=2" in redacted
    assert "q=hello+world" in redacted or "q=hello%20world" in redacted
    assert redacted.endswith("#frag")
    assert redact_url("not a url") in ("not a url", "<invalid-url>")
    assert redact_url("http://[::1") == "<invalid-url>"


def test_redact_headers_masks_sensitive_values() -> None:
    headers = {
        "Authorization": "Bearer secret",
        "X-Api-Key": "key-123",
        "Cookie": "session=1",
        "Content-Type": "application/json",
    }
    redacted = redact_headers(headers)
    assert redacted["Authorization"] == "REDACTED"
    assert redacted["X-Api-Key"] == "REDACTED"
    assert redacted["Cookie"] == "REDACTED"
    assert redacted["Content-Type"] == "application/json"


# ---------------------------------------------------------------------------
# Env overrides
# ---------------------------------------------------------------------------


def test_validate_env_overrides() -> None:
    assert validate_env_overrides(None) == {}
    assert validate_env_overrides({"A": "1", "B_C": "x"}) == {"A": "1", "B_C": "x"}
    assert validate_env_overrides({"NUM": 5}) == {"NUM": "5"}  # type: ignore[dict-item]
    for bad in ({"OSMIUM_ENGINE_WORK_DIR": "/tmp"}, {"osmium_engine_x": "1"}, {"1BAD": "x"}, {"A-B": "x"}):
        _expect_error("VALIDATION_FAILED", lambda bad=bad: validate_env_overrides(bad))


# ---------------------------------------------------------------------------
# Request body limit
# ---------------------------------------------------------------------------


def test_content_length_helper() -> None:
    assert content_length_exceeds({"content-length": "101"}, 100) is True
    assert content_length_exceeds({"Content-Length": "100"}, 100) is False
    assert content_length_exceeds({"content-length": "abc"}, 100) is False
    assert content_length_exceeds({}, 100) is False
    assert content_length_exceeds({"content-length": "-1"}, 100) is False


async def test_body_limit_middleware_content_length(tmp_path: Path) -> None:
    settings = make_settings(tmp_path, max_request_body=256)
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://engine.test") as client:
            big = await client.post("/logs/analyze", json={"content": "x" * 400})
            assert big.status_code == 413
            payload = big.json()
            assert payload["code"] == "PAYLOAD_TOO_LARGE"
            assert payload["details"]["maxBytes"] == 256

            small = await client.post("/logs/analyze", json={"content": "hello\nERROR boom\n"})
            assert small.status_code == 200
            assert small.json()["summary"]["totalLines"] == 2


async def test_body_limit_middleware_streaming_body(tmp_path: Path) -> None:
    settings = make_settings(tmp_path, max_request_body=128)
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)

        async def chunks():
            for _ in range(10):
                yield b"x" * 64

        async with httpx.AsyncClient(transport=transport, base_url="http://engine.test") as client:
            response = await client.post(
                "/logs/analyze", content=chunks(), headers={"Content-Type": "application/json"}
            )
            assert response.status_code == 413
            assert response.json()["code"] == "PAYLOAD_TOO_LARGE"


def test_middleware_exported() -> None:
    assert BodySizeLimitMiddleware is not None


# ---------------------------------------------------------------------------
# Config / dotenv
# ---------------------------------------------------------------------------


def test_parse_dotenv() -> None:
    text = """
    # comment
    OSMIUM_DATA_DIR=./local-data
    export OSMIUM_ENGINE_MAX_WORKERS=3
    QUOTED="hello world"
    SINGLE='value # not comment'
    INLINE=value # trailing comment
    EMPTY=
    MALFORMED LINE
    1INVALID=x
    OSMIUM_ENGINE_DOCKER_IMAGE = img:latest
    """
    parsed = parse_dotenv(text)
    assert parsed["OSMIUM_DATA_DIR"] == "./local-data"
    assert parsed["OSMIUM_ENGINE_MAX_WORKERS"] == "3"
    assert parsed["QUOTED"] == "hello world"
    assert parsed["SINGLE"] == "value # not comment"
    assert parsed["INLINE"] == "value"
    assert parsed["EMPTY"] == ""
    assert parsed["OSMIUM_ENGINE_DOCKER_IMAGE"] == "img:latest"
    assert "1INVALID" not in parsed
    assert len(parsed) == 7


def test_settings_from_env_dotenv_and_overrides(tmp_path: Path) -> None:
    repo_root = tmp_path / "monorepo"
    repo_root.mkdir()
    (repo_root / ".env").write_text(
        "\n".join(
            [
                "OSMIUM_DATA_DIR=./local-data",
                "OSMIUM_ENGINE_DOCKER_IMAGE=osmium/test-image:1",
                "OSMIUM_ENGINE_MAX_WORKERS=3",
                "OSMIUM_ENGINE_ALLOW_LOCAL_FALLBACK=0",
                "OSMIUM_ENGINE_ALLOWED_ROOTS=./extra-root",
                "OSMIUM_ENGINE_PORT=8123",
            ]
        ),
        encoding="utf-8",
    )
    settings = Settings.from_env({}, repo_root=repo_root)
    assert settings.data_dir == (repo_root / "local-data").resolve()
    assert settings.work_dir == (repo_root / "local-data" / "test-results" / "engine").resolve()
    assert settings.docker_image == "osmium/test-image:1"
    assert settings.max_workers == 3
    assert settings.allow_local_fallback is False
    assert settings.allowed_roots == ((repo_root / "extra-root").resolve(),)
    assert settings.port == 8123
    assert settings.host == "127.0.0.1"

    # Already-set environment variables win over .env.
    explicit_data = tmp_path / "explicit-data"
    env = {
        "OSMIUM_DATA_DIR": str(explicit_data),
        "OSMIUM_ENGINE_WORK_DIR": str(tmp_path / "explicit-work"),
        "OSMIUM_ENGINE_ALLOW_LOCAL_FALLBACK": "1",
        "OSMIUM_ENGINE_MAX_WORKERS": "4",
    }
    settings2 = Settings.from_env(env, repo_root=repo_root)
    assert settings2.data_dir == explicit_data.resolve()
    assert settings2.work_dir == (tmp_path / "explicit-work").resolve()
    assert settings2.allow_local_fallback is True
    assert settings2.max_workers == 4
    # Values only present in .env are still picked up.
    assert settings2.docker_image == "osmium/test-image:1"


def test_settings_allowed_roots_separator(tmp_path: Path) -> None:
    root_a = tmp_path / "a"
    root_b = tmp_path / "b"
    root_a.mkdir()
    root_b.mkdir()
    joined = os.pathsep.join([str(root_a), "", str(root_b)])
    settings = Settings.from_env(
        {"OSMIUM_ENGINE_ALLOWED_ROOTS": joined, "OSMIUM_DATA_DIR": str(tmp_path / "data")},
        repo_root=tmp_path,
    )
    assert settings.allowed_roots == (root_a.resolve(), root_b.resolve())


def test_default_data_dir_per_platform(tmp_path: Path) -> None:
    home = tmp_path / "home"
    win = default_data_dir(
        platform="win32", environ={"LOCALAPPDATA": str(tmp_path / "LocalAppData")}, home=home
    )
    assert win == tmp_path / "LocalAppData" / "Osmium" / "data"
    mac = default_data_dir(platform="darwin", environ={}, home=home)
    assert mac == home / "Library" / "Application Support" / "Osmium" / "data"
    linux = default_data_dir(platform="linux", environ={}, home=home)
    assert linux == home / ".local" / "share" / "osmium" / "data"
    xdg = default_data_dir(
        platform="linux", environ={"XDG_DATA_HOME": str(tmp_path / "xdg")}, home=home
    )
    assert xdg == tmp_path / "xdg" / "osmium" / "data"


def test_find_repo_root_finds_marker(tmp_path: Path) -> None:
    (tmp_path / "pnpm-workspace.yaml").write_text("packages: []\n")
    nested = tmp_path / "apps" / "python-engine"
    nested.mkdir(parents=True)
    assert find_repo_root(nested) == tmp_path.resolve()
