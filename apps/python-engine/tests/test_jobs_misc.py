"""Job listing, logs pagination, artifact limits, terminal caps and worker pool behavior."""

from __future__ import annotations

import asyncio
import json
import time
from pathlib import Path

import pytest

from osmium_engine.config import Settings
from osmium_engine.jobs.manager import Job, JobLog
from osmium_engine.util import utc_now

from tests.conftest import make_settings


async def _submit(engine, payload: dict) -> dict:
    response = await engine.client.post("/jobs", json=payload)
    assert response.status_code == 202, response.text
    return response.json()


def _api_payload(url: str, name: str = "api job", **extra) -> dict:
    return {"kind": "api", "name": name, "config": {"url": url}, **extra}


def _custom_payload(repo: Path, script: str, name: str = "custom", **extra) -> dict:
    return {
        "kind": "custom",
        "name": name,
        "repositoryPath": str(repo),
        "timeoutSeconds": 60,
        "config": {"command": "python", "args": ["-c", script], "authorized": True},
        **extra,
    }


# ---------------------------------------------------------------------------
# Default limits
# ---------------------------------------------------------------------------


def test_default_settings_limits() -> None:
    settings = Settings()
    assert settings.host == "127.0.0.1"
    assert settings.port == 8000
    assert settings.max_workers == 2
    assert settings.allow_local_fallback is True
    assert settings.docker_image is None
    assert settings.log_level == "info"
    assert settings.max_request_body == 3 * 1024 * 1024
    assert settings.job_log_cap == 512 * 1024
    assert settings.artifact_max_bytes == 20 * 1024 * 1024
    assert settings.job_artifact_total_bytes == 100 * 1024 * 1024
    assert settings.max_artifacts == 50
    assert settings.default_job_timeout == 120
    assert settings.min_job_timeout == 5
    assert settings.max_job_timeout == 1800
    assert settings.sync_timeout_cap_ms == 60_000
    assert settings.response_body_cap == 256 * 1024
    assert settings.log_analysis_cap == 1024 * 1024
    assert settings.max_terminal_jobs == 500


async def test_request_body_limit_default_3mb(engine) -> None:
    oversized = json.dumps({"content": "a" * (3 * 1024 * 1024)}).encode("utf-8")
    response = await engine.client.post(
        "/logs/analyze", content=oversized, headers={"Content-Type": "application/json"}
    )
    assert response.status_code == 413
    payload = response.json()
    assert payload["code"] == "PAYLOAD_TOO_LARGE"
    assert payload["details"]["maxBytes"] == 3 * 1024 * 1024


# ---------------------------------------------------------------------------
# JobLog unit tests
# ---------------------------------------------------------------------------


def test_job_log_caps_at_default_512kb(tmp_path: Path) -> None:
    log_path = tmp_path / "job.log"
    log = JobLog(log_path, Settings().job_log_cap)
    try:
        chunk = b"x" * (64 * 1024)
        for _ in range(8):  # 512 KiB exactly
            log.write_bytes(chunk)
        assert log.truncated is False
        assert log.stored_bytes == 512 * 1024
        assert log.total_bytes == 512 * 1024
        log.write_bytes(b"overflow")
        assert log.truncated is True
        assert log.stored_bytes == 512 * 1024
        assert log.total_bytes == 512 * 1024 + 8
        log.write_bytes(b"more")
        log.write_line("line")
        assert log.stored_bytes == 512 * 1024
        log.flush()
        assert log_path.stat().st_size == 512 * 1024
    finally:
        log.close()
    # Writes after close are ignored silently.
    log.write_bytes(b"after close")
    assert log_path.stat().st_size == 512 * 1024


def test_job_log_write_line_truncates_on_boundary(tmp_path: Path) -> None:
    log_path = tmp_path / "small.log"
    log = JobLog(log_path, 10)
    try:
        log.write_line("12345")  # 6 bytes
        assert not log.truncated
        log.write_line("67890")  # 6 more; only 4 fit
        assert log.truncated
        assert log_path.read_bytes() == b"12345\n6789"
        log.close()
        assert log_path.read_bytes() == b"12345\n6789"
    finally:
        log.close()


