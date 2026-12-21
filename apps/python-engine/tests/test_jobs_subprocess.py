"""Pytest and custom command jobs: validation, env isolation, logs, timeouts, cancellation, queue."""

from __future__ import annotations

import asyncio
import json
import sys
import time
from pathlib import Path

import pytest

from nexora_engine.automation.env import ALLOWED_PARENT_ENV, build_controlled_env
from nexora_engine.automation.pytest_runner import (
    build_pytest_args,
    docker_run_prefix,
    docker_workdir,
    has_junit_flag,
)
from nexora_engine.jobs.manager import JOB_KINDS, TERMINAL_STATUSES
from nexora_engine.models import JobSummary

from tests.conftest import make_settings

TERMINAL = set(TERMINAL_STATUSES)


async def _submit(engine, payload: dict) -> dict:
    response = await engine.client.post("/jobs", json=payload)
    assert response.status_code == 202, response.text
    return response.json()


async def _wait_for_log(engine, job_id: str, needle: str, timeout: float = 15.0) -> str:
    deadline = time.monotonic() + timeout
    last = ""
    while time.monotonic() < deadline:
        response = await engine.client.get(f"/jobs/{job_id}/logs")
        assert response.status_code == 200, response.text
        last = response.json()["content"]
        if needle in last:
            return last
        await asyncio.sleep(0.05)
    raise AssertionError(f"Log needle {needle!r} not found for {job_id}; last log:\n{last}")


def _write_pytest_repo(repo: Path) -> None:
    tests_dir = repo / "tests"
    tests_dir.mkdir(parents=True, exist_ok=True)
    (tests_dir / "test_good.py").write_text(
        "import pytest\n"
        "\n"
        "def test_one():\n"
        "    assert 1 + 1 == 2\n"
        "\n"
        "def test_two():\n"
        "    assert 'a'.upper() == 'A'\n"
        "\n"
        "@pytest.mark.skip(reason='skipped by design')\n"
        "def test_three():\n"
        "    assert False\n",
        encoding="utf-8",
    )
    (tests_dir / "test_bad.py").write_text(
        "import pytest\n"
        "\n"
        "def test_fail():\n"
        "    assert 1 == 2\n"
        "\n"
        "@pytest.fixture\n"
        "def broken():\n"
        "    raise RuntimeError('boom')\n"
        "\n"
        "def test_error(broken):\n"
        "    pass\n",
        encoding="utf-8",
    )


def _pytest_payload(repo: Path, name: str, args: list[str] | None = None, **extra) -> dict:
    config: dict = {"args": args if args is not None else ["-q"]}
    config.update(extra)
    return {
        "kind": "pytest",
        "name": name,
        "repositoryPath": str(repo),
        "timeoutSeconds": 60,
        "config": config,
    }


# ---------------------------------------------------------------------------
# Controlled environment units
# ---------------------------------------------------------------------------


def test_build_controlled_env_allowlist_and_overrides() -> None:
    parent = {
        "PATH": "/usr/bin",
        "SystemRoot": "C:\\Windows",
        "HOME": "/home/user",
        "OPENAI_API_KEY": "sk-parent-secret",
        "OSMIUM_ENGINE_WORK_DIR": "/engine",
        "RANDOM_TOKEN": "token",
    }
    env = build_controlled_env({"CUSTOM": "1"}, "job_abc", parent_env=parent)
    assert env["PATH"] == "/usr/bin"
    assert env["SYSTEMROOT"] == "C:\\Windows"
    assert env["HOME"] == "/home/user"
    assert env["CUSTOM"] == "1"
    assert env["OSMIUM_JOB_ID"] == "job_abc"
    assert env["PYTHONIOENCODING"] == "utf-8"
    assert env["PYTHONUNBUFFERED"] == "1"
    assert env["PYTHONDONTWRITEBYTECODE"] == "1"
    assert "OPENAI_API_KEY" not in env
    assert "OSMIUM_ENGINE_WORK_DIR" not in env
    assert "RANDOM_TOKEN" not in env
    # Overrides win over fixed defaults.
    env2 = build_controlled_env({"PYTHONUNBUFFERED": "0"}, parent_env={})
    assert env2["PYTHONUNBUFFERED"] == "0"
    assert "OSMIUM_JOB_ID" not in env2
    # Every allowlisted parent key is actually picked up.
    full_parent = {key: f"v-{key}" for key in ALLOWED_PARENT_ENV}
    built = build_controlled_env({}, parent_env=full_parent)
    for key in ALLOWED_PARENT_ENV:
        assert built[key] == f"v-{key}", key


