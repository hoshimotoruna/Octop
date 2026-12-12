from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing

import psycopg
import pytest
from octop.workbench.octop_project_workbench.assets import AssetError, AssetStore
from octop.workbench.octop_project_workbench.contacts import Contacts
from octop.workbench.octop_project_workbench.migrate_postgres import migrate, sqlite_manifest
from octop.workbench.octop_project_workbench.postgres import (
    DATABASE_ENV,
    PG_SCHEMA,
    TABLES,
    PostgresProjectStore,
    WorkbenchDatabaseError,
    configured_store,
)
from octop.workbench.octop_project_workbench.store import (
    OwnerRequired,
    ProjectNotFound,
    ProjectStore,
    RequestConflict,
)


def table_exists(dsn):
    with psycopg.connect(dsn) as conn:
        return (
            conn.execute("SELECT 1 FROM pg_namespace WHERE nspname = %s", (PG_SCHEMA,)).fetchone()
            is not None
        )


def test_offline_migration_atomic_and_replay_safe(tmp_path, postgres_cluster, monkeypatch):
    base, _ = postgres_cluster
    dsn = base + "/workbench_test"
    monkeypatch.setenv(DATABASE_ENV, dsn)
    path = tmp_path / "projects.sqlite3"
    sqlite = ProjectStore(path)
    sqlite.initialize()
    project = sqlite.create("owner", "Synthetic project")["id"]
    other = sqlite.create("guest", "Separate project")["id"]
    sqlite.add_member(project, "owner", "member")
    sqlite.enable_expert(project, "owner", "expert")
    agent = sqlite.create_project_agent(project, "owner", "Migration agent", "Synthetic role")
    source_contacts = Contacts(sqlite)
    friendship = source_contacts.request("owner", "invitee")
    source_contacts.respond("invitee", friendship["id"], True)
    (pending,) = source_contacts.invite(project, "owner", (friendship["id"],))
    binary = AssetStore(sqlite).upload(project, "member", "binary.bin", b"ABC\x00\xff")
    file = AssetStore(sqlite).upload(project, "member", "input.txt", b"Text fixture")

    with pytest.raises(WorkbenchDatabaseError, match="run offline migration"):
        configured_store(path).initialize()
    assert not table_exists(dsn)

    root = sqlite.create_message(project, "member", "root")
    first = sqlite.create_message(
        project,
        "member",
        "@expert first",
        root["id"],
        version_ids=(file["id"],),
        request_id="original",
    )
    with pytest.raises(WorkbenchDatabaseError, match="queued/running"):
        migrate(path, dsn, dry_run=False)
    assert not table_exists(dsn)
    first_run = sqlite.claim_task()
    with pytest.raises(WorkbenchDatabaseError, match="queued/running"):
        migrate(path, dsn, dry_run=True)
    sqlite.finish_task(first_run, error="synthetic")
    retry = sqlite.change_run(project, "owner", first["task_id"], first_run["run_id"], retry=True)
    assert sqlite.claim_task()["run_id"] == retry
    sqlite.finish_task({**first_run, "run_id": retry}, result="OK")
    artifact = AssetStore(sqlite).archive(project, "member", first["task_id"], retry)
    AssetStore(sqlite).review(project, "owner", artifact["id"], True, "verified")

    argv = [sys.executable, "-m", "octop.workbench.migrate_postgres", "--sqlite", str(path)]
    env = {**os.environ, DATABASE_ENV: dsn}
    not_offline = subprocess.run(argv + ["--apply"], env=env, capture_output=True, timeout=45)
    assert not_offline.returncode != 0 and not table_exists(dsn)
    dry = subprocess.run(
        argv + ["--offline", "--dry-run"], env=env, capture_output=True, check=True, timeout=45
    )
    report = json.loads(dry.stdout)
    before, digest = sqlite_manifest(path)
    assert report["dry_run"] and set(report["tables"]) == set(TABLES)
    assert report["source_sha256"] == digest and report["tables"] == before
    assert not table_exists(dsn)

    # Simulate a failed table verification and show that neither DDL nor data survive.
    import octop.workbench.octop_project_workbench.migrate_postgres as migration

    original_manifest = migration._manifest

    def tampered(cursor):
        result = original_manifest(cursor)
        if isinstance(cursor, psycopg.ServerCursor):
            result["sha256"] = "bad"
        return result

    with monkeypatch.context() as m:
        m.setattr(migration, "_manifest", tampered)
        with pytest.raises(WorkbenchDatabaseError, match="Verification failed"):
            migrate(path, dsn, dry_run=False)
    assert not table_exists(dsn)
    assert sqlite_manifest(path) == (before, digest)

    applied = subprocess.run(
        argv + ["--offline", "--apply"], env=env, capture_output=True, check=True, timeout=45
    )
    assert json.loads(applied.stdout) == {**report, "dry_run": False}
    with pytest.raises(WorkbenchDatabaseError, match="must be empty"):
        migrate(path, dsn, dry_run=False)
    assert sqlite_manifest(path) == (before, digest)

    store = configured_store(path)
    assert isinstance(store, PostgresProjectStore)
    store.initialize()
    store.open()
    try:
        assert store.claim_task() is None
        assert store.group(project, "member")["project_agents"] == [agent]
        assert (
            store.project_agent(project, "owner", agent["id"])["instructions"] == "Synthetic role"
        )
        migrated_contacts = Contacts(store)
        assert migrated_contacts.inbox("invitee") == source_contacts.inbox("invitee")
        with pytest.raises(ProjectNotFound):
            store.group(project, "invitee")
        assert (
            migrated_contacts.respond_to_invite("invitee", pending["id"], True)["project_id"]
            == project
        )
        assert store.group(project, "invitee")["role"] == "member"
        with pytest.raises(ProjectNotFound):
            sqlite.group(project, "invitee")
        assert store.task_detail(project, "member", first["task_id"]) == sqlite.task_detail(
            project, "member", first["task_id"]
        )
        assert (
            store.change_run(project, "owner", first["task_id"], first_run["run_id"], retry=True)
            == retry
        )
        assert AssetStore(store).download(project, "member", binary["id"])[1] == b"ABC\x00\xff"
        assert AssetStore(store).artifacts(project, "member") == AssetStore(sqlite).artifacts(
            project, "member"
        )
        with pytest.raises(ProjectNotFound):
            AssetStore(store).download(project, "guest", file["id"])
        with pytest.raises(AssetError, match="not_found"):
            AssetStore(store).download(other, "guest", file["id"])
        assert (
            store.create_message(
                project,
                "member",
                "@expert first",
                root["id"],
                version_ids=(file["id"],),
                request_id="original",
            )
            == first
        )
        with pytest.raises(RequestConflict):
            store.create_message(
                project, "member", "@expert changed", root["id"], request_id="original"
            )

        def dispatch(_):
            return store.create_message(
                project, "member", "@expert new", root["id"], request_id="parallel"
            )

        with ThreadPoolExecutor(max_workers=6) as workers:
            parallel = list(workers.map(dispatch, range(12)))
            claimed = list(workers.map(lambda _: store.claim_task(), range(6)))
        assert len({item["task_id"] for item in parallel}) == 1
        assert [item["id"] for item in claimed if item] == [parallel[0]["task_id"]]
        run = next(item for item in claimed if item)
        store.finish_task(run, result="OK")
        assert [msg["id"] for msg in store.discussion(project, "member", root["id"])] == [
            root["id"],
            first["id"],
            parallel[0]["id"],
        ]
        paged = store.tasks(project, "member", before=None, limit=1)
        assert paged["items"][0]["id"] == parallel[0]["task_id"]
        assert (
            store.tasks(project, "member", before=paged["next_before"], limit=1)["items"][0]["id"]
            == first["task_id"]
        )
        assert len(store.sessions(project, "member")) == 1
    finally:
        store.close()

    restarted = PostgresProjectStore(path, dsn)
    restarted.initialize()
    restarted.open()
    try:
        assert restarted.claim_task() is None
    finally:
        restarted.close()
    sqlite.create_message(project, "owner", "Legacy writer mistakenly restarted")
    with pytest.raises(WorkbenchDatabaseError, match="no longer matches"):
        restarted.initialize()


