"""HTTP API testing endpoint: execution, assertions, auth, bodies, variables, limits."""

from __future__ import annotations

import socket
from typing import Any

import pytest

from nexora_engine.api_testing.assertions import HttpObservation, evaluate_assertions
from nexora_engine.api_testing.jsonpath_lite import resolve_path
from nexora_engine.models import AssertionSpec

from tests.conftest import JSON_DOCUMENT

JSON_SCHEMA: dict[str, Any] = {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "required": ["status", "data", "numbers"],
    "properties": {
        "status": {"const": "ok"},
        "data": {
            "type": "object",
            "required": ["count", "items", "user", "nullable"],
            "properties": {
                "count": {"type": "integer", "minimum": 1},
                "items": {
                    "type": "array",
                    "minItems": 2,
                    "items": {
                        "type": "object",
                        "required": ["id", "name"],
                        "properties": {
                            "id": {"type": "integer"},
                            "name": {"type": "string"},
                        },
                    },
                },
                "user": {
                    "type": "object",
                    "required": ["id", "name", "admin"],
                    "properties": {"admin": {"type": "boolean"}},
                },
                "nullable": {"type": ["string", "null"]},
            },
        },
        "numbers": {"type": "array", "items": {"type": "integer"}},
    },
}


async def execute(
    engine,
    request: dict[str, Any],
    variables: dict[str, Any] | None = None,
    timeout_ms: int = 5000,
) -> dict[str, Any]:
    response = await engine.client.post(
        "/api-testing/execute",
        json={"request": request, "variables": variables or {}, "timeoutMs": timeout_ms},
    )
    assert response.status_code == 200, response.text
    return response.json()


def closed_port() -> int:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


# ---------------------------------------------------------------------------
# JSONPath-lite unit tests
# ---------------------------------------------------------------------------


def test_jsonpath_lite_resolution() -> None:
    assert resolve_path(JSON_DOCUMENT, "data.items.0.id") == (True, 1)
    assert resolve_path(JSON_DOCUMENT, "data.items[1].name") == (True, "beta")
    assert resolve_path(JSON_DOCUMENT, "data.items[-1].id") == (True, 2)
    assert resolve_path(JSON_DOCUMENT, "numbers[0]") == (True, 1)
    assert resolve_path(JSON_DOCUMENT, "$.data.count") == (True, 2)
    # null value exists; missing key does not.
    assert resolve_path(JSON_DOCUMENT, "data.nullable") == (True, None)
    assert resolve_path(JSON_DOCUMENT, "data.missing") == (False, None)
    assert resolve_path(JSON_DOCUMENT, "data.items.5.id") == (False, None)
    assert resolve_path(JSON_DOCUMENT, "data.items.-9") == (False, None)
    assert resolve_path(JSON_DOCUMENT, "data.items.name") == (False, None)
    assert resolve_path(JSON_DOCUMENT, "data.items[unclosed") == (False, None)
    assert resolve_path(JSON_DOCUMENT, "") == (True, JSON_DOCUMENT)
    assert resolve_path({"a.b": {"c": [10, 20]}}, "['a.b'].c[1]") == (True, 20)
    assert resolve_path({"a.b": 1}, '["a.b"]') == (True, 1)
    assert resolve_path(None, "a") == (False, None)