def test_build_pytest_args_and_docker_helpers(tmp_path: Path) -> None:
    assert has_junit_flag(["--junitxml=x.xml"]) is True
    assert has_junit_flag(["--junitxml", "x.xml"]) is True
    assert has_junit_flag(["-q"]) is False
    assert build_pytest_args(["-q"], "/artifacts/junit.xml", "/tmp/cache") == [
        "-q",
        "--junitxml",
        "/artifacts/junit.xml",
        "-o",
        "cache_dir=/tmp/cache",
    ]
    custom = build_pytest_args(["--junitxml=custom.xml"], "ignored.xml", "/tmp/cache")
    assert custom == ["--junitxml=custom.xml", "-o", "cache_dir=/tmp/cache"]

    repo = tmp_path / "repo"
    artifacts = tmp_path / "artifacts"
    tmp = tmp_path / "tmp"
    env = {"A": "1", "B": "two words"}
    command = docker_run_prefix(
        executable="docker",
        container_name="osmium-job_1",
        repo=repo,
        artifact_dir=artifacts,
        tmp_dir=tmp,
        workdir=docker_workdir(Path("sub/dir")),
        env=env,
        image="osmium/test:1",
    )
    assert command[0] == "docker"
    assert command[1] == "run"
    for flag in ("--rm", "--network", "none", "--cpus", "1", "--memory", "512m", "--pids-limit", "128"):
        assert flag in command
    joined = " ".join(command)
    assert "--network none" in joined
    assert "--cpus 1" in joined
    assert "--memory 512m" in joined
    assert "--pids-limit 128" in joined
    assert "--name osmium-job_1" in joined
    assert f"{repo}:/workspace:ro" in joined
    assert f"{artifacts}:/artifacts" in joined
    assert f"{tmp}:/tmp" in joined
    assert "-w /workspace/sub/dir" in joined
    assert "-e A=1" in joined
    assert "-e B=two words" in joined
    assert command[-1] == "osmium/test:1"
    assert docker_workdir(Path(".")) == "/workspace"
    assert docker_workdir(Path("a/b")) == "/workspace/a/b"
    assert isinstance(JobSummary(message="x").checks, list)
    assert "pytest" in JOB_KINDS


# ---------------------------------------------------------------------------
# Custom jobs
# ---------------------------------------------------------------------------


async def test_custom_job_runs_with_isolated_env(engine, wait_job, monkeypatch) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "sk-should-not-leak")
    monkeypatch.setenv("OSMIUM_ENGINE_SECRET", "engine-secret")
    script = (
        "import json, os\n"
        "keys = ['CUSTOM_VAR','NUM','OSMIUM_JOB_ID','PYTHONIOENCODING','PYTHONUNBUFFERED',"
        "'PYTHONDONTWRITEBYTECODE','OPENAI_API_KEY','OSMIUM_ENGINE_SECRET','PATH']\n"
        "print(json.dumps({k: os.environ.get(k) for k in keys}))\n"
    )
    created = await _submit(
        engine,
        {
            "kind": "custom",
            "name": "env check",
            "repositoryPath": str(engine.repo),
            "timeoutSeconds": 30,
            "config": {
                "command": "python",
                "args": ["-c", script],
                "env": {"CUSTOM_VAR": "hello-custom", "NUM": "42"},
                "authorized": True,
            },
        },
    )
    job = await wait_job(engine.client, created["id"])
    assert job["status"] == "succeeded", job
    assert job["exitCode"] == 0
    assert job["isolationUsed"] == "local_process"
    summary = job["summary"]
    assert summary["message"] == "Command 'python' exited with code 0"
    assert summary["extra"] == {"exitCode": 0}
    assert job["error"] is None

    logs = (await engine.client.get(f"/jobs/{created['id']}/logs")).json()["content"]
    payload_line = next(line for line in logs.splitlines() if line.startswith('{"CUSTOM_VAR"'))
    env_seen = json.loads(payload_line)
    assert env_seen["CUSTOM_VAR"] == "hello-custom"
    assert env_seen["NUM"] == "42"
    assert env_seen["OSMIUM_JOB_ID"] == created["id"]
    assert env_seen["PYTHONIOENCODING"] == "utf-8"
    assert env_seen["PYTHONUNBUFFERED"] == "1"
    assert env_seen["PYTHONDONTWRITEBYTECODE"] == "1"
    assert env_seen["OPENAI_API_KEY"] is None
    assert env_seen["OSMIUM_ENGINE_SECRET"] is None
    assert env_seen["PATH"]
    assert "sk-should-not-leak" not in logs
    assert "engine-secret" not in logs
    assert "Process exited with code 0" in logs


