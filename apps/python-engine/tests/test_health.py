"""Health endpoint and capability shape tests."""

from __future__ import annotations

import time
from datetime import datetime, timezone

import pytest


def _parse_iso(value: str) -> datetime:
    assert value.endswith("Z"), value
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


async def test_health_shape(engine) -> None:
    response = await engine.client.get("/health")
    assert response.status_code == 200
    data = response.json()

    assert set(data.keys()) == {
        "status",
        "service",
        "version",
        "time",
        "uptimeSeconds",
        "capabilities",
        "activeJobs",
        "queuedJobs",
    }
    assert data["status"] == "ok"
    assert data["service"] == "osmium-python-engine"
    assert data["version"] == "0.1.0"
    parsed_time = _parse_iso(data["time"])
    assert abs((datetime.now(timezone.utc) - parsed_time).total_seconds()) < 10
    assert isinstance(data["uptimeSeconds"], (int, float))
    assert data["uptimeSeconds"] >= 0
    assert data["activeJobs"] == 0
    assert data["queuedJobs"] == 0

    capabilities = data["capabilities"]
    assert {"pytest", "playwright", "appium", "httpx", "jsonschema", "docker"} <= set(
        capabilities
    )
    assert set(capabilities) <= {
        "pytest",
        "playwright",
        "appium",
        "httpx",
        "jsonschema",
        "docker",
        "newman",
    }
    for name, capability in capabilities.items():
        assert set(capability.keys()) == {"available", "version", "detail"}, name
        assert isinstance(capability["available"], bool), name
        assert capability["version"] is None or isinstance(capability["version"], str)
        assert capability["detail"] is None or isinstance(capability["detail"], str)


async def test_health_reports_installed_packages_and_browser_detail(engine) -> None:
    response = await engine.client.get("/health")
    capabilities = response.json()["capabilities"]
    for name in ("pytest", "playwright", "httpx", "jsonschema", "appium"):
        assert capabilities[name]["available"] is True, name
        assert capabilities[name]["version"], name
    playwright_detail = capabilities["playwright"]["detail"] or ""
    assert "browsers installed" in playwright_detail or "playwright install" in playwright_detail
    if not capabilities["docker"]["available"]:
        assert capabilities["docker"]["detail"]
        assert capabilities["docker"]["version"] is None


async def test_health_cached_and_fast(engine) -> None:
    first = await engine.client.get("/health")
    assert first.status_code == 200
    started = time.perf_counter()
    second = await engine.client.get("/health")
    elapsed = time.perf_counter() - started
    assert second.status_code == 200
    assert elapsed < 1.0, f"cached health took {elapsed:.2f}s"


async def test_health_counts_active_jobs(engine, wait_job) -> None:
    created = await engine.client.post(
        "/jobs",
        json={
            "kind": "custom",
            "name": "health active job",
            "timeoutSeconds": 30,
            "repositoryPath": str(engine.repo),
            "config": {
                "command": "python",
                "args": ["-c", "import time; print('started', flush=True); time.sleep(30)"],
                "authorized": True,
            },
        },
    )
    assert created.status_code == 202, created.text
    job_id = created.json()["id"]
    running = await wait_job(engine.client, job_id, until={"running"})
    assert running["status"] == "running"

    health = (await engine.client.get("/health")).json()
    assert health["activeJobs"] >= 1

    cancelled = await engine.client.post(f"/jobs/{job_id}/cancel")
    assert cancelled.status_code == 200
    assert cancelled.json()["job"]["status"] == "cancelled"

    health_after = (await engine.client.get("/health")).json()
    assert health_after["activeJobs"] == 0


async def test_health_docker_capability_never_raises(engine, monkeypatch) -> None:
    # Even if docker detection explodes, health must answer.
    import osmium_engine.capabilities as capabilities

    async def broken(*args, **kwargs):
        raise RuntimeError("docker probe exploded")

    monkeypatch.setattr(capabilities, "_docker_capability", broken)
    capabilities.reset_capability_cache()
    response = await engine.client.get("/health")
    assert response.status_code == 200
    payload = response.json()
    assert payload["status"] == "ok"
    assert payload["capabilities"]["docker"]["available"] is False
    assert "docker detection failed" in payload["capabilities"]["docker"]["detail"]
