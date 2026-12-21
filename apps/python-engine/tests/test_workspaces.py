"""Workspace registration and allowed-root enforcement tests."""

from __future__ import annotations

from pathlib import Path


async def test_register_and_list_workspaces(engine) -> None:
    before = (await engine.client.get("/workspaces")).json()
    assert str(engine.repo.resolve()) in before["allowedRoots"]
    assert str(engine.settings.work_dir.resolve()) in before["allowedRoots"]

    registered = await engine.client.post(
        "/workspaces/register", json={"path": str(engine.outside)}
    )
    assert registered.status_code == 200, registered.text
    data = registered.json()
    assert data["path"] == str(engine.outside.resolve())
    assert str(engine.outside.resolve()) in data["allowedRoots"]
    assert str(engine.repo.resolve()) in data["allowedRoots"]

    listed = (await engine.client.get("/workspaces")).json()
    assert listed["allowedRoots"] == data["allowedRoots"]

    # Registering again (with trailing separator) is idempotent.
    again = await engine.client.post(
        "/workspaces/register", json={"path": str(engine.outside) + "/"}
    )
    assert again.status_code == 200
    assert again.json()["path"] == str(engine.outside.resolve())
    assert again.json()["allowedRoots"] == data["allowedRoots"]


async def test_register_rejects_file_missing_relative_empty(engine) -> None:
    a_file = engine.tmp_path / "not-a-directory.txt"
    a_file.write_text("hello")
    cases = [
        str(a_file),
        str(engine.tmp_path / "does-not-exist"),
        "relative/workspace",
        "",
        "   ",
    ]
    for path in cases:
        response = await engine.client.post("/workspaces/register", json={"path": path})
        assert response.status_code == 422, (path, response.text)
        payload = response.json()
        assert payload["code"] == "VALIDATION_FAILED"
        assert payload["message"]

    missing_body = await engine.client.post("/workspaces/register", json={})
    assert missing_body.status_code == 422
    assert missing_body.json()["code"] == "VALIDATION_FAILED"


async def test_job_repository_outside_allowed_roots_rejected_then_allowed_after_register(
    engine, wait_job
) -> None:
    outside_repo = engine.outside / "project"
    (outside_repo / "tests").mkdir(parents=True)
    (outside_repo / "tests" / "test_ok.py").write_text("def test_ok():\n    assert True\n")
    payload = {
        "kind": "pytest",
        "name": "outside repo",
        "timeoutSeconds": 60,
        "repositoryPath": str(outside_repo),
        "config": {"args": ["-q"]},
    }
    rejected = await engine.client.post("/jobs", json=payload)
    assert rejected.status_code == 403, rejected.text
    body = rejected.json()
    assert body["code"] == "PATH_NOT_ALLOWED"
    assert body["details"]["allowedRoots"]

    # A traversal path escaping the registered root is rejected too.
    traversal = dict(payload, repositoryPath=str(engine.repo / ".." / "outside" / "project"))
    rejected_traversal = await engine.client.post("/jobs", json=traversal)
    assert rejected_traversal.status_code == 403
    assert rejected_traversal.json()["code"] == "PATH_NOT_ALLOWED"

    # Register the outside workspace, then the exact same job is accepted.
    registered = await engine.client.post("/workspaces/register", json={"path": str(outside_repo)})
    assert registered.status_code == 200
    accepted = await engine.client.post("/jobs", json=payload)
    assert accepted.status_code == 202, accepted.text
    job = await wait_job(engine.client, accepted.json()["id"])
    assert job["status"] == "succeeded", job
    assert job["summary"]["total"] == 1
    assert job["summary"]["passed"] == 1


async def test_repository_path_must_be_directory(engine) -> None:
    file_path = engine.repo / "file.txt"
    file_path.write_text("x")
    response = await engine.client.post(
        "/jobs",
        json={
            "kind": "custom",
            "name": "file repo",
            "repositoryPath": str(file_path),
            "config": {"command": "python", "args": ["-c", "print(1)"], "authorized": True},
        },
    )
    assert response.status_code == 422
    assert response.json()["code"] == "VALIDATION_FAILED"

    missing = await engine.client.post(
        "/jobs",
        json={
            "kind": "pytest",
            "name": "no repo",
            "config": {"args": ["-q"]},
        },
    )
    assert missing.status_code == 422
    assert missing.json()["code"] == "VALIDATION_FAILED"

    relative = await engine.client.post(
        "/jobs",
        json={
            "kind": "pytest",
            "name": "relative repo",
            "repositoryPath": "tests",
            "config": {"args": ["-q"]},
        },
    )
    assert relative.status_code == 422
    assert relative.json()["code"] == "VALIDATION_FAILED"
    _ = Path  # keep import for type checkers