async def test_custom_job_requires_authorization(engine) -> None:
    base = {
        "kind": "custom",
        "name": "unauthorized",
        "repositoryPath": str(engine.repo),
        "config": {"command": "python", "args": ["-c", "print(1)"]},
    }
    for config_patch in ({}, {"authorized": False}, {"authorized": "true"}, {"authorized": 1}):
        payload = {**base, "config": {**base["config"], **config_patch}}
        response = await engine.client.post("/jobs", json=payload)
        assert response.status_code == 422, (config_patch, response.text)
        body = response.json()
        assert body["code"] == "AUTHORIZATION_REQUIRED"
        assert "authorized" in body["message"].lower()
    assert (await engine.client.get("/jobs")).json()["jobs"] == []


async def test_custom_job_invalid_command_and_validation(engine) -> None:
    bad_command = await engine.client.post(
        "/jobs",
        json={
            "kind": "custom",
            "name": "bad command",
            "repositoryPath": str(engine.repo),
            "config": {"command": "bash", "args": ["-c", "echo hi"], "authorized": True},
        },
    )
    assert bad_command.status_code == 422
    assert bad_command.json()["code"] == "VALIDATION_FAILED"

    reserved = await engine.client.post(
        "/jobs",
        json={
            "kind": "custom",
            "name": "reserved env",
            "repositoryPath": str(engine.repo),
            "config": {
                "command": "python",
                "args": ["-c", "print(1)"],
                "authorized": True,
                "env": {"OSMIUM_ENGINE_WORK_DIR": "C:\\evil"},
            },
        },
    )
    assert reserved.status_code == 422
    reserved_body = reserved.json()
    assert reserved_body["code"] == "VALIDATION_FAILED"
    assert "OSMIUM_ENGINE_WORK_DIR" in reserved_body["message"]

    bad_env_key = await engine.client.post(
        "/jobs",
        json={
            "kind": "custom",
            "name": "bad env",
            "repositoryPath": str(engine.repo),
            "config": {
                "command": "python",
                "args": ["-c", "print(1)"],
                "authorized": True,
                "env": {"BAD-KEY": "x"},
            },
        },
    )
    assert bad_env_key.status_code == 422
    assert bad_env_key.json()["code"] == "VALIDATION_FAILED"

    no_repo = await engine.client.post(
        "/jobs",
        json={
            "kind": "custom",
            "name": "no repo",
            "config": {"command": "python", "args": ["-c", "print(1)"], "authorized": True},
        },
    )
    assert no_repo.status_code == 422
    assert no_repo.json()["code"] == "VALIDATION_FAILED"


async def test_custom_job_failure_exit_code_and_streams(engine, wait_job) -> None:
    script = (
        "import sys\n"
        "print('standard output line')\n"
        "print('standard error line', file=sys.stderr)\n"
        "sys.exit(3)\n"
    )
    created = await _submit(
        engine,
        {
            "kind": "custom",
            "name": "exit 3",
            "repositoryPath": str(engine.repo),
            "config": {"command": "python", "args": ["-c", script], "authorized": True},
        },
    )
    job = await wait_job(engine.client, created["id"])
    assert job["status"] == "failed"
    assert job["exitCode"] == 3
    assert job["error"] == "Command 'python' failed with exit code 3"
    assert job["summary"]["message"] == "Command 'python' failed with exit code 3"
    assert job["summary"]["extra"] == {"exitCode": 3}
    logs = (await engine.client.get(f"/jobs/{created['id']}/logs")).json()["content"]
    assert "standard output line" in logs
    assert "standard error line" in logs
    assert "Process exited with code 3" in logs