def test_assertion_engine_unit_edge_cases() -> None:
    obs = HttpObservation(
        status_code=200,
        headers={"content-type": "application/json", "x-value": "abc"},
        body_text='{"a": {"b": [1, 2, {"c": true}]}, "n": null}',
        response_time_ms=12,
    )

    def run(**kwargs: Any):
        spec = AssertionSpec(type=kwargs.pop("type"), **kwargs)
        results = evaluate_assertions([spec], obs)
        assert len(results) == 1
        return results[0]

    assert run(type="json_path_equals", target="a.b.2.c", expected=True).passed
    assert not run(type="json_path_equals", target="a.b.2.c", expected=1).passed  # bool != int
    assert run(type="json_path_equals", target="n", expected=None).passed
    assert run(type="json_path_exists", target="n").passed
    assert not run(type="json_path_equals", target="missing", expected=None).passed
    assert run(type="json_path_contains", target="a.b.2", expected={"c": True}).passed
    assert not run(type="json_path_contains", target="a.b.2", expected={"c": False}).passed
    assert run(type="header_equals", target="X-Value", expected="abc").passed
    assert not run(type="header_equals", target="x-value", expected="ABC").passed
    assert not run(type="header_exists", target="x-missing").passed
    assert run(type="unknown_kind").passed is False
    assert run(type="status_in", expected="200").passed is False
    assert run(type="status_class", target="2xx").passed is True
    assert run(type="status_class", target="3xx").passed is False
    assert run(type="status_class", expected=2).passed is True
    assert run(type="response_time_under", expected=12).passed is True
    assert run(type="response_time_under", expected=11).passed is False
    assert run(type="content_type", expected="APPLICATION/JSON").passed is True

    # Network error observations fail every enabled assertion.
    error_obs = HttpObservation(status_code=None)
    failed = evaluate_assertions(
        [AssertionSpec(type="status_in", expected=[200]), AssertionSpec(type="body_contains", expected="x")],
        error_obs,
    )
    assert [r.passed for r in failed] == [False, False]
    assert all("No HTTP response" in r.message for r in failed)

    # Body that is not JSON fails JSON assertions gracefully.
    text_obs = HttpObservation(status_code=200, headers={"content-type": "text/plain"}, body_text="hello")
    results = evaluate_assertions(
        [
            AssertionSpec(type="json_path_exists", target="a"),
            AssertionSpec(type="json_schema", expected={"type": "object"}),
        ],
        text_obs,
    )
    assert all(not r.passed for r in results)
    assert all("not valid JSON" in r.message for r in results)


# ---------------------------------------------------------------------------
# Endpoint: assertions
# ---------------------------------------------------------------------------


async def test_all_assertion_types_pass(engine) -> None:
    request = {
        "name": "JSON assertions",
        "method": "get",
        "url": "{{baseUrl}}/json",
        "headers": [
            {"key": "X-Trace", "value": "abc", "enabled": True},
            {"key": "X-Disabled", "value": "should-not-send", "enabled": False},
        ],
        "queryParams": [
            {"key": "env", "value": "test", "enabled": True},
            {"key": "off", "value": "1", "enabled": False},
        ],
        "assertions": [
            {"id": "a1", "type": "status_in", "expected": [200, 201]},
            {"id": "a2", "type": "status_class", "expected": 2},
            {"id": "a3", "type": "status_class", "target": "2xx"},
            {"id": "a4", "type": "response_time_under", "expected": 10000},
            {"id": "a5", "type": "json_path_equals", "target": "data.items.0.id", "expected": 1},
            {"id": "a6", "type": "json_path_equals", "target": "data.user.admin", "expected": True},
            {"id": "a7", "type": "json_path_equals", "target": "data.nullable", "expected": None},
            {"id": "a8", "type": "json_path_equals", "target": "data.items[1].tags", "expected": []},
            {"id": "a9", "type": "json_path_contains", "target": "data.items.0.name", "expected": "lph"},
            {"id": "a10", "type": "json_path_contains", "target": "data.items.0.tags", "expected": "a"},
            {"id": "a11", "type": "json_path_exists", "target": "data.nullable"},
            {"id": "a12", "type": "json_path_not_exists", "target": "data.missing"},
            {"id": "a13", "type": "body_contains", "expected": "Hello OSMIUM"},
            {"id": "a14", "type": "header_exists", "target": "Content-Type"},
            {
                "id": "a15",
                "type": "header_equals",
                "target": "content-type",
                "expected": "application/json; charset=utf-8",
            },
            {"id": "a16", "type": "json_schema", "expected": JSON_SCHEMA},
            {"id": "a17", "type": "content_type", "expected": "application/json"},
            {"id": "disabled", "type": "status_in", "expected": [500], "enabled": False},
        ],
    }
    data = await execute(engine, request, {"baseUrl": engine.base_url})
    assert data["ok"] is True, [a for a in data["assertions"] if not a["passed"]]
    assert data["name"] == "JSON assertions"
    assert data["method"] == "GET"
    assert data["url"] == f"{engine.base_url}/json?env=test"
    assert data["statusCode"] == 200
    assert data["statusText"] == "OK"
    assert data["headers"]["content-type"] == "application/json; charset=utf-8"
    assert all(key == key.lower() for key in data["headers"])
    assert data["bodyText"] and '"Hello OSMIUM world"' in data["bodyText"]
    assert data["bodyTruncated"] is False
    assert data["bodySizeBytes"] == len(data["bodyText"].encode("utf-8"))
    assert data["contentType"] == "application/json; charset=utf-8"
    assert isinstance(data["responseTimeMs"], int)
    assert isinstance(data["durationMs"], int) and data["durationMs"] >= 0
    assert data["error"] is None
    assert data["executedAt"].endswith("Z")
    assertions = data["assertions"]
    assert len(assertions) == 17  # disabled one excluded from results
    assert all(item["passed"] for item in assertions)
    assert [item["assertion"]["id"] for item in assertions][:3] == ["a1", "a2", "a3"]
    assert all(item["message"] for item in assertions)
    assert "disabled" not in [item["assertion"]["id"] for item in assertions]
    assert assertions[4]["actual"] == 1
    assert "historyId" not in data


