from __future__ import annotations

import os
import secrets
import socket
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing

import pytest
from octop.workbench.octop_project_workbench.assets import AssetError, AssetStore
from octop.workbench.octop_project_workbench.chief import ChiefStore, DraftInput, EditInput
from octop.workbench.octop_project_workbench.store import (
    OwnerRequired,
    ProjectNotFound,
    ProjectStore,
)
from playwright.sync_api import expect, sync_playwright
from test_live_workbench import (
    API,
    EXPERT,
    create_project,
    detail,
    expect_status,
    login,
    model_fixture,
    octop_process,
    wait_for,
)


@pytest.fixture
def project(tmp_path):
    store = ProjectStore(tmp_path / "chief.sqlite3")
    store.initialize()
    active = store.create("1", "active")["id"]
    other = store.create("1", "other")["id"]
    store.enable_expert(active, "1", "ops")
    store.add_member(active, "1", "2")
    return store, ChiefStore(store), active, other


def test_explicit_revision_confirmation_is_atomic_and_idempotent(project):
    store, chief, active, other = project
    choices = {"ops", "unenabled"}
    draft = DraftInput(
        goal="合成项目", assignments=[{"expert_id": "ops", "instruction": "initial"}]
    )
    plan = chief.create(active, "1", draft, choices)
    assert not chief.get(active, "2", plan["id"])["can_manage"]
    assert plan["status"] == "draft" and not plan["tasks"] and not store.threads(active, "1")
    with pytest.raises(OwnerRequired):
        chief.confirm(active, "2", plan["id"], 1, choices)
    with pytest.raises(ProjectNotFound):
        chief.get(other, "1", plan["id"])
    updated = chief.edit(
        active,
        "1",
        plan["id"],
        EditInput(
            goal="新版目标",
            revision=1,
            assignments=[
                {"expert_id": "ops", "instruction": "approved A"},
                {"expert_id": "ops", "instruction": "approved B"},
            ],
        ),
        choices,
    )
    assert updated["revision"] == 2
    with pytest.raises(AssetError, match="chief_revision_conflict"):
        chief.confirm(active, "1", plan["id"], 1, choices)
    assert not store.threads(active, "1")
    with ThreadPoolExecutor(max_workers=6) as pool:
        results = list(
            pool.map(lambda _: chief.confirm(active, "1", plan["id"], 2, choices), range(10))
        )
    issued = results[0]
    assert all(issued == row for row in results)
    assert issued["status"] == "dispatched" and issued["confirmed_by"] == "1"
    assert len(issued["tasks"]) == 2
    assert [m["body"] for m in store.discussion(active, "1", issued["thread_id"])] == [
        "Chief 分工：新版目标",
        "@ops approved A",
        "@ops approved B",
    ]
    assert not store.threads(other, "1")
    with pytest.raises(AssetError, match="chief_already_dispatched"):
        chief.edit(
            active,
            "1",
            plan["id"],
            EditInput(goal="修改已派发任务", revision=2, assignments=draft.assignments),
            choices,
        )