async def test_custom_job_redacts_token_args_in_logs(engine, wait_job) -> None:
    created = await _submit(
        engine,
        {
            "kind": "custom",
            "name": "secret args",
            "repositoryPath": str(engine.repo),
            "config": {
                "command": "python",
                "args": ["-c", "print('done')", "--token", "super-secret-token"],
                "authorized": True,
            },
        },
    )
    job = await wait_job(engine.client, created["id"])
    assert job["status"] == "succeeded"
    logs = (await engine.client.get(f"/jobs/{created['id']}/logs")).json()["content"]
    assert "super-secret-token" not in logs
    assert "--token REDACTED" in logs


async def test_custom_job_times_out(engine_with, wait_job) -> None:
    async with engine_with(min_job_timeout=1) as engine:
        created = await _submit(
            engine,
            {
                "kind": "custom",
                "name": "sleepy",
                "repositoryPath": str(engine.repo),
                "timeoutSeconds": 1,
                "config": {
                    "command": "python",
                    "args": ["-c", "import time; print('sleeping', flush=True); time.sleep(30)"],
                    "authorized": True,
                },
            },
        )
        started = time.monotonic()
        job = await wait_job(engine.client, created["id"], timeout=20)
        elapsed = time.monotonic() - started
        assert job["status"] == "timed_out", job
        assert job["error"] == "Job exceeded timeout of 1s"
        assert job["exitCode"] is not None
        assert elapsed < 12, f"timeout took {elapsed:.1f}s"
        assert job["durationMs"] >= 900
        logs = (await engine.client.get(f"/jobs/{created['id']}/logs")).json()["content"]
        assert "Timeout after 1s — terminating process tree" in logs
        assert "Process terminated after timeout" in logs
        # The manager still records a clean terminal timestamp.
        assert job["finishedAt"].endswith("Z")


async def test_in_process_job_times_out(engine_with, wait_job) -> None:
    async with engine_with(min_job_timeout=1) as engine:
        created = await _submit(
            engine,
            {
                "kind": "api",
                "name": "slow api",
                "timeoutSeconds": 1,
                "config": {"url": f"{engine.base_url}/slow"},
            },
        )
        started = time.monotonic()
        job = await wait_job(engine.client, created["id"], timeout=15)
        elapsed = time.monotonic() - started
        assert job["status"] == "timed_out", job
        assert job["error"] == "Job exceeded timeout of 1s"
        assert elapsed < 8
        assert job["durationMs"] >= 900
        logs = (await engine.client.get(f"/jobs/{created['id']}/logs")).json()["content"]
        assert "Timeout after 1s — aborting job" in logs


async def test_log_truncation_sets_flag_and_caps_bytes(engine_with, wait_job) -> None:
    async with engine_with(job_log_cap=2048) as engine:
        created = await _submit(
            engine,
            {
                "kind": "custom",
                "name": "noisy",
                "repositoryPath": str(engine.repo),
                "config": {
                    "command": "python",
                    "args": ["-c", "print('A' * 10000, flush=True)"],
                    "authorized": True,
                },
            },
        )
        job = await wait_job(engine.client, created["id"])
        assert job["status"] == "succeeded", job
        assert job["stdoutTruncated"] is True
        assert job["logBytes"] == 2048
        assert job["summary"]["extra"]["stdoutTruncated"] is True
        logs = (await engine.client.get(f"/jobs/{created['id']}/logs", params={"limit": 100000})).json()
        assert logs["totalBytes"] == 2048
        assert len(logs["content"].encode("utf-8")) == 2048
        assert logs["truncated"] is False
        assert "A" * 100 in logs["content"]