async def test_failing_assertions_report_details(engine) -> None:
    request = {
        "method": "GET",
        "url": "{{baseUrl}}/json",
        "assertions": [
            {"id": "s1", "type": "status_in", "expected": [201, 202]},
            {"id": "s2", "type": "status_class", "expected": 5},
            {"id": "s3", "type": "response_time_under", "expected": -1},
            {"id": "s4", "type": "json_path_equals", "target": "data.count", "expected": 99},
            {"id": "s5", "type": "json_path_exists", "target": "data.missing"},
            {"id": "s6", "type": "json_path_not_exists", "target": "data.nullable"},
            {"id": "s7", "type": "json_path_contains", "target": "data.items.0.name", "expected": "zzz"},
            {"id": "s8", "type": "body_contains", "expected": "not-in-body"},
            {"id": "s9", "type": "header_exists", "target": "X-Missing"},
            {"id": "s10", "type": "header_equals", "target": "content-type", "expected": "text/plain"},
            {"id": "s11", "type": "content_type", "expected": "text/html"},
            {
                "id": "s12",
                "type": "json_schema",
                "expected": {"type": "object", "required": ["missingKey"]},
            },
            {"id": "ok", "type": "status_in", "expected": [200]},
        ],
    }
    data = await execute(engine, request, {"baseUrl": engine.base_url})
    assert data["ok"] is False
    assert data["error"] is None
    assert data["statusCode"] == 200
    by_id = {item["assertion"]["id"]: item for item in data["assertions"]}
    assert by_id["ok"]["passed"] is True
    for assertion_id in ("s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "s10", "s11", "s12"):
        item = by_id[assertion_id]
        assert item["passed"] is False, assertion_id
        assert item["message"], assertion_id
    assert "Expected status in [201, 202] but received 200" in by_id["s1"]["message"]
    assert by_id["s1"]["actual"] == 200
    assert by_id["s4"]["actual"] == 2
    assert "missingKey" in by_id["s12"]["message"]
    assert by_id["s5"]["actual"] is None
    assert by_id["s6"]["passed"] is False


async def test_default_success_without_assertions(engine) -> None:
    data = await execute(engine, {"url": "{{baseUrl}}/ok"}, {"baseUrl": engine.base_url})
    assert data["ok"] is True
    assert data["assertions"] == []
    assert data["statusCode"] == 200
    assert data["bodyText"] == "ok"
    assert data["name"] is None

    failing_status = await execute(
        engine, {"url": "{{baseUrl}}/status/503"}, {"baseUrl": engine.base_url}
    )
    assert failing_status["ok"] is False
    assert failing_status["error"] is None
    assert failing_status["statusCode"] == 503
    assert failing_status["bodyText"] == '{"error": "service unavailable"}'


async def test_redirect_not_followed_and_head_and_invalid_json_schema(engine) -> None:
    redirect = await execute(
        engine, {"url": "{{baseUrl}}/redirect"}, {"baseUrl": engine.base_url}
    )
    assert redirect["statusCode"] == 302
    assert redirect["ok"] is True  # no assertions, < 400
    assert redirect["headers"]["location"] == "/ok"

    head = await execute(engine, {"method": "HEAD", "url": "{{baseUrl}}/ok"}, {"baseUrl": engine.base_url})
    assert head["statusCode"] == 200
    assert head["bodyText"] == ""
    assert head["ok"] is True

    bad_schema = await execute(
        engine,
        {
            "url": "{{baseUrl}}/json",
            "assertions": [{"type": "json_schema", "expected": {"type": "not-a-real-type"}}],
        },
        {"baseUrl": engine.base_url},
    )
    assert bad_schema["ok"] is False
    assert "Invalid JSON Schema" in bad_schema["assertions"][0]["message"]

    no_json = await execute(
        engine,
        {
            "url": "{{baseUrl}}/text",
            "assertions": [{"type": "json_schema", "expected": {"type": "object"}}],
        },
        {"baseUrl": engine.base_url},
    )
    assert no_json["ok"] is False
    assert "not valid JSON" in no_json["assertions"][0]["message"]


# ---------------------------------------------------------------------------
# Auth
# ---------------------------------------------------------------------------


async def test_bearer_auth(engine) -> None:
    ok = await execute(
        engine,
        {
            "url": "{{baseUrl}}/auth/bearer",
            "auth": {"type": "bearer", "token": "{{token}}"},
            "assertions": [{"type": "status_in", "expected": [200]}],
        },
        {"baseUrl": engine.base_url, "token": "secret-token"},
    )
    assert ok["ok"] is True
    assert ok["statusCode"] == 200

    wrong = await execute(
        engine,
        {"url": "{{baseUrl}}/auth/bearer", "auth": {"type": "bearer", "token": "wrong"}},
        {"baseUrl": engine.base_url},
    )
    assert wrong["statusCode"] == 401
    assert wrong["ok"] is False


async def test_basic_auth(engine) -> None:
    ok = await execute(
        engine,
        {
            "url": "{{baseUrl}}/auth/basic",
            "auth": {"type": "basic", "username": "alice", "password": "{{pw}}"},
        },
        {"baseUrl": engine.base_url, "pw": "secret"},
    )
    assert ok["ok"] is True
    assert ok["statusCode"] == 200

    wrong = await execute(
        engine,
        {
            "url": "{{baseUrl}}/auth/basic",
            "auth": {"type": "basic", "username": "alice", "password": "nope"},
        },
        {"baseUrl": engine.base_url},
    )
    assert wrong["statusCode"] == 401
    echo = await execute(
        engine,
        {
            "url": "{{baseUrl}}/echo",
            "auth": {"type": "basic", "username": "alice", "password": "secret"},
        },
        {"baseUrl": engine.base_url},
    )
    # Basic auth must be sent as a real Authorization header (not manually duplicated).
    auth_header = echo["bodyText"]
    assert '"authorization": "Basic ' in auth_header


async def test_api_key_auth_header_and_query(engine) -> None:
    header_ok = await execute(
        engine,
        {
            "url": "{{baseUrl}}/auth/header-key",
            "auth": {"type": "api_key", "apiKeyName": "X-API-Key", "apiKeyIn": "header", "apiKeyValue": "key-123"},
            "assertions": [{"type": "status_in", "expected": [200]}],
        },
        {"baseUrl": engine.base_url},
    )
    assert header_ok["ok"] is True

    header_wrong = await execute(
        engine,
        {
            "url": "{{baseUrl}}/auth/header-key",
            "auth": {"type": "api_key", "apiKeyName": "X-API-Key", "apiKeyIn": "header", "apiKeyValue": "nope"},
        },
        {"baseUrl": engine.base_url},
    )
    assert header_wrong["statusCode"] == 401
    assert header_wrong["ok"] is False

    query_ok = await execute(
        engine,
        {
            "url": "{{baseUrl}}/auth/query-key",
            "auth": {"type": "api_key", "apiKeyName": "api_key", "apiKeyIn": "query", "apiKeyValue": "key-123"},
            "assertions": [{"type": "status_in", "expected": [200]}],
        },
        {"baseUrl": engine.base_url},
    )
    assert query_ok["ok"] is True
    # The api key must not leak into the redacted URL.
    assert "key-123" not in query_ok["url"]
    assert "api_key=REDACTED" in query_ok["url"]

    query_wrong = await execute(
        engine,
        {
            "url": "{{baseUrl}}/auth/query-key",
            "auth": {"type": "api_key", "apiKeyName": "api_key", "apiKeyIn": "query", "apiKeyValue": "bad"},
        },
        {"baseUrl": engine.base_url},
    )
    assert query_wrong["statusCode"] == 401


# ---------------------------------------------------------------------------
# Bodies, query params, headers, variables
# ---------------------------------------------------------------------------


async def test_body_types_json_raw_form(engine) -> None:
    variables = {"baseUrl": engine.base_url}

    json_resp = await execute(
        engine,
        {
            "method": "POST",
            "url": "{{baseUrl}}/echo",
            "bodyType": "json",
            "body": '{"name": "Ada", "n": 2}',
            "assertions": [
                {"type": "json_path_equals", "target": "method", "expected": "POST"},
                {"type": "json_path_equals", "target": "body", "expected": '{"name": "Ada", "n": 2}'},
                {"type": "json_path_contains", "target": "contentType", "expected": "application/json"},
            ],
        },
        variables,
    )
    assert json_resp["ok"] is True, json_resp

    json_empty = await execute(
        engine,
        {"method": "POST", "url": "{{baseUrl}}/echo", "bodyType": "json", "body": ""},
        variables,
    )
    echo_empty = __import__("json").loads(json_empty["bodyText"])
    assert echo_empty["body"] == ""
    assert echo_empty["contentType"] is None

    raw_resp = await execute(
        engine,
        {
            "method": "PUT",
            "url": "{{baseUrl}}/echo",
            "bodyType": "raw",
            "body": "raw text body",
            "headers": [{"key": "Content-Type", "value": "text/plain"}],
        },
        variables,
    )
    echo_raw = __import__("json").loads(raw_resp["bodyText"])
    assert echo_raw["method"] == "PUT"
    assert echo_raw["body"] == "raw text body"
    assert echo_raw["contentType"] == "text/plain"

    form_raw = await execute(
        engine,
        {
            "method": "POST",
            "url": "{{baseUrl}}/echo",
            "bodyType": "form",
            "body": "a=1&b=two&b=three",
        },
        variables,
    )
    echo_form = __import__("json").loads(form_raw["bodyText"])
    assert echo_form["contentType"] == "application/x-www-form-urlencoded"
    assert echo_form["body"] == "a=1&b=two&b=three"

    form_json = await execute(
        engine,
        {
            "method": "POST",
            "url": "{{baseUrl}}/echo",
            "bodyType": "form",
            "body": '{"x": "y", "z": 2}',
        },
        variables,
    )
    echo_form_json = __import__("json").loads(form_json["bodyText"])
    assert echo_form_json["contentType"] == "application/x-www-form-urlencoded"
    assert echo_form_json["body"] == "x=y&z=2"

    for invalid in ("not-a-form", "[1,2]", '{"a":1'):
        bad = await engine.client.post(
            "/api-testing/execute",
            json={
                "request": {
                    "method": "POST",
                    "url": "{{baseUrl}}/echo",
                    "bodyType": "form",
                    "body": invalid,
                },
                "variables": variables,
            },
        )
        assert bad.status_code == 400, (invalid, bad.text)
        assert bad.json()["code"] == "VALIDATION_FAILED"

    bad_json = await engine.client.post(
        "/api-testing/execute",
        json={
            "request": {
                "method": "POST",
                "url": "{{baseUrl}}/echo",
                "bodyType": "json",
                "body": "{bad json",
            },
            "variables": variables,
        },
    )
    assert bad_json.status_code == 400
    assert bad_json.json()["code"] == "VALIDATION_FAILED"


async def test_query_params_headers_and_variable_substitution(engine) -> None:
    request = {
        "method": "POST",
        "url": "{{ baseUrl }}/echo?existing=yes",
        "headers": [
            {"key": "X-{{headerName}}", "value": "{{headerValue}}", "enabled": True},
            {"key": "X-Ignored", "value": "no", "enabled": False},
        ],
        "queryParams": [
            {"key": "q{{n}}", "value": "{{qv}}", "enabled": True},
            {"key": "ignored", "value": "x", "enabled": False},
        ],
        "bodyType": "raw",
        "body": "value={{qv}}",
        "auth": {"type": "bearer", "token": "{{tok}}"},
    }
    data = await execute(
        engine,
        request,
        {
            "baseUrl": engine.base_url,
            "headerName": "Custom",
            "headerValue": "header-val",
            "n": "1",
            "qv": "hello world",
            "tok": "tok-123",
        },
    )
    assert data["ok"] is True
    echo = __import__("json").loads(data["bodyText"])
    assert echo["headers"]["x-custom"] == "header-val"
    assert "x-ignored" not in echo["headers"]
    assert echo["headers"]["authorization"] == "Bearer tok-123"
    assert echo["query"]["existing"] == ["yes"]
    assert echo["query"]["q1"] == ["hello world"]
    assert "ignored" not in echo["query"]
    assert echo["body"] == "value=hello world"
    assert "header-val" not in data["url"]  # url does not include headers


@pytest.mark.parametrize(
    "spec_patch, variable",
    [
        ({"url": "{{baseUrl}}/{{missingPath}}"}, "missingPath"),
        ({"url": "{{baseUrl}}/echo", "headers": [{"key": "X-A", "value": "{{missingHeader}}"}]}, "missingHeader"),
        ({"url": "{{baseUrl}}/echo", "bodyType": "raw", "body": "{{missingBody}}"}, "missingBody"),
        ({"url": "{{baseUrl}}/echo", "queryParams": [{"key": "q", "value": "{{missingQuery}}"}]}, "missingQuery"),
        ({"url": "{{baseUrl}}/echo", "auth": {"type": "bearer", "token": "{{missingToken}}"}}, "missingToken"),
    ],
)
async def test_unresolved_variables_return_400(engine, spec_patch, variable) -> None:
    request = {"method": "GET", **spec_patch}
    response = await engine.client.post(
        "/api-testing/execute",
        json={"request": request, "variables": {"baseUrl": engine.base_url}},
    )
    assert response.status_code == 400, response.text
    payload = response.json()
    assert payload["code"] == "VALIDATION_FAILED"
    assert variable in payload["message"]
    assert payload["details"]["variable"] == variable


@pytest.mark.parametrize(
    "url",
    [
        "file:///etc/passwd",
        "gopher://127.0.0.1:70/_test",
        "ftp://example.com/file",
        "javascript:alert(1)",
        "not a url",
        "{{baseUrl}}",  # resolves to an http URL without path but that's valid; replaced below
    ],
)
async def test_invalid_scheme_returns_400(engine, url) -> None:
    if url == "{{baseUrl}}":
        url = "data:text/plain,hello"
    response = await engine.client.post(
        "/api-testing/execute",
        json={"request": {"url": url}, "variables": {"baseUrl": "file:///etc/passwd"}},
    )
    assert response.status_code == 400, response.text
    assert response.json()["code"] == "VALIDATION_FAILED"


async def test_invalid_scheme_after_substitution(engine) -> None:
    response = await engine.client.post(
        "/api-testing/execute",
        json={
            "request": {"url": "{{scheme}}:///etc/passwd"},
            "variables": {"scheme": "file"},
        },
    )
    assert response.status_code == 400
    assert response.json()["code"] == "VALIDATION_FAILED"


# ---------------------------------------------------------------------------
# Timeouts, network errors, truncation, redaction
# ---------------------------------------------------------------------------


async def test_slow_response_times_out(engine) -> None:
    data = await execute(
        engine,
        {
            "url": "{{baseUrl}}/slow",
            "assertions": [{"type": "status_in", "expected": [200]}],
        },
        {"baseUrl": engine.base_url},
        timeout_ms=100,  # clamped to 500ms, /slow takes 1.5s
    )
    assert data["ok"] is False
    assert data["statusCode"] is None
    assert data["statusText"] == ""
    assert data["headers"] == {}
    assert data["bodyText"] == ""
    assert data["bodySizeBytes"] == 0
    assert data["responseTimeMs"] is None
    assert data["error"] and "timed out after 500ms" in data["error"]
    assert data["assertions"][0]["passed"] is False
    assert isinstance(data["durationMs"], int) and 400 <= data["durationMs"] < 1400


async def test_network_error_returns_ok_false_not_500(engine) -> None:
    port = closed_port()
    data = await execute(
        engine,
        {
            "url": f"http://127.0.0.1:{port}/unreachable?token=topsecret",
            "assertions": [{"type": "status_in", "expected": [200]}],
        },
        timeout_ms=3000,
    )
    assert data["ok"] is False
    assert data["statusCode"] is None
    assert data["error"]
    assert "topsecret" not in data["error"]
    assert "REDACTED" in data["url"] or "REDACTED" in data["error"]
    assert "topsecret" not in data["url"]
    assert data["assertions"][0]["passed"] is False
    assert data["assertions"][0]["actual"] is None
    assert data["headers"] == {}
    assert data["responseTimeMs"] is None
    assert isinstance(data["durationMs"], int)


async def test_large_response_is_truncated(engine) -> None:
    data = await execute(
        engine,
        {
            "url": "{{baseUrl}}/large",
            "assertions": [
                {"type": "status_in", "expected": [200]},
                {"type": "json_path_exists", "target": "data"},
            ],
        },
        {"baseUrl": engine.base_url},
    )
    assert data["ok"] is False  # JSON body is truncated so JSON assertions fail
    assert data["statusCode"] == 200
    assert data["bodyTruncated"] is True
    assert len(data["bodyText"].encode("utf-8")) == 256 * 1024
    assert data["bodySizeBytes"] >= 400_000  # full Content-Length reported
    assert data["assertions"][0]["passed"] is True
    json_assertion = data["assertions"][1]
    assert json_assertion["passed"] is False
    assert "truncated" in json_assertion["message"].lower() or "not valid JSON" in json_assertion["message"]


async def test_url_redaction_in_response_and_not_request(engine) -> None:
    url = "{{baseUrl}}/echo?token=supersecret&access_token=accvalue&api_key=keyvalue&keep=1&secret=svalue&sig=sgvalue&signature=ssvalue&password=pvalue&auth=avalue&key=kvalue"
    data = await execute(
        engine, {"url": url, "name": "redact"}, {"baseUrl": engine.base_url}
    )
    assert data["ok"] is True
    for secret in (
        "supersecret",
        "accvalue",
        "keyvalue",
        "svalue",
        "sgvalue",
        "ssvalue",
        "pvalue",
        "avalue",
        "kvalue",
    ):
        assert f"={secret}" not in data["url"], (secret, data["url"])
    assert "token=REDACTED" in data["url"]
    assert "keep=1" in data["url"]

    # The actual request must carry the real values.
    echo = __import__("json").loads(data["bodyText"])
    assert echo["query"]["token"] == ["supersecret"]
    assert echo["query"]["keep"] == ["1"]

    # Userinfo is stripped from the reported URL.
    server = engine.base_url.removeprefix("http://")
    userinfo_url = f"http://alice:password123@{server}/echo?keep=2"
    data2 = await execute(engine, {"url": userinfo_url})
    assert "alice" not in data2["url"]
    assert "password123" not in data2["url"]
    assert data2["url"].startswith(f"http://{server}/echo")
    assert "keep=2" in data2["url"]


async def test_request_validation_errors_use_engine_shape(engine) -> None:
    response = await engine.client.post(
        "/api-testing/execute", json={"request": {"method": "TRACE", "url": "http://x"}}
    )
    assert response.status_code == 422
    assert response.json()["code"] == "VALIDATION_FAILED"

    response = await engine.client.post("/api-testing/execute", json={})
    assert response.status_code == 422
    assert response.json()["code"] == "VALIDATION_FAILED"

    response = await engine.client.post(
        "/api-testing/execute",
        json={"request": {"url": "http://x", "bodyType": "xml"}},
    )
    assert response.status_code == 422
    assert response.json()["code"] == "VALIDATION_FAILED"
