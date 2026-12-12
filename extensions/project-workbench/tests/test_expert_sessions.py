from __future__ import annotations

import os
import secrets
import socket
import sqlite3
import subprocess
import sys
from contextlib import closing

import pytest
from octop.workbench.octop_project_workbench.assets import AssetError, AssetStore
from octop.workbench.octop_project_workbench.store import SCHEMA, ProjectNotFound, ProjectStore
from test_live_workbench import (
    API,
    EXPERT,
    create_project,
    detail,
    expect_status,
    login,
    model_fixture,
    octop_process,
    post,
    task_status,
    wait_for,
)


def test_session_history_and_accepted_handoff(tmp_path):
    store = ProjectStore(tmp_path / "project.sqlite3")
    store.initialize()
    assets = AssetStore(store)
    a = store.create("1", "A")["id"]
    b = store.create("1", "B")["id"]
    store.add_member(a, "1", "2")
    for project in (a, b):
        for expert in ("writer", "reviewer"):
            store.enable_expert(project, "1", expert)

    first = store.create_message(a, "2", "@writer draft")
    first_run = store.claim_task()
    store.finish_task(first_run, result="FIRST-OUTPUT")
    artifact = assets.archive(a, "2", first["task_id"], first_run["run_id"])
    with pytest.raises(AssetError, match="artifact_not_accepted"):
        store.create_message(
            a, "2", "@reviewer check", first["thread_id"], version_ids=(artifact["version_id"],)
        )
    assets.review(a, "1", artifact["id"], True, "")
    with pytest.raises(AssetError, match="not_found"):
        store.create_message(b, "1", "@reviewer check", version_ids=(artifact["version_id"],))

    continuation = store.create_message(a, "1", "@writer continue", first["thread_id"])
    handoff = store.create_message(
        a, "1", "@reviewer check", first["thread_id"], version_ids=(artifact["version_id"],)
    )
    public_other = store.create_message(b, "1", "@writer other project")
    private_other_thread = store.create_message(a, "1", "@writer other discussion")
    run = store.claim_task()
    assert run["id"] == continuation["task_id"]
    assert run["session_id"] == first_run["session_id"]
    assert store.context(run)["expert_session"] == [
        {"instruction": "draft", "answer": "FIRST-OUTPUT"}
    ]

    next_run = store.claim_task()
    assert next_run["id"] == handoff["task_id"]
    assert next_run["session_id"] != first_run["session_id"]
    handoff_context = store.context(next_run)
    assert "expert_session" not in handoff_context
    assert handoff_context["attachments"][0]["text"] == "FIRST-OUTPUT\n"
    assert handoff_context["attachments"][0]["source"] == "accepted_project_artifact"
    assert "FIRST-OUTPUT" not in str(handoff_context["thread"])
    task = store.task_detail(a, "2", next_run["id"])
    link = task["attachments"][0]
    assert link["source_task_id"] == first_run["id"]
    assert link["source_run_id"] == first_run["run_id"]
    assert link["source_thread_id"] == first["thread_id"]

    # The same expert starts from a clean context in another project or another discussion.
    for other in (public_other, private_other_thread):
        off = store.claim_task()
        assert off["id"] == other["task_id"]
        assert off["session_id"] != first_run["session_id"]
        assert "expert_session" not in store.context(off)
    with pytest.raises(ProjectNotFound):
        store.session(b, "1", first_run["session_id"])
    with pytest.raises(ProjectNotFound):
        store.session(a, "3", first_run["session_id"])
    assert len(store.sessions(a, "2")) == 3
    assert [entry["id"] for entry in store.session(a, "2", first_run["session_id"])["entries"]] == [
        first["task_id"],
        continuation["task_id"],
    ]


def test_claims_serialize_tasks_for_same_expert_session(tmp_path):
    store = ProjectStore(tmp_path / "project.sqlite3")
    store.initialize()
    project = store.create("1", "A")["id"]
    store.enable_expert(project, "1", "ops")
    first = store.create_message(project, "1", "@ops first")
    second = store.create_message(project, "1", "@ops second", first["thread_id"])
    elsewhere = store.create_message(project, "1", "@ops independent")
    run1 = store.claim_task()
    assert run1["id"] == first["task_id"]
    assert store.claim_task()["id"] == elsewhere["task_id"]
    assert store.claim_task() is None
    store.finish_task(run1, error="execution_failed")
    assert store.claim_task()["id"] == second["task_id"]


