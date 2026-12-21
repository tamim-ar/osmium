"""API job and API collection job tests."""

from __future__ import annotations

import asyncio
import json
import socket

import pytest


def _closed_port() -> int:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


async def _submit_job(engine, payload: dict) -> dict:
    response = await engine.client.post("/jobs", json=payload)
    assert response.status_code == 202, response.text
    return response.json()


# ---------------------------------------------------------------------------
# API jobs
# ---------------------------------------------------------------------------


async def test_api_job_success_with_artifacts_and_redaction(engine, wait_job) -> None:
    url = f"{engine.base_url}/json?token=supersecret&keep=1"
    created = await _submit_job(
        engine,
        {
            "kind": "api",
            "name": "JSON api job",
            "timeoutSeconds": 30,
            "config": {
                "name": "fetch json",
                "method": "get",
                "url": url,
                "headers": [{"key": "X-Trace", "value": "abc"}, {"key": "X-Off", "value": "no", "enabled": False}],
                "queryParams": [{"key": "extra", "value": "2"}],
                "assertions": [
                    {"type": "status_in", "expected": [200]},
                    {"type": "json_path_equals", "target": "data.count", "expected": 2},
                    {"type": "json_path_exists", "target": "data.nullable"},
                ],
            },
        },
    )
    job_id = created["id"]
    assert job_id.startswith("job_")
    assert created["status"] in ("running", "succeeded")
    assert created["createdAt"].endswith("Z")
    assert created["timeoutSeconds"] == 30
    assert created["summary"] is None
    assert created["error"] is None

    job = await wait_job(engine.client, job_id)
    assert job["status"] == "succeeded", job
    assert job["exitCode"] is None
    assert job["error"] is None
    assert job["startedAt"].endswith("Z") and job["finishedAt"].endswith("Z")
    assert isinstance(job["durationMs"], int) and job["durationMs"] >= 0
    assert job["isolationRequested"] == "auto"
    assert job["isolationUsed"] == "local_process"
    assert job["queuePosition"] is None
    assert job["logBytes"] > 0
    assert job["stdoutTruncated"] is False

    summary = job["summary"]
    assert summary["total"] == 1
    assert summary["passed"] == 1
    assert summary["failed"] == 0
    assert summary["statusCode"] == 200
    assert summary["url"] == f"{engine.base_url}/json?token=REDACTED&keep=1&extra=2"
    assert summary["message"] == "3/3 assertions passed"
    assert summary["extra"]["assertionsPassed"] == 3
    assert summary["extra"]["assertionsFailed"] == 0
    assert summary["extra"]["method"] == "GET"
    assert summary["responseTimeMs"] is not None
    names = [c["name"] for c in summary["checks"]]
    assert names == ["status_in", "json_path_equals data.count", "json_path_exists data.nullable"]
    assert all(c["ok"] is True for c in summary["checks"])
    assert all(c["detail"] for c in summary["checks"])
    assert summary["checks"][0]["detail"] == "Status 200 is in [200]"

    artifacts = job["artifacts"]
    assert len(artifacts) == 1
    artifact = artifacts[0]
    assert artifact["name"] == "result.json"
    assert artifact["kind"] == "json"
    assert artifact["contentType"] == "application/json"
    assert artifact["size"] > 0

    listing = await engine.client.get(f"/jobs/{job_id}/artifacts")
    assert listing.status_code == 200
    assert listing.json()["artifacts"] == artifacts

    download = await engine.client.get(f"/jobs/{job_id}/artifacts/result.json")
    assert download.status_code == 200
    assert download.headers["content-type"].startswith("application/json")
    result = download.json()
    assert result["ok"] is True
    assert result["name"] == "fetch json"
    assert result["method"] == "GET"
    assert result["url"] == summary["url"]
    assert "supersecret" not in result["url"]
    assert result["statusCode"] == 200
    assert result["statusText"] == "OK"
    assert result["headers"]["content-type"].startswith("application/json")
    assert json.loads(result["bodyText"])["data"]["count"] == 2
    assert result["bodyTruncated"] is False
    assert result["bodySizeBytes"] > 0
    assert result["contentType"].startswith("application/json")
    assert result["responseTimeMs"] is not None
    assert len(result["assertions"]) == 3
    assert result["error"] is None
    assert result["executedAt"].endswith("Z")
    assert result["durationMs"] >= 0

    logs = (await engine.client.get(f"/jobs/{job_id}/logs")).json()
    text = logs["content"]
    assert "job created" in text
    assert "Job execution started" in text
    assert "API GET" in text
    assert "supersecret" not in text
    assert "token=REDACTED" in text
    assert "job finished status=succeeded" in text
    assert logs["truncated"] is False
    assert logs["totalBytes"] == job["logBytes"]


