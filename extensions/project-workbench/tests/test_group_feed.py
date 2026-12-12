"""Contract coverage for the native group stream and explicit dispatch."""

from __future__ import annotations

import pytest
from octop.workbench.octop_project_workbench.store import (
    InstructionRequired,
    ProjectNotFound,
    ProjectStore,
    RequestConflict,
)


@pytest.mark.parametrize("backend", ["sqlite", "postgres"])
def test_feed_permissions_pagination_and_dispatch(tmp_path, request, backend):
    if backend == "postgres":
        from octop.workbench.octop_project_workbench.postgres import PostgresProjectStore

        url, _ = request.getfixturevalue("postgres_cluster")
        store = PostgresProjectStore(tmp_path / "unused.sqlite3", url + "/workbench_test")
    else:
        store = ProjectStore(tmp_path / "feed" / "projects.db")
    store.initialize()
    if backend == "postgres":
        store.open()
        request.addfinalizer(store.close)
    owner, member, outsider = "1", "2", "3"
    group = store.create(owner, "Team", ("research",))["id"]
    other = store.create(outsider, "Other")["id"]
    unrelated = store.create_message(other, outsider, "private other group")
    root = store.create_message(
        group, owner, "@research literal 100%", request_id="literal", dispatch=False
    )
    assert root["task_id"] is None
    assert (
        store.create_message(
            group, owner, "@research literal 100%", request_id="literal", dispatch=False
        )
        == root
    )
    with pytest.raises(RequestConflict):
        store.create_message(
            group, owner, "@research literal 100%", request_id="literal", dispatch=True
        )
    with pytest.raises(InstructionRequired):
        store.create_message(group, owner, "not a mention", dispatch=True)
    with pytest.raises(ProjectNotFound):
        store.feed(group, member, None, 1)
    store.add_member(group, owner, member)
    reply = store.create_message(
        group, member, "reply away from the main timeline", root["thread_id"]
    )
    assert reply["thread_id"] == root["id"]
    task = store.create_message(group, owner, "@research deliberate task", dispatch=True)
    assert task["task_id"]
    assert store.create_message(group, owner, "@research legacy syntax")["task_id"]
    page = store.feed(group, member, None, 2)
    assert page["items"][1]["id"] == task["id"]
    assert page["items"][1]["status"] == "queued"
    assert page["next_before"] == task["id"]
    page = store.feed(group, member, page["next_before"], 2)
    assert [(item["id"], item["reply_count"]) for item in page["items"]] == [(root["id"], 1)]
    assert page["next_before"] is None
    assert [item["id"] for item in store.feed(group, owner, None, 4, "100%")["items"]] == [
        root["id"]
    ]
    assert not store.feed(group, owner, None, 4, "_")["items"]
    with pytest.raises(ProjectNotFound):
        store.feed(group, member, unrelated["id"], 2)
    with pytest.raises(ProjectNotFound):
        store.feed(group, outsider, None, 2)
    assert [row["id"] for row in store.chat_summaries(outsider)] == [other]
    assert store.chat_summaries(member)[0]["preview"] == "@research legacy syntax"