async def test_cancel_running_subprocess_job(engine, wait_job) -> None:
    created = await _submit(
        engine,
        {
            "kind": "custom",
            "name": "cancellable",
            "repositoryPath": str(engine.repo),
            "timeoutSeconds": 60,
            "config": {
                "command": "python",
                "args": [
                    "-c",
                    "import time; print('started-long-job', flush=True); time.sleep(60)",
                ],
                "authorized": True,
            },
        },
    )
    job_id = created["id"]
    await _wait_for_log(engine, job_id, "started-long-job")
    started = time.monotonic()
    response = await engine.client.post(f"/jobs/{job_id}/cancel")
    elapsed = time.monotonic() - started
    assert response.status_code == 200, response.text
    assert elapsed < 8, f"cancel took {elapsed:.1f}s"
    body = response.json()
    assert body["ok"] is True
    job = body["job"]
    assert job["status"] == "cancelled"
    assert job["error"] == "Job cancelled"
    assert job["exitCode"] is not None
    assert job["finishedAt"].endswith("Z")
    assert isinstance(job["durationMs"], int) and job["durationMs"] >= 0
    logs = (await engine.client.get(f"/jobs/{job_id}/logs")).json()["content"]
    assert "Cancellation requested — terminating process tree" in logs
    assert "Process terminated (exit code" in logs
    assert "job finished status=cancelled" in logs

    # Finished (cancelled) jobs cannot be cancelled again.
    again = await engine.client.post(f"/jobs/{job_id}/cancel")
    assert again.status_code == 409
    error = again.json()
    assert error["code"] == "JOB_NOT_CANCELLABLE"
    assert error["details"]["status"] == "cancelled"

    # The job is still queryable and counted as terminal, not active.
    final = await engine.client.get(f"/jobs/{job_id}")
    assert final.status_code == 200
    assert final.json()["status"] == "cancelled"
    health = (await engine.client.get("/health")).json()
    assert health["activeJobs"] == 0


async def test_cancel_queued_job_never_starts(engine_with, wait_job) -> None:
    async with engine_with(max_workers=1) as engine:
        slow = await _submit(
            engine,
            {
                "kind": "custom",
                "name": "blocker",
                "repositoryPath": str(engine.repo),
                "timeoutSeconds": 60,
                "config": {
                    "command": "python",
                    "args": [
                        "-c",
                        "import time; print('BLOCKER_STARTED', flush=True); time.sleep(60)",
                    ],
                    "authorized": True,
                },
            },
        )
        await _wait_for_log(engine, slow["id"], "BLOCKER_STARTED")

        queued = await _submit(
            engine,
            {
                "kind": "custom",
                "name": "queued victim",
                "repositoryPath": str(engine.repo),
                "timeoutSeconds": 60,
                "config": {
                    "command": "python",
                    "args": ["-c", "print('VICTIM_RAN', flush=True)"],
                    "authorized": True,
                },
            },
        )
        assert queued["status"] == "queued"
        assert queued["queuePosition"] == 1
        assert queued["startedAt"] is None
        assert queued["isolationUsed"] is None
        assert queued["durationMs"] is None

        third = await _submit(
            engine,
            {
                "kind": "api",
                "name": "third",
                "timeoutSeconds": 30,
                "config": {"url": f"{engine.base_url}/ok"},
            },
        )
        assert third["status"] == "queued"
        assert third["queuePosition"] == 2

        health = (await engine.client.get("/health")).json()
        assert health["activeJobs"] == 1
        assert health["queuedJobs"] == 2
        queued_list = (await engine.client.get("/jobs", params={"status": "queued"})).json()["jobs"]
        assert [j["id"] for j in queued_list] == [third["id"], queued["id"]]
        assert [j["queuePosition"] for j in queued_list] == [2, 1]

        # Cancel the queued job.
        cancelled = await engine.client.post(f"/jobs/{queued['id']}/cancel")
        assert cancelled.status_code == 200, cancelled.text
        body = cancelled.json()
        assert body["ok"] is True
        cancelled_job = body["job"]
        assert cancelled_job["status"] == "cancelled"
        assert cancelled_job["error"] == "Job cancelled before start"
        assert cancelled_job["startedAt"] is None
        assert cancelled_job["finishedAt"].endswith("Z")
        assert cancelled_job["durationMs"] is None
        assert cancelled_job["summary"] is None
        assert cancelled_job["exitCode"] is None

        logs = (await engine.client.get(f"/jobs/{queued['id']}/logs")).json()["content"]
        assert "Cancellation requested while queued" in logs
        assert "VICTIM_RAN" not in logs
        assert "Job execution started" not in logs
        assert "$" not in logs
        assert "job finished status=cancelled" in logs

        # Third job moves up the queue.
        third_now = (await engine.client.get(f"/jobs/{third['id']}")).json()
        assert third_now["status"] == "queued"
        assert third_now["queuePosition"] == 1
        health = (await engine.client.get("/health")).json()
        assert health["activeJobs"] == 1
        assert health["queuedJobs"] == 1

        # Cancelling the blocker lets the third job run to completion.
        blocker_cancel = await engine.client.post(f"/jobs/{slow['id']}/cancel")
        assert blocker_cancel.status_code == 200
        assert blocker_cancel.json()["job"]["status"] == "cancelled"
        third_done = await wait_job(engine.client, third["id"])
        assert third_done["status"] == "succeeded", third_done
        assert third_done["queuePosition"] is None
        third_logs = (await engine.client.get(f"/jobs/{third['id']}/logs")).json()["content"]
        assert "Job execution started" in third_logs
        health = (await engine.client.get("/health")).json()
        assert health["activeJobs"] == 0
        assert health["queuedJobs"] == 0


