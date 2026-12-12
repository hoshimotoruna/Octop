"""Destructive database clients operate only on a cluster created by this test."""

from __future__ import annotations

import os
import secrets
import shutil
import socket
import subprocess
import sys
from contextlib import closing

import psycopg
import pytest
from octop.workbench.octop_project_workbench.backup import check_snapshot, create_snapshot
from octop.workbench.octop_project_workbench.migrate_postgres import migrate
from octop.workbench.octop_project_workbench.postgres import DATABASE_ENV
from test_chief_conversation import chief_model_fixture
from test_live_workbench import (
    API,
    EXPERT,
    create_project,
    detail,
    expect_status,
    login,
    octop_process,
    task_status,
    wait_for,
)


@pytest.mark.parametrize("cutover", [False, True], ids=["paired-sqlite", "migrated-workbench"])
def test_postgres_accounts_and_workbench_restore(tmp_path, postgres_cluster, cutover):
    base, run_pg = postgres_cluster
    source = base + "/workbench_test"
    target = base + "/workbench_restore"
    home = tmp_path / "octop"
    home.mkdir()
    password = "Workbench9" + secrets.token_hex(12)
    with closing(socket.socket()) as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    env = {
        **{
            key: value
            for key, value in os.environ.items()
            if not key.startswith("OCTOP_DATABASE_") and key != DATABASE_ENV
        },
        "OCTOP_HOME": str(home),
        "OCTOP_DATABASE_URL": source,
        "OCTOP_ADMIN_PASSWORD": password,
        "NO_PROXY": "127.0.0.1,localhost",
        "no_proxy": "127.0.0.1,localhost",
    }
    subprocess.run(
        [sys.executable, "-m", "octop", "init", "--yes", "--admin-username", "wb-owner"],
        env=env,
        check=True,
        timeout=90,
    )
    attachment = b"POSTGRES-CONTROL-PLANE-FIXTURE"
    snapshot = tmp_path / "workbench.sqlite3"
    with chief_model_fixture() as (model_port, calls):
        with octop_process(home, env, port) as client:
            owner = login(client, "wb-owner", password)
            for name in ("wb-member", "wb-outsider"):
                expect_status(
                    client.post(
                        "/api/users",
                        headers=owner,
                        json={"username": name, "password": password},
                    ),
                    201,
                )
            member = login(client, "wb-member", password)
            outsider = login(client, "wb-outsider", password)
            group = f"{API}/{create_project(client, owner, 'Mixed backend project')}"
            expect_status(
                client.put(group + "/members", headers=owner, json={"username": "wb-member"}), 204
            )
            expect_status(
                client.put(group + "/experts", headers=owner, json={"expert_id": EXPERT}), 204
            )
            expect_status(
                client.post(
                    "/api/admin/providers",
                    headers=owner,
                    json={
                        "name": "mixed-backend-fixture",
                        "kind": "openai",
                        "base_url": f"http://127.0.0.1:{model_port}/v1",
                        "api_key": "local-fixture",
                        "models": [
                            {"id": "gpt-4o-mini", "name": "Local fixture", "visibility": "all"}
                        ],
                    },
                ),
                201,
            )
            file = expect_status(
                client.post(
                    group + "/files",
                    headers=member,
                    files={"file": ("scope.txt", attachment, "text/plain")},
                ),
                201,
            )
            expect_status(client.get(group, headers=outsider), 404)

            conversation = group + "/chief/conversation"
            dialogue = expect_status(
                client.post(
                    conversation,
                    headers=owner,
                    json={"message": "整理检查表", "request_id": "pg-chief-one"},
                ),
                201,
            )
            expect_status(client.get(conversation, headers=member), 403)
            plan = expect_status(
                client.post(
                    group + "/chief/suggest",
                    headers=owner,
                    json={
                        "goal": "检查项目资料",
                        "source_ids": [file["id"]],
                        "include_conversation": True,
                    },
                ),
                201,
            )
            confirmed = expect_status(
                client.post(
                    group + f"/chief/plans/{plan['id']}/confirm",
                    headers=owner,
                    json={"revision": plan["revision"]},
                ),
                200,
            )
            thread = group + f"/threads/{confirmed['thread_id']}"
            reply = wait_for(lambda: task_status(client, member, thread, "succeeded"))
            assert calls[-1]["attachments"][0]["text"] == attachment.decode()
            assert len(calls) == 3
            expected_owner, expected_member = [
                detail(client, session, "/api/auth/me")["id"] for session in (owner, member)
            ]
            with psycopg.connect(source) as connection:
                rows = dict(
                    connection.execute(
                        "SELECT username, id FROM users WHERE username IN ('wb-owner', 'wb-member')"
                    ).fetchall()
                )
                assert rows == {"wb-owner": expected_owner, "wb-member": expected_member}

            db = home / "project-workbench" / "projects.sqlite3"
            assert create_snapshot(db, snapshot) == 0
            assert check_snapshot(snapshot) == 0

        # Both artifacts are synthetic. Stop the source before copying its home
        # and restoring paired data into a new PostgreSQL database.
        dump = tmp_path / "accounts.dump"
        run_pg("pg_dump", "--format=custom", "--no-owner", "--file", dump, source)
        run_pg("pg_restore", "--exit-on-error", "--no-owner", "--dbname", target, dump)
        restored = tmp_path / "restored"
        shutil.copytree(home, restored, ignore=shutil.ignore_patterns("project-workbench"))
        restored_db = restored / "project-workbench" / "projects.sqlite3"
        restored_db.parent.mkdir(mode=0o700)
        shutil.copy2(snapshot, restored_db)
        restored_env = {**env, "OCTOP_HOME": str(restored), "OCTOP_DATABASE_URL": target}
        if cutover:
            assert (
                migrate(restored_db, target, dry_run=False)["tables"]["chief_conversation_turns"][
                    "rows"
                ]
                == 1
            )
            restored_env[DATABASE_ENV] = target
        with octop_process(restored, restored_env, port) as client:
            owner = login(client, "wb-owner", password)
            member = login(client, "wb-member", password)
            outsider = login(client, "wb-outsider", password)
            assert detail(client, owner, "/api/auth/me")["id"] == expected_owner
            assert detail(client, member, "/api/auth/me")["id"] == expected_member
            assert detail(client, owner, conversation) == dialogue
            expect_status(client.get(thread, headers=outsider), 404)
            assert detail(client, member, thread)[-1]["result"] == reply["result"]
            download = client.get(group + f"/file-versions/{file['id']}/download", headers=member)
            assert download.status_code == 200 and download.content == attachment
            again = expect_status(
                client.post(
                    group + f"/chief/plans/{plan['id']}/confirm",
                    headers=owner,
                    json={"revision": plan["revision"]},
                ),
                200,
            )
            assert again == confirmed
            replay = expect_status(
                client.post(
                    conversation,
                    headers=owner,
                    json={"message": "整理检查表", "request_id": "pg-chief-one"},
                ),
                201,
            )
            assert replay == dialogue
            assert len(calls) == 3

        if cutover:
            # One final cold restore, now with both account and workbench schemas
            # in the same real database dump. The SQLite file is not needed.
            with psycopg.connect(base + "/postgres", autocommit=True) as connection:
                connection.execute("CREATE DATABASE workbench_both_restore")
            recovery_dsn = base + "/workbench_both_restore"
            both = tmp_path / "both.dump"
            run_pg("pg_dump", "--format=custom", "--no-owner", "--file", both, target)
            run_pg("pg_restore", "--exit-on-error", "--no-owner", "--dbname", recovery_dsn, both)
            pg_only = tmp_path / "pg-only"
            shutil.copytree(restored, pg_only, ignore=shutil.ignore_patterns("project-workbench"))
            recovered_env = {
                **restored_env,
                "OCTOP_HOME": str(pg_only),
                "OCTOP_DATABASE_URL": recovery_dsn,
                DATABASE_ENV: recovery_dsn,
            }
            with octop_process(pg_only, recovered_env, port) as client:
                owner = login(client, "wb-owner", password)
                member = login(client, "wb-member", password)
                outsider = login(client, "wb-outsider", password)
                assert detail(client, owner, "/api/auth/me")["id"] == expected_owner
                assert detail(client, owner, conversation) == dialogue
                assert detail(client, member, thread)[-1]["result"] == reply["result"]
                expect_status(client.get(thread, headers=outsider), 404)
                assert len(calls) == 3