async def test_api_job_failing_assertions(engine, wait_job) -> None:
    created = await _submit_job(
        engine,
        {
            "kind": "api",
            "name": "failing assertions",
            "config": {
                "url": f"{engine.base_url}/json",
                "assertions": [
                    {"type": "status_in", "expected": [200]},
                    {"type": "json_path_equals", "target": "data.count", "expected": 99},
                    {"type": "json_path_contains", "target": "data.items.0.name", "expected": "zzz"},
                ],
            },
        },
    )
    job = await wait_job(engine.client, created["id"])
    assert job["status"] == "failed"
    assert job["error"] == "2 of 3 assertions failed"
    assert job["exitCode"] is None
    summary = job["summary"]
    assert summary["total"] == 1
    assert summary["passed"] == 0
    assert summary["failed"] == 1
    assert summary["statusCode"] == 200
    assert summary["message"] == "1/3 assertions passed"
    assert summary["extra"]["assertionsPassed"] == 1
    assert summary["extra"]["assertionsFailed"] == 2
    checks = summary["checks"]
    assert [c["name"] for c in checks] == [
        "status_in",
        "json_path_equals data.count",
        "json_path_contains data.items.0.name",
    ]
    assert [c["ok"] for c in checks] == [True, False, False]
    assert "expected 99 but got 2" in checks[1]["detail"]
    assert [a["name"] for a in job["artifacts"]] == ["result.json"]
    result = (await engine.client.get(f"/jobs/{created['id']}/artifacts/result.json")).json()
    assert result["ok"] is False


async def test_api_job_http_error_without_assertions(engine, wait_job) -> None:
    created = await _submit_job(
        engine,
        {
            "kind": "api",
            "name": "503",
            "config": {"url": f"{engine.base_url}/status/503"},
        },
    )
    job = await wait_job(engine.client, created["id"])
    assert job["status"] == "failed"
    assert job["error"] == "HTTP 503 was not successful"
    assert job["summary"]["statusCode"] == 503
    assert job["summary"]["failed"] == 1
    assert job["summary"]["checks"] == []
    assert job["summary"]["extra"]["assertionsPassed"] == 0
    assert job["summary"]["extra"]["assertionsFailed"] == 0


async def test_api_job_network_error(engine, wait_job) -> None:
    port = _closed_port()
    created = await _submit_job(
        engine,
        {
            "kind": "api",
            "name": "unreachable",
            "config": {
                "url": f"http://127.0.0.1:{port}/x?token=topsecret",
                "assertions": [{"type": "status_in", "expected": [200]}],
            },
        },
    )
    job = await wait_job(engine.client, created["id"])
    assert job["status"] == "failed"
    assert job["error"]
    assert "topsecret" not in job["error"]
    summary = job["summary"]
    assert summary["failed"] == 1
    assert "topsecret" not in summary["url"]
    assert summary["checks"][0]["ok"] is False
    result = (await engine.client.get(f"/jobs/{created['id']}/artifacts/result.json")).json()
    assert result["ok"] is False
    assert result["statusCode"] is None
    assert result["error"]
    assert "topsecret" not in result["error"]


async def test_api_job_slow_request_times_out_at_timeout_cap(engine, wait_job) -> None:
    created = await _submit_job(
        engine,
        {
            "kind": "api",
            "name": "slow",
            "config": {"url": f"{engine.base_url}/slow", "timeoutMs": 100},
        },
    )
    job = await wait_job(engine.client, created["id"])
    assert job["status"] == "failed"
    assert "timed out after 500ms" in job["error"]
    assert job["summary"]["checks"] == []


