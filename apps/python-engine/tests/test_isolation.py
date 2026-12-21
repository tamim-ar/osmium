"""Isolation policy tests: Docker planning, fallback rules and command construction."""

from __future__ import annotations

import shutil
from pathlib import Path

import pytest

from osmium_engine.automation.isolation import (
    DOCKER_FALLBACK_WARNING,
    plan_isolation,
)
from osmium_engine.jobs.errors import IsolationUnavailableError

from tests.conftest import make_settings, set_docker_capability


def _write_passing_test(repo: Path) -> None:
    tests_dir = repo / "tests"
    tests_dir.mkdir(parents=True, exist_ok=True)
    (tests_dir / "test_iso.py").write_text(
        "def test_iso():\n    assert True\n", encoding="utf-8"
    )


def _pytest_payload(repo: Path, name: str, isolation: str) -> dict:
    return {
        "kind": "pytest",
        "name": name,
        "isolation": isolation,
        "repositoryPath": str(repo),
        "timeoutSeconds": 60,
        "config": {"args": ["-q", "tests/test_iso.py"]},
    }


# ---------------------------------------------------------------------------
# plan_isolation unit tests
# ---------------------------------------------------------------------------


async def test_plan_local_never_uses_docker(tmp_path: Path) -> None:
    set_docker_capability(True, "27.0")
    settings = make_settings(tmp_path, docker_image="img:1")
    plan = await plan_isolation("local", settings)
    assert plan.mode == "local_process"
    assert plan.warning is None


async def test_plan_auto_prefers_docker_only_when_ready(tmp_path: Path) -> None:
    settings = make_settings(tmp_path, docker_image="img:1")
    set_docker_capability(True, "27.0")
    plan = await plan_isolation("auto", settings)
    assert plan.mode == "docker"
    assert plan.warning is None

    set_docker_capability(False, detail="daemon offline")
    plan = await plan_isolation("auto", settings)
    assert plan.mode == "local_process"
    assert plan.warning is None

    # No image configured → local even if the daemon is available.
    set_docker_capability(True, "27.0")
    no_image = make_settings(tmp_path, docker_image=None)
    plan = await plan_isolation("auto", no_image)
    assert plan.mode == "local_process"
    assert plan.warning is None


async def test_plan_explicit_docker_fallback_behavior(tmp_path: Path) -> None:
    set_docker_capability(False, detail="daemon offline")
    with_image = make_settings(tmp_path, docker_image="img:1", allow_local_fallback=True)
    plan = await plan_isolation("docker", with_image)
    assert plan.mode == "local_process"
    assert plan.warning == DOCKER_FALLBACK_WARNING

    no_image = make_settings(tmp_path, docker_image=None, allow_local_fallback=True)
    plan = await plan_isolation("docker", no_image)
    assert plan.mode == "local_process"
    assert plan.warning == DOCKER_FALLBACK_WARNING

    strict = make_settings(tmp_path, docker_image="img:1", allow_local_fallback=False)
    with pytest.raises(IsolationUnavailableError) as excinfo:
        await plan_isolation("docker", strict)
    message = str(excinfo.value)
    assert "Docker isolation requested but unavailable" in message
    assert "docker daemon unavailable (daemon offline)" in message
    assert "Local fallback is disabled" in message
    assert excinfo.value.status == "error"

    strict_no_image = make_settings(tmp_path, docker_image=None, allow_local_fallback=False)
    with pytest.raises(IsolationUnavailableError) as excinfo2:
        await plan_isolation("docker", strict_no_image)
    assert "OSMIUM_ENGINE_DOCKER_IMAGE is not configured" in str(excinfo2.value)

    # Ready daemon + image → docker even when fallback is disabled.
    set_docker_capability(True, "27.0")
    plan = await plan_isolation("docker", strict)
    assert plan.mode == "docker"
    assert plan.warning is None


# ---------------------------------------------------------------------------
# Integration with jobs
# ---------------------------------------------------------------------------


async def test_auto_isolation_runs_local_without_warning(engine, wait_job) -> None:
    _write_passing_test(engine.repo)
    set_docker_capability(False, detail="daemon offline")
    created = await engine.client.post("/jobs", json=_pytest_payload(engine.repo, "auto local", "auto"))
    assert created.status_code == 202, created.text
    job = await wait_job(engine.client, created.json()["id"])
    assert job["status"] == "succeeded", job
    assert job["isolationRequested"] == "auto"
    assert job["isolationUsed"] == "local_process"
    logs = (await engine.client.get(f"/jobs/{job['id']}/logs")).json()["content"]
    assert "docker isolation unavailable" not in logs
    assert "docker run" not in logs