# ---------------------------------------------------------------------------
# Artifact limit semantics (unit)
# ---------------------------------------------------------------------------


def test_job_artifact_limits_and_overwrite(tmp_path: Path) -> None:
    settings = make_settings(
        tmp_path, artifact_max_bytes=10, job_artifact_total_bytes=11, max_artifacts=2
    )
    job = Job(
        id="job_limits",
        kind="custom",
        name="limits",
        isolation_requested="auto",
        timeout_seconds=60,
        repository_path=tmp_path / "repo",
        config={},
        created_at=utc_now(),
        settings=settings,
    )
    job.job_dir.mkdir(parents=True)
    job.artifact_dir.mkdir(parents=True)
    job.log = JobLog(job.job_dir / "job.log", 16384)
    try:
        first = job.add_artifact_bytes("a.txt", b"123456", "log")
        assert first is not None
        assert first.size == 6
        assert first.content_type == "text/plain"
        assert (job.artifact_dir / "a.txt").read_bytes() == b"123456"
        assert job.total_artifact_bytes == 6

        # Per-job total limit (6 + 6 = 12 > 11).
        over_total = job.add_artifact_bytes("b.txt", b"123456", "log", "text/plain")
        assert over_total is None
        assert not (job.artifact_dir / "b.txt").exists()

        # Per-file limit.
        too_big = job.add_artifact_bytes("big.bin", b"x" * 11, "log")
        assert too_big is None
        assert not (job.artifact_dir / "big.bin").exists()

        second = job.add_artifact_bytes("b.txt", b"123", "log")
        assert second is not None
        assert job.total_artifact_bytes == 9

        # Artifact count limit (already 2 artifacts).
        too_many = job.add_artifact_bytes("c.txt", b"1", "log")
        assert too_many is None
        assert not (job.artifact_dir / "c.txt").exists()

        # Overwriting an existing artifact replaces its record and size.
        replaced = job.add_artifact_bytes("a.txt", b"1234", "json", "application/json")
        assert replaced is not None
        assert replaced.kind == "json"
        assert replaced.content_type == "application/json"
        assert replaced.size == 4
        assert [a.name for a in job.artifacts] == ["b.txt", "a.txt"]
        assert job.total_artifact_bytes == 7
        assert (job.artifact_dir / "a.txt").read_bytes() == b"1234"

        # A rejected overwrite must not destroy the existing artifact.
        rejected_replace = job.add_artifact_bytes("a.txt", b"y" * 11, "json")
        assert rejected_replace is None
        assert (job.artifact_dir / "a.txt").read_bytes() == b"1234"
        assert [a.name for a in job.artifacts] == ["b.txt", "a.txt"]
        assert job.total_artifact_bytes == 7

        # add_existing_artifact: registers pre-written files, removes oversized ones.
        (job.artifact_dir / "existing.txt").write_bytes(b"hello")
        # Count already at the max (2), so this is rejected but the file is kept.
        assert job.add_existing_artifact("existing.txt", "log") is None
        (job.artifact_dir / "existing.txt").unlink()

        # Free a slot by overwriting to a small size is not enough; remove one record.
        job.artifacts = [a for a in job.artifacts if a.name == "b.txt"]
        job.total_artifact_bytes = 3
        (job.artifact_dir / "a.txt").unlink()
        (job.artifact_dir / "existing.txt").write_bytes(b"hello")
        existing = job.add_existing_artifact("existing.txt", "log", "text/plain")
        assert existing is not None and existing.size == 5
        assert job.add_existing_artifact("missing.txt", "log") is None
        (job.artifact_dir / "too-large.bin").write_bytes(b"z" * 12)
        assert job.add_existing_artifact("too-large.bin", "log") is None
        assert not (job.artifact_dir / "too-large.bin").exists()

        # add_artifact_file copies external files into the artifact dir.
        job.artifacts = []
        job.total_artifact_bytes = 0
        source = tmp_path / "source.bin"
        source.write_bytes(b"abc")
        copied = job.add_artifact_file(source, "copied.bin", "binary", "application/octet-stream")
        assert copied is not None and copied.size == 3
        assert (job.artifact_dir / "copied.bin").read_bytes() == b"abc"
        assert job.add_artifact_file(tmp_path / "nope.bin", "nope.bin", "binary") is None
        # Invalid artifact names raise.
        with pytest.raises(Exception):
            job.add_artifact_bytes("../escape.txt", b"x", "log")
    finally:
        job.log.close()

    log_text = (job.job_dir / "job.log").read_text(encoding="utf-8")
    assert "exceeds per-file limit" in log_text
    assert "total size limit" in log_text
    assert "rejected: job already has" in log_text