@pytest.mark.parametrize(
    "config, expected_fragment",
    [
        ({"url": "{{baseUrl}}/json"}, "Unresolved variable"),
        ({"url": "{{baseUrl}}/json", "headers": [{"key": "X", "value": "{{foo}}"}]}, "Unresolved variable"),
        ({"url": "{{baseUrl}}/json", "auth": {"type": "bearer", "token": "{{token}}"}}, "Unresolved variable"),
        ({"url": "file:///etc/passwd"}, "http or https"),
        ({"url": "not a url"}, "whitespace"),
        ({"url": "http://example.com", "bodyType": "json", "body": "{bad"}, "not valid JSON"),
        ({"url": "http://example.com", "bodyType": "form", "body": "not-a-form"}, "Form body"),
        ({"url": "http://example.com", "method": "TRACE"}, "valid"),
    ],
)
async def test_api_job_invalid_config_rejected_at_submit(engine, config, expected_fragment) -> None:
    payload = {
        "kind": "api",
        "name": "bad api job",
        "config": config,
    }
    response = await engine.client.post("/jobs", json=payload)
    assert response.status_code == 422, response.text
    body = response.json()
    assert body["code"] == "VALIDATION_FAILED"
    assert expected_fragment.lower() in body["message"].lower(), body
    jobs = (await engine.client.get("/jobs")).json()["jobs"]
    assert jobs == []


async def test_api_job_validation_rejects_bad_method(engine) -> None:
    response = await engine.client.post(
        "/jobs",
        json={"kind": "api", "name": "bad", "config": {"url": "http://example.com", "method": "TRACE"}},
    )
    assert response.status_code == 422
    assert response.json()["code"] == "VALIDATION_FAILED"


async def test_api_job_docker_isolation_requested_runs_local_with_warning(
    engine, wait_job
) -> None:
    created = await _submit_job(
        engine,
        {
            "kind": "api",
            "name": "api docker request",
            "isolation": "docker",
            "config": {"url": f"{engine.base_url}/ok"},
        },
    )
    job = await wait_job(engine.client, created["id"])
    assert job["status"] == "succeeded"
    assert job["isolationRequested"] == "docker"
    assert job["isolationUsed"] == "local_process"
    logs = (await engine.client.get(f"/jobs/{created['id']}/logs")).json()["content"]
    assert "WARNING: docker isolation is not available for api jobs — running as local process" in logs


# ---------------------------------------------------------------------------
# API collection jobs
# ---------------------------------------------------------------------------


def _collection_requests(engine) -> list[dict]:
    return [
        {
            "name": "get ok",
            "method": "GET",
            "url": f"{engine.base_url}/ok",
            "assertions": [{"type": "status_in", "expected": [200]}],
        },
        {
            "name": "get json",
            "method": "GET",
            "url": f"{engine.base_url}/json",
            "assertions": [
                {"type": "status_in", "expected": [200]},
                {"type": "json_path_equals", "target": "data.count", "expected": 2},
            ],
        },
        {
            "name": "get text",
            "method": "GET",
            "url": f"{engine.base_url}/text",
            "assertions": [{"type": "body_contains", "expected": "plain text"}],
        },
    ]