async def test_explicit_docker_falls_back_to_local_with_warning(
    engine_with, wait_job
) -> None:
    async with engine_with(docker_image="osmium/fake:1", allow_local_fallback=True) as engine:
        _write_passing_test(engine.repo)
        set_docker_capability(False, detail="daemon offline")
        created = await engine.client.post(
            "/jobs", json=_pytest_payload(engine.repo, "docker fallback", "docker")
        )
        assert created.status_code == 202, created.text
        job = await wait_job(engine.client, created.json()["id"])
        assert job["status"] == "succeeded", job
        assert job["isolationRequested"] == "docker"
        assert job["isolationUsed"] == "local_process"
        assert [a["name"] for a in job["artifacts"]] == ["junit.xml"]
        logs = (await engine.client.get(f"/jobs/{job['id']}/logs")).json()["content"]
        assert DOCKER_FALLBACK_WARNING in logs
        assert "Process exited with code 0" in logs


async def test_explicit_docker_without_fallback_fails_without_running(
    engine_with, wait_job
) -> None:
    async with engine_with(docker_image="osmium/fake:1", allow_local_fallback=False) as engine:
        set_docker_capability(False, detail="daemon offline")
        (engine.repo / "marker.txt").write_text("untouched", encoding="utf-8")
        created = await engine.client.post(
            "/jobs",
            json={
                "kind": "custom",
                "name": "strict docker",
                "isolation": "docker",
                "repositoryPath": str(engine.repo),
                "timeoutSeconds": 30,
                "config": {
                    "command": "python",
                    "args": ["-c", "open('SHOULD_NOT_EXIST.txt','w').write('x')"],
                    "authorized": True,
                },
            },
        )
        assert created.status_code == 202, created.text
        job = await wait_job(engine.client, created.json()["id"])
        assert job["status"] == "error", job
        assert job["isolationRequested"] == "docker"
        assert job["isolationUsed"] is None
        assert "Docker isolation requested but unavailable" in job["error"]
        assert "docker daemon unavailable (daemon offline)" in job["error"]
        assert "Local fallback is disabled" in job["error"]
        assert job["summary"] is None
        assert job["artifacts"] == []
        logs = (await engine.client.get(f"/jobs/{job['id']}/logs")).json()["content"]
        assert "ERROR: Docker isolation requested but unavailable" in logs
        assert "SHOULD_NOT_EXIST" not in logs
        assert "job finished status=error" in logs
        # The command definitely never ran.
        assert not (engine.repo / "SHOULD_NOT_EXIST.txt").exists()
        assert (engine.repo / "marker.txt").read_text(encoding="utf-8") == "untouched"


def _fake_docker_which(monkeypatch, tmp_path: Path) -> str:
    """Make ``shutil.which('docker')`` point at a non-existent executable."""
    fake_exe = str(tmp_path / "missing-docker-cli.exe")
    original_which = shutil.which

    def fake_which(name: str, *args, **kwargs):
        if name == "docker":
            return fake_exe
        return original_which(name, *args, **kwargs)

    monkeypatch.setattr(shutil, "which", fake_which)
    return fake_exe


async def test_docker_spawn_failure_falls_back_to_local_pytest(
    engine_with, wait_job, monkeypatch, tmp_path
) -> None:
    set_docker_capability(True, "27.0.1")
    fake_exe = _fake_docker_which(monkeypatch, tmp_path)
    async with engine_with(docker_image="osmium/fake:1", allow_local_fallback=True) as engine:
        _write_passing_test(engine.repo)
        created = await engine.client.post(
            "/jobs", json=_pytest_payload(engine.repo, "docker spawn fails", "docker")
        )
        assert created.status_code == 202, created.text
        job = await wait_job(engine.client, created.json()["id"])
        assert job["status"] == "succeeded", job
        assert job["isolationRequested"] == "docker"
        assert job["isolationUsed"] == "local_process"
        assert job["summary"]["total"] == 1
        assert job["summary"]["passed"] == 1
        logs = (await engine.client.get(f"/jobs/{job['id']}/logs")).json()["content"]
        assert f"$ {fake_exe} run --rm --network none --cpus 1 --memory 512m" in logs
        assert "osmium/fake:1 python -m pytest" in logs
        assert f"{engine.repo.resolve()}:/workspace:ro" in logs
        assert "WARNING: docker isolation unavailable — running as local process" in logs
        assert "Process exited with code 0" in logs
        junit = await engine.client.get(f"/jobs/{job['id']}/artifacts/junit.xml")
        assert junit.status_code == 200