# ---------------------------------------------------------------------------
# Job listing and record shape
# ---------------------------------------------------------------------------


async def test_job_record_shape_and_listing_filters(engine, wait_job) -> None:
    first = await _submit(engine, _api_payload(f"{engine.base_url}/ok", "api one"))
    second = await _submit(engine, _api_payload(f"{engine.base_url}/json", "api two"))
    third = await _submit(engine, _custom_payload(engine.repo, "print('custom done')", "custom three"))
    for created in (first, second, third):
        job = await wait_job(engine.client, created["id"])
        assert job["status"] == "succeeded", job

    detail = (await engine.client.get(f"/jobs/{first['id']}")).json()
    assert set(detail.keys()) == {
        "id",
        "kind",
        "name",
        "status",
        "isolationRequested",
        "isolationUsed",
        "createdAt",
        "startedAt",
        "finishedAt",
        "durationMs",
        "exitCode",
        "error",
        "summary",
        "artifacts",
        "logBytes",
        "stdoutTruncated",
        "timeoutSeconds",
        "queuePosition",
    }
    assert detail["id"] == first["id"]
    assert detail["kind"] == "api"
    assert detail["name"] == "api one"
    assert detail["timeoutSeconds"] == 120
    summary = detail["summary"]
    assert set(summary.keys()) == {
        "message",
        "total",
        "passed",
        "failed",
        "skipped",
        "errors",
        "durationMs",
        "url",
        "statusCode",
        "responseTimeMs",
        "checks",
        "extra",
    }

    all_jobs = (await engine.client.get("/jobs")).json()["jobs"]
    assert [j["id"] for j in all_jobs] == [third["id"], second["id"], first["id"]]
    api_jobs = (await engine.client.get("/jobs", params={"kind": "api"})).json()["jobs"]
    assert [j["id"] for j in api_jobs] == [second["id"], first["id"]]
    custom_jobs = (await engine.client.get("/jobs", params={"kind": "custom"})).json()["jobs"]
    assert [j["id"] for j in custom_jobs] == [third["id"]]
    succeeded = (await engine.client.get("/jobs", params={"status": "succeeded"})).json()["jobs"]
    assert len(succeeded) == 3
    failed = (await engine.client.get("/jobs", params={"status": "failed"})).json()["jobs"]
    assert failed == []
    limited = (await engine.client.get("/jobs", params={"limit": 1})).json()["jobs"]
    assert [j["id"] for j in limited] == [third["id"]]
    api_limited = (
        await engine.client.get("/jobs", params={"kind": "api", "limit": 1})
    ).json()["jobs"]
    assert [j["id"] for j in api_limited] == [second["id"]]

    for params in (
        {"status": "bogus"},
        {"kind": "bogus"},
        {"limit": 0},
        {"limit": 501},
        {"limit": "abc"},
    ):
        response = await engine.client.get("/jobs", params=params)
        assert response.status_code == 422, (params, response.text)
        assert response.json()["code"] == "VALIDATION_FAILED"

    assert (await engine.client.get("/jobs/job_unknown")).status_code == 404