async def test_api_collection_all_pass(engine, wait_job) -> None:
    created = await _submit_job(
        engine,
        {
            "kind": "api_collection",
            "name": "collection ok",
            "config": {"requests": _collection_requests(engine)},
            "timeoutSeconds": 30,
        },
    )
    job = await wait_job(engine.client, created["id"])
    assert job["status"] == "succeeded", job
    assert job["error"] is None
    summary = job["summary"]
    assert summary["total"] == 3
    assert summary["passed"] == 3
    assert summary["failed"] == 0
    assert summary["message"] == "3/3 requests passed"
    assert summary["extra"]["executed"] == 3
    assert summary["extra"]["stopOnFailure"] is False
    assert [c["name"] for c in summary["checks"]] == ["get ok", "get json", "get text"]
    assert all(c["ok"] for c in summary["checks"])
    for check in summary["checks"]:
        assert check["detail"].startswith("HTTP ")
        assert "·" in check["detail"]
        assert "assertions " in check["detail"]
    assert summary["checks"][0]["detail"].endswith("assertions 1/1")
    assert summary["checks"][1]["detail"].endswith("assertions 2/2")
    entries = summary["extra"]["requests"]
    assert [e["name"] for e in entries] == ["get ok", "get json", "get text"]
    assert all(e["ok"] is True for e in entries)
    assert entries[0]["statusCode"] == 200
    assert entries[0]["assertionsPassed"] == 1
    assert entries[0]["assertionsFailed"] == 0
    assert entries[0]["error"] is None
    assert isinstance(entries[0]["responseTimeMs"], int)

    assert [a["name"] for a in job["artifacts"]] == ["collection-report.json"]
    report = (await engine.client.get(f"/jobs/{created['id']}/artifacts/collection-report.json")).json()
    assert isinstance(report, list) and len(report) == 3
    assert report[0]["name"] == "get ok"
    assert report[1]["statusCode"] == 200
    assert json.loads(report[1]["bodyText"])["status"] == "ok"
    assert report[2]["bodyText"] == "Hello plain text world"

    logs = (await engine.client.get(f"/jobs/{created['id']}/logs")).json()["content"]
    assert "[1/3] GET" in logs
    assert "[2/3] GET" in logs
    assert "[3/3] GET" in logs


async def test_api_collection_with_failure_and_stop_on_failure(engine, wait_job) -> None:
    requests = [
        {
            "name": "fails",
            "url": f"{engine.base_url}/status/503",
            "assertions": [{"type": "status_in", "expected": [200]}],
        },
        {
            "name": "never runs",
            "url": f"{engine.base_url}/counter",
        },
        {
            "name": "also never runs",
            "url": f"{engine.base_url}/ok",
        },
    ]
    created = await _submit_job(
        engine,
        {
            "kind": "api_collection",
            "name": "stop on failure",
            "config": {"requests": requests, "stopOnFailure": True},
        },
    )
    job = await wait_job(engine.client, created["id"])
    assert job["status"] == "failed"
    assert job["error"] == "3 of 3 requests failed"
    summary = job["summary"]
    assert summary["total"] == 3
    assert summary["passed"] == 0
    assert summary["failed"] == 3
    assert summary["message"] == "0/3 requests passed"
    assert summary["extra"]["executed"] == 1
    assert summary["extra"]["stopOnFailure"] is True
    checks = summary["checks"]
    assert [c["name"] for c in checks] == ["fails", "never runs", "also never runs"]
    assert [c["ok"] for c in checks] == [False, False, False]
    assert checks[0]["detail"].startswith("HTTP 503")
    assert checks[0]["detail"].endswith("assertions 0/1")
    assert checks[1]["detail"] == "Not executed (stopOnFailure)"
    assert checks[2]["detail"] == "Not executed (stopOnFailure)"

    entries = summary["extra"]["requests"]
    assert entries[0]["statusCode"] == 503
    assert entries[0]["assertionsFailed"] == 1
    assert entries[1]["error"] == "not_executed"
    assert entries[1]["statusCode"] is None
    assert entries[1]["ok"] is False
    assert entries[2]["error"] == "not_executed"

    # The counter endpoint must never have been hit.
    assert engine.http.server.counter == 0

    report = (await engine.client.get(f"/jobs/{created['id']}/artifacts/collection-report.json")).json()
    assert len(report) == 1
    assert report[0]["name"] == "fails"
    assert report[0]["statusCode"] == 503


async def test_api_collection_without_stop_on_failure_continues(engine, wait_job) -> None:
    requests = [
        {"name": "fails", "url": f"{engine.base_url}/status/503"},
        {"name": "passes", "url": f"{engine.base_url}/ok"},
        {"name": "network error", "url": f"http://127.0.0.1:{_closed_port()}/nope"},
    ]
    created = await _submit_job(
        engine,
        {
            "kind": "api_collection",
            "name": "continue on failure",
            "config": {"requests": requests, "stopOnFailure": False},
        },
    )
    job = await wait_job(engine.client, created["id"])
    assert job["status"] == "failed"
    assert job["error"] == "2 of 3 requests failed"
    summary = job["summary"]
    assert summary["total"] == 3
    assert summary["passed"] == 1
    assert summary["failed"] == 2
    checks = summary["checks"]
    assert [c["ok"] for c in checks] == [False, True, False]
    assert checks[1]["detail"].startswith("HTTP 200")
    assert checks[2]["detail"]  # network error detail
    entries = summary["extra"]["requests"]
    assert entries[0]["statusCode"] == 503
    assert entries[1]["ok"] is True
    assert entries[2]["statusCode"] is None and entries[2]["error"]
    report = (await engine.client.get(f"/jobs/{created['id']}/artifacts/collection-report.json")).json()
    assert [item["ok"] for item in report] == [False, True, False]