async def test_cancel_finished_job_is_not_cancellable(engine, wait_job) -> None:
    created = await _submit(
        engine,
        {
            "kind": "api",
            "name": "quick",
            "config": {"url": f"{engine.base_url}/ok"},
        },
    )
    job = await wait_job(engine.client, created["id"])
    assert job["status"] == "succeeded"
    response = await engine.client.post(f"/jobs/{created['id']}/cancel")
    assert response.status_code == 409
    payload = response.json()
    assert payload["code"] == "JOB_NOT_CANCELLABLE"
    assert payload["details"] == {"status": "succeeded"}


# ---------------------------------------------------------------------------
# Pytest jobs
# ---------------------------------------------------------------------------


async def test_pytest_job_all_pass_and_skip(engine, wait_job) -> None:
    _write_pytest_repo(engine.repo)
    created = await _submit(
        engine, _pytest_payload(engine.repo, "pytest good", ["-q", "tests/test_good.py"])
    )
    job = await wait_job(engine.client, created["id"])
    assert job["status"] == "succeeded", job
    assert job["exitCode"] == 0
    assert job["error"] is None
    assert job["isolationUsed"] == "local_process"
    summary = job["summary"]
    assert summary["total"] == 3
    assert summary["passed"] == 2
    assert summary["failed"] == 0
    assert summary["skipped"] == 1
    assert summary["errors"] == 0
    assert summary["message"] == "3 tests passed, 1 skipped"
    assert summary["extra"]["junit"] is True
    assert summary["extra"]["exitCode"] == 0
    assert summary["extra"].get("stdoutTruncated") is None
    assert summary["durationMs"] is not None and summary["durationMs"] >= 0

    artifacts = job["artifacts"]
    assert [a["name"] for a in artifacts] == ["junit.xml"]
    assert artifacts[0]["kind"] == "report"
    assert artifacts[0]["contentType"] == "application/xml"
    junit = await engine.client.get(f"/jobs/{created['id']}/artifacts/junit.xml")
    assert junit.status_code == 200
    assert junit.headers["content-type"].startswith("application/xml")
    assert "<testsuite" in junit.text
    assert "test_good.py" in junit.text

    logs = (await engine.client.get(f"/jobs/{created['id']}/logs")).json()["content"]
    assert "test_good.py" in logs
    assert "passed" in logs
    assert "Process exited with code 0" in logs
    # Pytest caches must live inside the job dir, not in the user repo.
    assert not (engine.repo / ".pytest_cache").exists()


async def test_pytest_job_failures_and_errors(engine, wait_job) -> None:
    _write_pytest_repo(engine.repo)

    bad = await _submit(engine, _pytest_payload(engine.repo, "pytest bad", ["-q", "tests/test_bad.py"]))
    bad_job = await wait_job(engine.client, bad["id"])
    assert bad_job["status"] == "failed"
    assert bad_job["exitCode"] == 1
    assert bad_job["error"].startswith("2 tests: 0 passed, 1 failed, 1 errors, 0 skipped")
    summary = bad_job["summary"]
    assert summary["total"] == 2
    assert summary["passed"] == 0
    assert summary["failed"] == 1
    assert summary["errors"] == 1
    assert summary["skipped"] == 0
    assert summary["message"] == "2 tests: 0 passed, 1 failed, 1 errors, 0 skipped"
    logs = (await engine.client.get(f"/jobs/{bad['id']}/logs")).json()["content"]
    assert "FAILED" in logs or "failed" in logs

    full = await _submit(engine, _pytest_payload(engine.repo, "pytest full", ["-q"]))
    full_job = await wait_job(engine.client, full["id"])
    assert full_job["status"] == "failed"
    assert full_job["exitCode"] == 1
    full_summary = full_job["summary"]
    assert full_summary["total"] == 5
    assert full_summary["passed"] == 2
    assert full_summary["failed"] == 1
    assert full_summary["errors"] == 1
    assert full_summary["skipped"] == 1
    assert full_summary["message"] == "5 tests: 2 passed, 1 failed, 1 errors, 1 skipped"
    assert full_job["error"] == full_summary["message"]
    assert [a["name"] for a in full_job["artifacts"]] == ["junit.xml"]