async def test_docker_spawn_failure_without_fallback_errors(
    engine_with, wait_job, monkeypatch, tmp_path
) -> None:
    set_docker_capability(True, "27.0.1")
    fake_exe = _fake_docker_which(monkeypatch, tmp_path)
    async with engine_with(docker_image="osmium/fake:1", allow_local_fallback=False) as engine:
        created = await engine.client.post(
            "/jobs",
            json={
                "kind": "custom",
                "name": "docker spawn fail custom",
                "isolation": "docker",
                "repositoryPath": str(engine.repo),
                "timeoutSeconds": 30,
                "config": {
                    "command": "python",
                    "args": ["-c", "open('RAN_MARKER.txt','w').write('x')"],
                    "authorized": True,
                },
            },
        )
        assert created.status_code == 202, created.text
        job = await wait_job(engine.client, created.json()["id"])
        assert job["status"] == "error", job
        assert job["isolationUsed"] is None
        assert "Docker isolation failed to start and local fallback is disabled" in job["error"]
        logs = (await engine.client.get(f"/jobs/{job['id']}/logs")).json()["content"]
        assert f"$ {fake_exe} run --rm --network none" in logs
        assert "RAN_MARKER.txt" in logs  # the attempted docker command is logged
        assert "Process exited" not in logs
        assert not (engine.repo / "RAN_MARKER.txt").exists()
        assert job["artifacts"] == []


async def test_docker_spawn_failure_falls_back_for_custom(
    engine_with, wait_job, monkeypatch, tmp_path
) -> None:
    set_docker_capability(True, "27.0.1")
    fake_exe = _fake_docker_which(monkeypatch, tmp_path)
    async with engine_with(docker_image="osmium/fake:1", allow_local_fallback=True) as engine:
        created = await engine.client.post(
            "/jobs",
            json={
                "kind": "custom",
                "name": "docker spawn fallback custom",
                "isolation": "docker",
                "repositoryPath": str(engine.repo),
                "timeoutSeconds": 30,
                "config": {
                    "command": "python",
                    "args": ["-c", "print('CUSTOM_LOCAL_RAN')"],
                    "authorized": True,
                },
            },
        )
        assert created.status_code == 202, created.text
        job = await wait_job(engine.client, created.json()["id"])
        assert job["status"] == "succeeded", job
        assert job["isolationUsed"] == "local_process"
        logs = (await engine.client.get(f"/jobs/{job['id']}/logs")).json()["content"]
        assert f"$ {fake_exe} run --rm" in logs
        assert "osmium/fake:1 python -c print('CUSTOM_LOCAL_RAN')" in logs
        assert "WARNING: docker isolation unavailable — running as local process" in logs
        assert "CUSTOM_LOCAL_RAN" in logs
        assert "Process exited with code 0" in logs


async def test_kill_process_tree_removes_docker_container(monkeypatch) -> None:
    """Killing a docker-backed process also force-removes the named container."""
    import asyncio
    import sys

    from osmium_engine.jobs import runner as runner_module

    removed: list[str] = []

    async def fake_remove(name: str) -> None:
        removed.append(name)

    monkeypatch.setattr(runner_module, "_remove_docker_container", fake_remove)
    process = await asyncio.create_subprocess_exec(
        sys.executable,
        "-c",
        "import time; time.sleep(30)",
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        await asyncio.wait_for(runner_module._kill_process_tree(process, "osmium-job_abc"), timeout=15)
        await asyncio.wait_for(process.wait(), timeout=5)
        assert removed == ["osmium-job_abc"]
        assert process.returncode is not None
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()


async def test_run_process_cancel_with_docker_name_triggers_container_removal(
    monkeypatch, tmp_path
) -> None:
    import asyncio
    import sys

    from osmium_engine.jobs import runner as runner_module
    from osmium_engine.jobs.manager import JobLog

    removed: list[str] = []

    async def fake_remove(name: str) -> None:
        removed.append(name)

    monkeypatch.setattr(runner_module, "_remove_docker_container", fake_remove)
    log = JobLog(tmp_path / "run.log", 64 * 1024)
    cancel_event = asyncio.Event()

    async def trigger_cancel() -> None:
        await asyncio.sleep(0.3)
        cancel_event.set()

    canceller = asyncio.create_task(trigger_cancel())
    try:
        result = await runner_module.run_process(
            [sys.executable, "-c", "import time; print('up', flush=True); time.sleep(30)"],
            cwd=tmp_path,
            env=dict(**__import__("os").environ),
            timeout_seconds=30,
            log=log,
            cancel_event=cancel_event,
            docker_name="osmium-job_container",
        )
    finally:
        await canceller
        log.close()
    assert result.cancelled is True
    assert result.timed_out is False
    assert result.exit_code is not None
    assert removed == ["osmium-job_container"]
    text = (tmp_path / "run.log").read_text(encoding="utf-8")
    assert "Cancellation requested — terminating process tree" in text
    assert "Process terminated (exit code" in text