def test_postgres_opt_in_is_independent_and_empty_config_does_not_fallback(
    tmp_path, postgres_cluster, monkeypatch
):
    base, _ = postgres_cluster
    path = tmp_path / "new.sqlite3"
    monkeypatch.setenv("OCTOP_DATABASE_URL", base + "/workbench_test")
    monkeypatch.delenv(DATABASE_ENV, raising=False)
    assert type(configured_store(path)) is ProjectStore
    monkeypatch.setenv(DATABASE_ENV, "")
    with pytest.raises(WorkbenchDatabaseError, match="PostgreSQL URL"):
        configured_store(path)
    assert not path.exists()
    dsn = base + "/workbench_test"
    monkeypatch.setenv(DATABASE_ENV, dsn)
    store = configured_store(path)
    store.initialize()
    assert not path.exists()
    store.open()
    try:
        store.create("1", "PostgreSQL only")
    finally:
        store.close()
    sqlite = ProjectStore(path)
    sqlite.initialize()
    with pytest.raises(WorkbenchDatabaseError, match="must be empty"):
        migrate(path, dsn, dry_run=False)
    with pytest.raises(WorkbenchDatabaseError, match="run offline migration"):
        store.initialize()


def test_agent_roster_creation_and_batch_in_postgres(tmp_path, postgres_cluster, monkeypatch):
    base, _ = postgres_cluster
    monkeypatch.setenv(DATABASE_ENV, base + "/workbench_test")
    store = configured_store(tmp_path / "unused.sqlite3")
    assert isinstance(store, PostgresProjectStore)
    store.initialize()
    store.open()
    try:
        project = store.create("owner", "Multi-agent", ("one", "two", "two"))["id"]
        assert store.group(project, "owner")["expert_ids"] == ["one", "two"]
        store.add_member(project, "owner", "member")
        with pytest.raises(OwnerRequired):
            store.enable_experts(project, "member", ("unauthorized",))
        with pytest.raises(ProjectNotFound):
            store.enable_experts(project, "outsider", ("unauthorized",))
        for _ in range(2):
            store.enable_experts(project, "owner", ("two", "three", "four"))
        assert store.group(project, "member")["expert_ids"] == ["four", "one", "three", "two"]
        assert store.tasks(project, "owner", None, 50)["items"] == []
    finally:
        store.close()