async def test_pytest_job_working_dir_and_env(engine, wait_job) -> None:
    sub = engine.repo / "packages" / "sub"
    (sub / "tests").mkdir(parents=True)
    (sub / "tests" / "test_env.py").write_text(
        "import os\n"
        "def test_env():\n"
        "    assert os.environ.get('SUITE_FLAG') == 'on'\n"
        "    assert os.environ.get('OSMIUM_JOB_ID')\n",
        encoding="utf-8",
    )
    created = await _submit(
        engine,
        _pytest_payload(
            engine.repo,
            "pytest subdir",
            ["-q", "tests/test_env.py"],
            workingDir="packages/sub",
            env={"SUITE_FLAG": "on"},
        ),
    )
    job = await wait_job(engine.client, created["id"])
    assert job["status"] == "succeeded", job
    assert job["summary"]["total"] == 1
    assert job["summary"]["passed"] == 1
    assert "1 test passed" in job["summary"]["message"]
    logs = (await engine.client.get(f"/jobs/{created['id']}/logs")).json()["content"]
    assert str(sub) in logs  # cwd= line


async def test_pytest_job_working_dir_guards(engine) -> None:
    _write_pytest_repo(engine.repo)
    traversal = await engine.client.post(
        "/jobs", json=_pytest_payload(engine.repo, "escape", workingDir="../outside")
    )
    assert traversal.status_code in (400, 403)
    assert traversal.json()["code"] == "PATH_NOT_ALLOWED"

    absolute = await engine.client.post(
        "/jobs", json=_pytest_payload(engine.repo, "abs", workingDir=str(engine.outside))
    )
    assert absolute.status_code in (400, 403)
    assert absolute.json()["code"] == "PATH_NOT_ALLOWED"

    missing = await engine.client.post(
        "/jobs", json=_pytest_payload(engine.repo, "missing", workingDir="does/not/exist")
    )
    assert missing.status_code == 422
    assert missing.json()["code"] == "VALIDATION_FAILED"
    assert "workingDir" in missing.json()["message"]

    reserved = await engine.client.post(
        "/jobs",
        json=_pytest_payload(engine.repo, "reserved", env={"OSMIUM_ENGINE_HOST": "0.0.0.0"}),
    )
    assert reserved.status_code == 422
    assert reserved.json()["code"] == "VALIDATION_FAILED"

    bad_args = await engine.client.post(
        "/jobs", json={"kind": "pytest", "name": "x", "repositoryPath": str(engine.repo), "config": {"args": "not-a-list"}}
    )
    assert bad_args.status_code == 422
    assert bad_args.json()["code"] == "VALIDATION_FAILED"


async def test_pytest_job_works_with_custom_junit_flag(engine, wait_job) -> None:
    _write_pytest_repo(engine.repo)
    created = await _submit(
        engine,
        _pytest_payload(
            engine.repo,
            "custom junit",
            ["-q", "tests/test_good.py", "--junitxml=custom-report.xml"],
        ),
    )
    job = await wait_job(engine.client, created["id"])
    assert job["status"] == "succeeded", job
    # The runner's JUnit path was not used, so the summary falls back gracefully.
    assert job["summary"]["extra"]["junit"] is False
    assert job["summary"]["total"] is None
    assert "no junit.xml report was produced" in job["summary"]["message"]
    assert job["artifacts"] == []
    # The user-requested report was written into the repo (relative to cwd).
    assert (engine.repo / "custom-report.xml").is_file()