def test_chief_scope_validation_and_transaction_rollback(project, monkeypatch):
    store, chief, active, other = project
    files = AssetStore(store)
    chosen = files.upload(active, "1", "chosen.txt", b"chosen")
    ignored = files.upload(active, "1", "ignored.txt", b"ignored")
    foreign = files.upload(other, "1", "foreign.txt", b"private")
    with pytest.raises(AssetError, match="chief_expert_not_enabled"):
        chief.create(
            active,
            "1",
            DraftInput(
                goal="不允许的专家",
                assignments=[{"expert_id": "unenabled", "instruction": "not allowed"}],
            ),
            {"ops", "unenabled"},
        )
    with pytest.raises(AssetError, match="chief_source_not_selected"):
        chief.create(
            active,
            "1",
            DraftInput(
                goal="未选定文件",
                source_ids=[chosen["id"]],
                assignments=[
                    {
                        "expert_id": "ops",
                        "instruction": "not allowed",
                        "version_ids": [ignored["id"]],
                    }
                ],
            ),
            {"ops"},
        )
    with pytest.raises(AssetError, match="not_found"):
        chief.candidate_context(active, "1", [foreign["id"]], {"ops"})
    plan = chief.create(
        active,
        "1",
        DraftInput(
            goal="回滚验证",
            source_ids=[chosen["id"]],
            assignments=[
                {"expert_id": "ops", "instruction": "first", "version_ids": [chosen["id"]]},
                {"expert_id": "ops", "instruction": "second"},
            ],
        ),
        {"ops"},
    )
    real = store._create_message

    def fail_last(db, pid, actor, body, *args, **kwargs):
        if body == "@ops second":
            raise RuntimeError("database failure simulation")
        return real(db, pid, actor, body, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(store, "_create_message", fail_last)
        with pytest.raises(RuntimeError, match="database failure simulation"):
            chief.confirm(active, "1", plan["id"], 1, {"ops"})
    assert chief.get(active, "1", plan["id"])["status"] == "draft"
    assert not store.threads(active, "1") and store.claim_task() is None
    result = chief.confirm(active, "1", plan["id"], 1, {"ops"})
    first = store.task_detail(active, "1", result["tasks"][0]["task_id"])
    assert first["attachments"][0]["version_id"] == chosen["id"]


def chief_browser(client, password, project, source):
    url = str(client.base_url).rstrip("/") + "/workspace?project=" + project
    token = login(client, "wb-owner", password)["Authorization"].removeprefix("Bearer ")
    with sync_playwright() as driver:
        executable = os.environ.get("CHROMIUM_EXECUTABLE")
        options = {"executable_path": executable} if executable else {}
        with driver.chromium.launch(**options) as browser:
            page = browser.new_page()
            page.goto(url)
            page.evaluate("(token) => sessionStorage.setItem('auth_token', token)", token)
            page.reload()
            page.get_by_text("Chief 分工", exact=True).click()
            page.get_by_label("分工目标", exact=True).fill("浏览器检查分工")
            page.get_by_label("Chief 可用资料", exact=False).select_option([source])
            page.get_by_role("button", name="生成分工草稿").click()
            expect(page.get_by_role("region", name="Chief 草稿详情")).to_be_visible(timeout=15000)
            expect(page.get_by_role("status")).to_contain_text("尚未执行")
            assert (
                detail(client, login(client, "wb-owner", password), API + "/" + project + "/tasks")[
                    "items"
                ]
                == []
            )
            page.get_by_label("分工 1 · 任务说明").fill("浏览器确认前修改过的要求")
            expect(page.get_by_role("button", name="确认此版本并派单")).to_be_disabled()
            page.get_by_role("button", name="保存草稿").click()
            expect(page.locator("#chief-description")).to_contain_text("版本 2")
            page.once("dialog", lambda dialog: dialog.accept())
            page.get_by_role("button", name="确认此版本并派单").click()
            page.get_by_role("link", name="打开分工讨论串", exact=False).click()
            expect(page.locator("#messages")).to_contain_text("浏览器确认前修改过的要求")
            expect(page.locator("#messages")).to_contain_text("已分析", timeout=15000)


def test_chief_live(tmp_path):
    with closing(socket.socket()) as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    home = tmp_path / "chief-instance"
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
        member = login(client, "wb-member", password)
        project = create_project(client, a, "Chief project")
        group = API + "/" + project
        path = group + "/chief"
        other = API + "/" + create_project(client, member, "Other project")
        expect_status(
            client.put(group + "/members", headers=a, json={"username": "wb-member"}), 204
        )
        expect_status(client.put(group + "/experts", headers=a, json={"expert_id": EXPERT}), 204)
        expect_status(
            client.post(
                "/api/admin/providers",
                headers=a,
                json={
                    "name": "chief-test-fixture",
                    "kind": "openai",
                    "api_key": "local-test-only",
                    "base_url": f"http://127.0.0.1:{model_port}/v1",
                    "models": [{"id": "gpt-4o-mini", "name": "fixture", "visibility": "all"}],
                },
            ),
            201,
        )
        selected = expect_status(
            client.post(
                group + "/files",
                headers=a,
                files={"file": ("selected.txt", b"PLANNING-SOURCE-ALLOWED", "text/plain")},
            ),
            201,
        )
        expect_status(
            client.post(
                group + "/files",
                headers=a,
                files={"file": ("unselected.txt", b"PLANNING-SOURCE-HIDDEN", "text/plain")},
            ),
            201,
        )
        expect_status(
            client.post(path + "/suggest", headers=member, json={"goal": "forbidden"}), 403
        )
        invalid = expect_status(
            client.post(path + "/suggest", headers=a, json={"goal": "bad suggestion"}), 422
        )
        assert invalid["detail"] == "chief_invalid_suggestion"
        assert detail(client, a, path + "/plans") == []
        assert detail(client, a, group + "/threads") == []

        if os.environ.get("WORKBENCH_BROWSER") == "1":
            chief_browser(client, password, project, selected["id"])
            drafted = detail(client, a, path + "/plans")[0]
            planning = [call for call in calls if call.get("goal") == "浏览器检查分工"][-1]
        else:
            pending = expect_status(
                client.post(
                    path + "/suggest",
                    headers=a,
                    json={"goal": "API draft", "source_ids": [selected["id"]]},
                ),
                201,
            )
            assert not pending["tasks"] and not detail(client, a, group + "/threads")
            planning = calls[-1]
            drafted = expect_status(
                client.post(
                    path + "/plans/" + pending["id"] + "/confirm",
                    headers=a,
                    json={"revision": 1},
                ),
                200,
            )

        same_plan = path + "/plans/" + drafted["id"]
        approved = detail(client, member, same_plan)
        assert approved["status"] == "dispatched" and len(approved["tasks"]) == 1
        assert "PLANNING-SOURCE-ALLOWED" in str(planning)
        assert "PLANNING-SOURCE-HIDDEN" not in str(planning)
        assert planning["tools"] is None and len(planning["experts"]) == 1
        expect_status(client.get(other + "/chief/plans/" + drafted["id"], headers=member), 404)
        expect_status(
            client.post(
                same_plan + "/confirm", headers=member, json={"revision": drafted["revision"]}
            ),
            403,
        )
        again = expect_status(
            client.post(same_plan + "/confirm", headers=a, json={"revision": drafted["revision"]}),
            200,
        )
        assert again["tasks"] == approved["tasks"]
        task_path = group + "/tasks/" + approved["tasks"][0]["task_id"]
        wait_for(lambda: detail(client, a, task_path)["status"] == "succeeded")
        assert detail(client, a, task_path)["attachments"][0]["version_id"] == selected["id"]

    with octop_process(home, env, port) as client:
        a = login(client, "wb-owner", password)
        after = detail(client, a, same_plan)
        assert after["tasks"] == approved["tasks"]
        assert after["thread_id"] == approved["thread_id"]
