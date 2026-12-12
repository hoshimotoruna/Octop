import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing

import pytest
from octop.workbench.octop_project_workbench.store import (
    SCHEMA,
    ProjectNotFound,
    ProjectStore,
    RequestConflict,
    TaskOperatorRequired,
    TaskStateConflict,
)


@pytest.fixture
def workspace(tmp_path):
    store = ProjectStore(tmp_path / "tasks.sqlite3")
    store.initialize()
    project = store.create("1", "test")["id"]
    store.enable_expert(project, "1", "ops")
    for user in ("2", "3"):
        store.add_member(project, "1", user)
    return store, project


def test_duplicate_message_creates_one_task_and_run(workspace):
    store, project = workspace

    def post(_):
        return store.create_message(project, "2", "@ops do it", request_id="original")

    with ThreadPoolExecutor(max_workers=6) as workers:
        responses = list(workers.map(post, range(12)))
    assert all(row == responses[0] for row in responses)
    task = responses[0]["task_id"]
    assert len(store.threads(project, "1")) == 1
    assert len(store.task_detail(project, "1", task)["runs"]) == 1
    with pytest.raises(RequestConflict):
        store.create_message(project, "2", "@ops", request_id="original")
    with pytest.raises(RequestConflict):
        store.create_message(
            project, "2", "@ops do it", responses[0]["thread_id"], request_id="original"
        )
    different_author = store.create_message(project, "3", "@ops do it", request_id="original")
    assert different_author["id"] != responses[0]["id"]


def test_retry_is_race_safe_and_cancel_is_queued_only(workspace):
    store, project = workspace
    task_id = store.create_message(project, "2", "@ops do it")["task_id"]
    attempt = store.claim_task()
    with pytest.raises(TaskStateConflict):
        store.change_run(project, "1", task_id, attempt["run_id"], retry=False)
    store.finish_task(attempt, error="execution_failed")

    with pytest.raises(TaskOperatorRequired):
        store.change_run(project, "3", task_id, attempt["run_id"], retry=True)
    with pytest.raises(ProjectNotFound):
        store.change_run(project, "4", task_id, attempt["run_id"], retry=True)
    with ThreadPoolExecutor(max_workers=6) as workers:
        results = list(
            workers.map(
                lambda _: store.change_run(project, "1", task_id, attempt["run_id"], retry=True),
                range(12),
            )
        )
    assert len(set(results)) == 1
    assert len(store.task_detail(project, "1", task_id)["runs"]) == 2
    for _ in range(2):
        assert store.change_run(project, "2", task_id, results[0], retry=False) == results[0]
    assert store.claim_task() is None
    runs = store.task_detail(project, "2", task_id)["runs"]
    assert [(r["attempt"], r["actor_id"], r["status"]) for r in runs] == [
        (2, "1", "canceled"),
        (1, "2", "failed"),
    ]
    assert runs[0]["finished_at"] and runs[0]["started_at"] is None
    assert runs[1]["started_at"] and runs[1]["finished_at"]


def test_expired_execution_is_not_replayed(workspace):
    store, project = workspace
    message = store.create_message(project, "1", "@ops do it")
    task = store.claim_task(lease_seconds=0)
    assert task is not None and task["id"] == message["task_id"]
    assert store.claim_task() is None
    again = ProjectStore(store.path)
    again.initialize()
    assert again.claim_task() is None
    store.finish_task(task, result="late")
    card = again.discussion(project, "1", message["thread_id"])[0]
    assert (card["status"], card["error"], card["result"]) == ("interrupted", "interrupted", None)


def test_upgrade_preserves_v02_tasks_and_never_replays_running(tmp_path):
    path = tmp_path / "legacy.sqlite3"
    with closing(sqlite3.connect(path)) as db, db:
        db.executescript(SCHEMA.split("CREATE TABLE IF NOT EXISTS message_requests", 1)[0])
        db.execute("INSERT INTO projects VALUES ('project', '1', 'Legacy')")
        db.execute("INSERT INTO enabled_experts VALUES ('project', 'ops')")
        for state in ("queued", "running", "succeeded"):
            db.execute(
                "INSERT INTO messages VALUES (?, 'project', ?, '1', 'Legacy task', 10)",
                (state, state),
            )
            db.execute(
                "INSERT INTO tasks (id,project_id,message_id,expert_id,instruction,status,result)"
                " VALUES (?, 'project', ?, 'ops', 'Legacy task', ?, ?)",
                (state, state, state, "old result" if state == "succeeded" else None),
            )
    store = ProjectStore(path)
    store.initialize()
    store.initialize()
    assert store.task_detail("project", "1", "succeeded")["runs"][0]["result"] == "old result"
    assert store.task_detail("project", "1", "running")["status"] == "interrupted"
    assert store.claim_task()["id"] == "queued"
    assert store.claim_task() is None


def test_task_snapshot_pagination_is_project_scoped(workspace):
    store, project = workspace
    first = store.create_message(project, "2", "@ops first")["task_id"]
    second = store.create_message(project, "1", "@ops second")["task_id"]
    other = store.create("1", "other")["id"]
    store.enable_expert(other, "1", "ops")
    foreign = store.create_message(other, "1", "@ops other")["task_id"]
    page = store.tasks(project, "2", None, 1)
    assert page["next_before"] == second
    assert page["items"][0]["id"] == second
    assert "result" not in page["items"][0]
    assert store.tasks(project, "2", second, 1)["items"][0]["id"] == first
    with pytest.raises(ProjectNotFound):
        store.tasks(project, "2", foreign, 1)
    with pytest.raises(ProjectNotFound):
        store.task_detail(project, "1", foreign)