async def test_work_dir_is_implicitly_allowed(engine, wait_job) -> None:
    workspaces = (await engine.client.get("/workspaces")).json()
    assert str(engine.settings.work_dir.resolve()) in workspaces["allowedRoots"]
    created = await _submit(engine, _custom_payload(engine.settings.work_dir, "print('inside work dir')"))
    job = await wait_job(engine.client, created["id"])
    assert job["status"] == "succeeded", job
    logs = (await engine.client.get(f"/jobs/{job['id']}/logs")).json()["content"]
    assert "inside work dir" in logs


# ---------------------------------------------------------------------------
# Logs endpoint
# ---------------------------------------------------------------------------


async def test_job_logs_byte_pagination_and_utf8_safety(engine, wait_job) -> None:
    created = await _submit(
        engine,
        _custom_payload(
            engine.repo,
            "print('éééSTART-abcdefghij')\nprint('second-é-line')\n",
            "utf8 logs",
        ),
    )
    job = await wait_job(engine.client, created["id"])
    assert job["status"] == "succeeded"

    full = (
        await engine.client.get(f"/jobs/{job['id']}/logs", params={"limit": 500000})
    ).json()
    assert full["jobId"] == job["id"]
    assert full["offset"] == 0
    assert full["truncated"] is False
    content = full["content"]
    raw = content.encode("utf-8")
    assert full["totalBytes"] == len(raw) == job["logBytes"]
    assert "éééSTART-abcdefghij" in content
    assert "second-é-line" in content

    # Offset lands in the middle of a multi-byte character.
    marker = "éééSTART".encode("utf-8")
    idx = raw.find(marker)
    assert idx > 0
    split = (
        await engine.client.get(
            f"/jobs/{job['id']}/logs", params={"offset": idx + 1, "limit": 6}
        )
    ).json()
    assert split["offset"] == idx + 1
    assert split["totalBytes"] == len(raw)
    assert split["truncated"] is True
    assert split["content"] == "\ufffdééS"

    prefix = (
        await engine.client.get(f"/jobs/{job['id']}/logs", params={"offset": 0, "limit": 20})
    ).json()
    assert prefix["content"] == raw[:20].decode("utf-8", errors="replace")
    assert prefix["truncated"] is True

    tail = (
        await engine.client.get(f"/jobs/{job['id']}/logs", params={"offset": len(raw)})
    ).json()
    assert tail["content"] == ""
    assert tail["truncated"] is False
    assert tail["totalBytes"] == len(raw)

    beyond = (
        await engine.client.get(f"/jobs/{job['id']}/logs", params={"offset": len(raw) + 50})
    ).json()
    assert beyond["content"] == ""
    assert beyond["truncated"] is False

    for params in ({"offset": -1}, {"limit": 0}, {"offset": "x"}):
        bad = await engine.client.get(f"/jobs/{job['id']}/logs", params=params)
        assert bad.status_code == 422, (params, bad.text)
        assert bad.json()["code"] == "VALIDATION_FAILED"


async def test_job_logs_default_limit_65536_and_continuation(engine, wait_job) -> None:
    created = await _submit(
        engine,
        _custom_payload(engine.repo, "print('B' * 70000, flush=True)", "large log"),
    )
    job = await wait_job(engine.client, created["id"])
    assert job["status"] == "succeeded"
    total = job["logBytes"]
    assert total > 70_000
    assert job["stdoutTruncated"] is False

    first = (await engine.client.get(f"/jobs/{job['id']}/logs")).json()
    assert first["offset"] == 0
    assert first["totalBytes"] == total
    assert first["truncated"] is True
    assert len(first["content"].encode("utf-8")) == 65536

    second = (
        await engine.client.get(
            f"/jobs/{job['id']}/logs", params={"offset": 65536, "limit": 500000}
        )
    ).json()
    assert second["offset"] == 65536
    assert second["truncated"] is False
    assert second["totalBytes"] == total
    assert len(first["content"].encode("utf-8")) + len(second["content"].encode("utf-8")) == total
    combined = first["content"] + second["content"]
    assert "B" * 1000 in combined

    everything = (
        await engine.client.get(f"/jobs/{job['id']}/logs", params={"limit": 500000})
    ).json()
    assert everything["truncated"] is False
    assert everything["content"] == combined