async def test_api_collection_empty_requests(engine, wait_job) -> None:
    created = await _submit_job(
        engine,
        {"kind": "api_collection", "name": "empty", "config": {"requests": []}},
    )
    job = await wait_job(engine.client, created["id"])
    assert job["status"] == "succeeded"
    assert job["summary"]["total"] == 0
    assert job["summary"]["passed"] == 0
    assert job["summary"]["failed"] == 0
    assert job["summary"]["message"] == "0/0 requests passed"
    assert job["summary"]["extra"]["executed"] == 0
    report = (await engine.client.get(f"/jobs/{created['id']}/artifacts/collection-report.json")).json()
    assert report == []


async def test_api_collection_invalid_request_rejected_at_submit(engine) -> None:
    response = await engine.client.post(
        "/jobs",
        json={
            "kind": "api_collection",
            "name": "bad collection",
            "config": {
                "requests": [
                    {"url": "http://example.com"},
                    {"name": "broken", "url": "{{baseUrl}}/x"},
                ]
            },
        },
    )
    assert response.status_code == 422, response.text
    payload = response.json()
    assert payload["code"] == "VALIDATION_FAILED"
    assert "requests[1]" in payload["message"]

    bad_form = await engine.client.post(
        "/jobs",
        json={
            "kind": "api_collection",
            "name": "bad form",
            "config": {"requests": [{"url": "http://example.com", "bodyType": "form", "body": "nope"}]},
        },
    )
    assert bad_form.status_code == 422
    assert bad_form.json()["code"] == "VALIDATION_FAILED"


async def test_api_collection_can_be_cancelled_mid_request(engine, wait_job) -> None:
    requests = [
        {"name": "slow one", "url": f"{engine.base_url}/slow"},
        {"name": "slow two", "url": f"{engine.base_url}/slow"},
        {"name": "fast", "url": f"{engine.base_url}/ok"},
    ]
    created = await _submit_job(
        engine,
        {
            "kind": "api_collection",
            "name": "cancel collection",
            "timeoutSeconds": 30,
            "config": {"requests": requests, "stopOnFailure": False},
        },
    )
    job_id = created["id"]
    await wait_job(engine.client, job_id, until={"running"})
    await asyncio.sleep(0.2)
    cancelled = await engine.client.post(f"/jobs/{job_id}/cancel")
    assert cancelled.status_code == 200, cancelled.text
    body = cancelled.json()
    assert body["ok"] is True
    job = body["job"]
    assert job["status"] == "cancelled"
    assert job["error"] == "Job cancelled"
    summary = job["summary"]
    assert summary is not None
    assert summary["total"] == 3
    assert summary["passed"] == 0
    assert summary["failed"] == 3
    assert [c["ok"] for c in summary["checks"]] == [False, False, False]
    assert summary["checks"][0]["detail"] == "Cancelled during request execution"
    assert summary["checks"][1]["detail"] == "Cancelled before execution"
    assert summary["checks"][2]["detail"] == "Cancelled before execution"
    assert summary["extra"]["executed"] == 0
    assert [e["error"] for e in summary["extra"]["requests"]] == ["cancelled", "cancelled", "cancelled"]
    assert [a["name"] for a in job["artifacts"]] == ["collection-report.json"]
    report = (await engine.client.get(f"/jobs/{job_id}/artifacts/collection-report.json")).json()
    assert report == []
    logs = (await engine.client.get(f"/jobs/{job_id}/logs")).json()["content"]
    assert "Cancellation requested" in logs
    assert "job finished status=cancelled" in logs