def test_migrates_existing_work_into_session(tmp_path):
    path = tmp_path / "v04.sqlite3"
    with closing(sqlite3.connect(path)) as db, db:
        db.executescript(SCHEMA.split("CREATE TABLE IF NOT EXISTS expert_sessions", 1)[0])
        db.execute("INSERT INTO projects VALUES ('legacy','1','Legacy')")
        db.execute("INSERT INTO enabled_experts VALUES ('legacy','ops')")
        db.execute("INSERT INTO messages VALUES ('m','legacy','m','1','Old topic',10)")
        db.execute(
            """INSERT INTO tasks (id,project_id,message_id,expert_id,instruction,status)
               VALUES ('t','legacy','m','ops','Old job','queued')"""
        )
        db.execute(
            """INSERT INTO task_runs (id,task_id,attempt,actor_id,status,queued_at,result)
               VALUES ('r','t',1,'1','succeeded',10,'Old result')"""
        )
        db.execute("PRAGMA user_version = 1")
    store = ProjectStore(path)
    store.initialize()
    before = store.sessions("legacy", "1")
    assert len(before) == 1
    assert store.session("legacy", "1", before[0]["id"])["entries"][0]["result"] == "Old result"
    store.initialize()
    assert before == store.sessions("legacy", "1")


def test_expert_sessions_live(tmp_path):
    with closing(socket.socket()) as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    home = tmp_path / "sessions-instance"
    home.mkdir()
    password = "Workbench9" + secrets.token_hex(12)
    env = {
        **os.environ,
        "OCTOP_HOME": str(home),
        "OCTOP_ADMIN_PASSWORD": password,
        "NO_PROXY": "127.0.0.1,localhost",
        "no_proxy": "127.0.0.1,localhost",
    }
    subprocess.run(
        [sys.executable, "-m", "octop", "init", "--yes", "--admin-username", "wb-owner"],
        env=env,
        check=True,
    )
    with model_fixture() as (model_port, calls), octop_process(home, env, port) as client:
        a = login(client, "wb-owner", password)
        expect_status(
            client.post(
                "/api/users", headers=a, json={"username": "wb-member", "password": password}
            ),
            201,
        )
        b = login(client, "wb-member", password)
        local = API + "/" + create_project(client, a, "Parallel A")
        external = API + "/" + create_project(client, b, "Parallel B")
        second_expert = "tencent-cvm-ops"
        assert any(e["id"] == second_expert for e in detail(client, a, "/api/experts"))
        expect_status(
            client.put(local + "/members", headers=a, json={"username": "wb-member"}), 204
        )
        for expert in (EXPERT, second_expert):
            expect_status(
                client.put(local + "/experts", headers=a, json={"expert_id": expert}), 204
            )
        expect_status(
            client.post(
                "/api/admin/providers",
                headers=a,
                json={
                    "name": "sessions-local-fixture",
                    "kind": "openai",
                    "api_key": "local-test-only",
                    "base_url": f"http://127.0.0.1:{model_port}/v1",
                    "models": [{"id": "gpt-4o-mini", "name": "fixture", "visibility": "all"}],
                },
            ),
            201,
        )
        root = post(client, b, local + "/threads", "Parallel conversation")
        discussion = local + "/threads/" + root["id"]
        fail = post(client, b, discussion, f"@{EXPERT} parallel-fail")
        fail_path = local + "/tasks/" + fail["task_id"]
        wait_for(lambda: detail(client, b, fail_path)["status"] == "running")
        serialized = post(client, b, discussion, f"@{EXPERT} same session later")
        serial_path = local + "/tasks/" + serialized["task_id"]
        success = post(client, b, discussion, f"@{second_expert} independent")
        other_path = local + "/tasks/" + success["task_id"]
        wait_for(lambda: detail(client, b, other_path)["status"] == "succeeded")
        assert detail(client, b, fail_path)["status"] == "running"
        assert detail(client, b, serial_path)["status"] == "queued"
        wait_for(lambda: detail(client, b, fail_path)["status"] == "failed")
        last = wait_for(
            lambda: (
                task_status(client, b, discussion, "succeeded")
                if detail(client, b, serial_path)["status"] == "succeeded"
                else None
            )
        )
        assert last  # Successful parallel result also stayed in the original discussion.
        failed = detail(client, b, fail_path)
        succeeded = detail(client, b, other_path)
        assert failed["session_id"] != succeeded["session_id"]
        page = local + "/sessions/" + failed["session_id"]
        assert len(detail(client, b, page)["entries"]) == 2
        expect_status(client.get(external + "/sessions/" + failed["session_id"], headers=b), 404)
        assert {call["instruction"] for call in calls} == {
            "parallel-fail",
            "same session later",
            "independent",
        }

    with octop_process(home, env, port) as client:
        b = login(client, "wb-member", password)
        assert detail(client, b, page)["id"] == failed["session_id"]