# ---------------------------------------------------------------------------
# Artifact download endpoint guards
# ---------------------------------------------------------------------------


async def test_artifact_download_guards(engine, wait_job) -> None:
    created = await _submit(engine, _api_payload(f"{engine.base_url}/ok", "artifact guards"))
    job = await wait_job(engine.client, created["id"])
    job_id = job["id"]

    ok = await engine.client.get(f"/jobs/{job_id}/artifacts/result.json")
    assert ok.status_code == 200
    assert ok.json()["ok"] is True

    invalid = await engine.client.get(f"/jobs/{job_id}/artifacts/bad%24name.txt")
    assert invalid.status_code == 400
    assert invalid.json()["code"] == "VALIDATION_FAILED"

    invalid_unicode = await engine.client.get(f"/jobs/{job_id}/artifacts/caf%C3%A9.txt")
    assert invalid_unicode.status_code == 400
    assert invalid_unicode.json()["code"] == "VALIDATION_FAILED"

    missing = await engine.client.get(f"/jobs/{job_id}/artifacts/missing.json")
    assert missing.status_code == 404
    assert missing.json()["code"] == "NOT_FOUND"

    # Even though job.log lives in the job dir, it is not a registered artifact.
    job_log = await engine.client.get(f"/jobs/{job_id}/artifacts/job.log")
    assert job_log.status_code == 404
    assert job_log.json()["code"] == "NOT_FOUND"

    for traversal in (
        f"/jobs/{job_id}/artifacts/../job.log",
        f"/jobs/{job_id}/artifacts/%2e%2e%2fjob.log",
        f"/jobs/{job_id}/artifacts/..%5cjob.log",
        f"/jobs/{job_id}/artifacts/%2e%2e%5cjob.log",
    ):
        response = await engine.client.get(traversal)
        assert response.status_code in (400, 404), (traversal, response.status_code, response.text)
        assert response.json()["code"] in ("VALIDATION_FAILED", "NOT_FOUND", "PATH_NOT_ALLOWED")
        assert "job created" not in response.text

    unknown_job = await engine.client.get("/jobs/job_missing/artifacts/result.json")
    assert unknown_job.status_code == 404
    assert unknown_job.json()["code"] == "JOB_NOT_FOUND"

    # A job with no artifacts returns an empty list.
    quiet = await _submit(engine, _custom_payload(engine.repo, "print('no artifacts')", "no artifacts"))
    quiet_job = await wait_job(engine.client, quiet["id"])
    listing = await engine.client.get(f"/jobs/{quiet_job['id']}/artifacts")
    assert listing.status_code == 200
    assert listing.json() == {"artifacts": []}
    assert (await engine.client.get(f"/jobs/{quiet_job['id']}/artifacts/result.json")).status_code == 404


# ---------------------------------------------------------------------------
# Terminal record cap
# ---------------------------------------------------------------------------


async def test_terminal_job_records_capped_but_artifacts_kept(engine_with, wait_job) -> None:
    async with engine_with(max_terminal_jobs=3) as engine:
        ids: list[str] = []
        for index in range(4):
            created = await _submit(engine, _api_payload(f"{engine.base_url}/ok", f"capped {index}"))
            job = await wait_job(engine.client, created["id"])
            assert job["status"] == "succeeded", job
            ids.append(job["id"])
            # Allow the worker to release its slot before submitting the next.
            await asyncio.sleep(0.02)

        listed = (await engine.client.get("/jobs")).json()["jobs"]
        assert [j["id"] for j in listed] == [ids[3], ids[2], ids[1]]
        assert len(engine.app.state.manager._jobs) == 3

        dropped = ids[0]
        for path in (f"/jobs/{dropped}", f"/jobs/{dropped}/logs", f"/jobs/{dropped}/artifacts"):
            response = await engine.client.get(path)
            assert response.status_code == 404, path
            assert response.json()["code"] == "JOB_NOT_FOUND"

        # On-disk artifacts and logs of dropped records are preserved.
        dropped_dir = engine.settings.jobs_dir / dropped
        result_file = dropped_dir / "artifacts" / "result.json"
        log_file = dropped_dir / "job.log"
        assert result_file.is_file()
        assert log_file.is_file()
        assert json.loads(result_file.read_text(encoding="utf-8"))["ok"] is True
        assert "job finished status=succeeded" in log_file.read_text(encoding="utf-8")
        for job_id in ids[1:]:
            assert (engine.settings.jobs_dir / job_id / "artifacts" / "result.json").is_file()


