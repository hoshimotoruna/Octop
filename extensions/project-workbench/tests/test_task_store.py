from octop_project_workbench.store import ProjectStore


def test_expired_execution_is_not_replayed(tmp_path):
    store = ProjectStore(tmp_path / "store.sqlite3")
    store.initialize()
    project = store.create("1", "test")["id"]
    store.enable_expert(project, "1", "ops")
    message = store.create_message(project, "1", "@ops do it", None, ("ops", "do it"))
    task = store.claim_task(lease_seconds=0)
    assert task is not None and task["id"] == message["task_id"]
    assert store.claim_task() is None
    store.finish_task(task, result="late")
    card = store.discussion(project, "1", message["thread_id"])[0]
    assert (card["status"], card["error"], card["result"]) == ("failed", "interrupted", None)