@pytest.mark.parametrize("previous", [1, 2])
def test_prior_postgres_schema_and_retained_sqlite_snapshot(tmp_path, postgres_cluster, previous):
    base, _ = postgres_cluster
    dsn = base + "/workbench_test"
    frozen = tmp_path / "prior.sqlite3"
    local = ProjectStore(frozen)
    local.initialize()
    project = local.create("owner", "Original project", ("builtin",))["id"]
    with closing(sqlite3.connect(frozen)) as db, db:
        db.execute("DROP TABLE project_invites")
        db.execute("DROP TABLE friend_requests")
        if previous == 1:
            db.execute("DROP TABLE project_agents")
        db.execute(f"PRAGMA user_version = {previous + 1}")
    with pytest.raises(WorkbenchDatabaseError, match="Start the current SQLite"):
        sqlite_manifest(frozen)
    _, old_digest = sqlite_manifest(frozen, allow_prior_snapshot=True)

    seed = PostgresProjectStore(tmp_path / "none.sqlite3", dsn)
    seed.initialize()
    with psycopg.connect(dsn) as db:
        db.execute(f"SET LOCAL search_path TO {PG_SCHEMA}")
        db.execute("DROP TABLE project_invites")
        db.execute("DROP TABLE friend_requests")
        if previous == 1:
            db.execute("DROP TABLE project_agents")
        db.execute(
            "UPDATE workbench_schema SET version = %s, source_digest = %s",
            (previous, old_digest),
        )
        db.execute(
            "INSERT INTO projects (id, owner_id, name) VALUES (%s, %s, %s)",
            (project, "owner", "Original project"),
        )
        db.execute(
            "INSERT INTO enabled_experts (project_id, expert_id) VALUES (%s, %s)",
            (project, "builtin"),
        )

    upgraded = PostgresProjectStore(frozen, dsn)
    upgraded.initialize()
    upgraded.open()
    try:
        assert upgraded.group(project, "owner")["expert_ids"] == ["builtin"]
        agent = upgraded.create_project_agent(project, "owner", "New agent", "Only this project")
        assert upgraded.group(project, "owner")["project_agents"] == [agent]
        contacts = Contacts(upgraded)
        request = contacts.request("owner", "member")
        contacts.respond("member", request["id"], True)
        (invitation,) = contacts.invite(project, "owner", (request["id"],))
        assert contacts.respond_to_invite("member", invitation["id"], True)["project_id"] == project

    finally:
        upgraded.close()
    upgraded.initialize()
    assert sqlite_manifest(frozen, allow_prior_snapshot=True)[1] == old_digest

    with closing(sqlite3.connect(frozen)) as db, db:
        db.execute("UPDATE projects SET name = 'Old writer changed this' WHERE id = ?", (project,))
    with pytest.raises(WorkbenchDatabaseError, match="no longer matches"):
        upgraded.initialize()