# ---------------------------------------------------------------------------
# Worker pool concurrency
# ---------------------------------------------------------------------------


BARRIER_SCRIPT = """
import pathlib, sys, time
own = pathlib.Path(sys.argv[1])
other = pathlib.Path(sys.argv[2])
own.write_text("1")
deadline = time.time() + 10
while not other.exists() and time.time() < deadline:
    time.sleep(0.02)
if other.exists():
    print("BARRIER_OK", flush=True)
else:
    print("BARRIER_TIMEOUT", flush=True)
    raise SystemExit(2)
"""


async def test_worker_pool_runs_jobs_in_parallel_and_queues_excess(engine_with, wait_job) -> None:
    async with engine_with(max_workers=2) as engine:
        flag_a = engine.repo / "flag-a.txt"
        flag_b = engine.repo / "flag-b.txt"
        payload_a = _custom_payload(engine.repo, BARRIER_SCRIPT, "barrier a")
        payload_a["config"]["args"] = ["-c", BARRIER_SCRIPT, str(flag_a), str(flag_b)]
        payload_b = _custom_payload(engine.repo, BARRIER_SCRIPT, "barrier b")
        payload_b["config"]["args"] = ["-c", BARRIER_SCRIPT, str(flag_b), str(flag_a)]

        first = await _submit(engine, payload_a)
        second = await _submit(engine, payload_b)
        assert first["status"] == "running"
        assert second["status"] == "running"

        third = await _submit(engine, _custom_payload(engine.repo, "print('THIRD_RAN')", "third"))
        assert third["status"] == "queued"
        assert third["queuePosition"] == 1

        job_a = await wait_job(engine.client, first["id"])
        job_b = await wait_job(engine.client, second["id"])
        assert job_a["status"] == "succeeded", job_a
        assert job_b["status"] == "succeeded", job_b
        for job in (job_a, job_b):
            logs = (await engine.client.get(f"/jobs/{job['id']}/logs")).json()["content"]
            assert "BARRIER_OK" in logs

        job_c = await wait_job(engine.client, third["id"])
        assert job_c["status"] == "succeeded", job_c
        assert job_c["queuePosition"] is None
        logs_c = (await engine.client.get(f"/jobs/{third['id']}/logs")).json()["content"]
        assert "THIRD_RAN" in logs_c


async def test_unexpected_executor_crash_becomes_error_job(engine, wait_job, monkeypatch) -> None:
    import osmium_engine.jobs.manager as manager_module

    original = manager_module.run_job

    async def exploding(job, settings):
        if job.name == "explode":
            raise RuntimeError("kaboom")
        return await original(job, settings)

    monkeypatch.setattr(manager_module, "run_job", exploding)
    crashed = await _submit(engine, _api_payload(f"{engine.base_url}/ok", "explode"))
    job = await wait_job(engine.client, crashed["id"])
    assert job["status"] == "error"
    assert job["error"] == "RuntimeError: kaboom"
    logs = (await engine.client.get(f"/jobs/{crashed['id']}/logs")).json()["content"]
    assert "ERROR: unexpected RuntimeError: kaboom" in logs
    assert "job finished status=error" in logs

    # The worker pool survives the crash and keeps processing jobs.
    healthy = await _submit(engine, _api_payload(f"{engine.base_url}/ok", "healthy"))
    done = await wait_job(engine.client, healthy["id"])
    assert done["status"] == "succeeded", done
    health = (await engine.client.get("/health")).json()
    assert health["activeJobs"] == 0
    assert health["queuedJobs"] == 0
