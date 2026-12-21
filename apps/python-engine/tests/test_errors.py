"""Error shape tests: 404, 405, validation errors, domain errors."""

from __future__ import annotations


def _assert_error_shape(payload: dict, *, code: str | None = None) -> None:
    assert set(payload.keys()) <= {"code", "message", "details"}
    assert {"code", "message"} <= set(payload.keys())
    assert isinstance(payload["code"], str) and payload["code"]
    assert isinstance(payload["message"], str) and payload["message"]
    assert "detail" not in payload
    if code is not None:
        assert payload["code"] == code


async def test_unknown_route_returns_error_shape(engine) -> None:
    response = await engine.client.get("/does-not-exist")
    assert response.status_code == 404
    _assert_error_shape(response.json(), code="NOT_FOUND")


async def test_method_not_allowed_returns_error_shape(engine) -> None:
    response = await engine.client.delete("/health")
    assert response.status_code == 405
    _assert_error_shape(response.json(), code="METHOD_NOT_ALLOWED")


async def test_validation_error_uses_engine_shape(engine) -> None:
    response = await engine.client.post("/jobs", json={"kind": "api", "name": "x", "timeoutSeconds": "abc"})
    assert response.status_code == 422
    payload = response.json()
    _assert_error_shape(payload, code="VALIDATION_FAILED")
    assert isinstance(payload["details"], list) and payload["details"]
    locs = [".".join(item["loc"]) for item in payload["details"]]
    assert any("timeoutSeconds" in loc for loc in locs), locs


async def test_invalid_json_body_returns_validation_shape(engine) -> None:
    response = await engine.client.post(
        "/jobs", content=b"{not json", headers={"Content-Type": "application/json"}
    )
    assert response.status_code == 422
    _assert_error_shape(response.json(), code="VALIDATION_FAILED")


async def test_unknown_job_kind_and_bad_timeout(engine) -> None:
    unknown = await engine.client.post("/jobs", json={"kind": "teleport", "name": "x", "config": {}})
    assert unknown.status_code == 422
    _assert_error_shape(unknown.json(), code="VALIDATION_FAILED")

    too_short = await engine.client.post(
        "/jobs", json={"kind": "api", "name": "x", "timeoutSeconds": 4, "config": {"url": "http://x"}}
    )
    assert too_short.status_code == 422
    _assert_error_shape(too_short.json(), code="VALIDATION_FAILED")

    too_long = await engine.client.post(
        "/jobs", json={"kind": "api", "name": "x", "timeoutSeconds": 1801, "config": {"url": "http://x"}}
    )
    assert too_long.status_code == 422
    _assert_error_shape(too_long.json(), code="VALIDATION_FAILED")

    empty_name = await engine.client.post(
        "/jobs", json={"kind": "api", "name": "", "config": {"url": "http://x"}}
    )
    assert empty_name.status_code == 422
    _assert_error_shape(empty_name.json(), code="VALIDATION_FAILED")


async def test_missing_job_returns_job_not_found(engine) -> None:
    response = await engine.client.get("/jobs/job_0000000000000000")
    assert response.status_code == 404
    _assert_error_shape(response.json(), code="JOB_NOT_FOUND")

    response = await engine.client.get("/jobs/job_missing/logs")
    assert response.status_code == 404
    _assert_error_shape(response.json(), code="JOB_NOT_FOUND")

    response = await engine.client.post("/jobs/job_missing/cancel")
    assert response.status_code == 404
    _assert_error_shape(response.json(), code="JOB_NOT_FOUND")

    response = await engine.client.get("/jobs/job_missing/artifacts")
    assert response.status_code == 404
    _assert_error_shape(response.json(), code="JOB_NOT_FOUND")
