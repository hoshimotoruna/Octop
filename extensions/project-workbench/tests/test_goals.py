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
from octop.workbench.octop_project_workbench.goals import GoalInput, GoalStore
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


def draft(chief, project, name):
    return chief.create(
        project,
        "1",
        DraftInput(
            goal=name,
            assignments=[{"expert_id": "ops", "instruction": "Synthetic " + name}],
        ),
        {"ops"},
    )


def stages(first, second):
    return [
        {
            "plan_id": first["id"],
            "revision": first["revision"],
            "criteria": "确认交付物",
            "require_artifacts": True,
        },
        {
            "plan_id": second["id"],
            "revision": second["revision"],
            "criteria": "核对最终回复",
            "require_artifacts": False,
        },
    ]


@pytest.fixture
def workspace(tmp_path):
    store = ProjectStore(tmp_path / "goals.sqlite3")
    store.initialize()
    chief = ChiefStore(store)
    goals = GoalStore(store, chief)
    a, b = (store.create("1", name)["id"] for name in ("A", "B"))
    store.add_member(a, "1", "2")
    for project in (a, b):
        store.enable_expert(project, "1", "ops")
    return store, chief, goals, a, b


def test_goal_stages_require_linked_evidence_and_explicit_advance(workspace):
    store, chief, goals, project, other = workspace
    asset = AssetStore(store)
    a, b = draft(chief, project, "first"), draft(chief, project, "second")
    goal = goals.create(project, "1", GoalInput(title="Two stages", stages=stages(a, b)), {"ops"})
    gid = goal["id"]
    assert goal["status"] == "draft" and goal["current_stage"] is None
    assert not store.threads(project, "1")
    assert chief.get(project, "2", b["id"])["goal_id"] == gid
    with pytest.raises(AssetError, match="goal_plan_reserved"):
        chief.confirm(project, "1", b["id"], 1, {"ops"})
    with pytest.raises(AssetError, match="goal_plan_reserved"):
        chief.edit(
            project,
            "1",
            b["id"],
            EditInput(
                revision=1,
                goal="changed",
                assignments=[{"expert_id": "ops", "instruction": "changed"}],
            ),
            {"ops"},
        )
    with pytest.raises(OwnerRequired):
        goals.start(project, "2", gid, {"ops"})
    with pytest.raises(ProjectNotFound):
        goals.get(other, "1", gid)
    with pytest.raises(ProjectNotFound):
        goals.get(project, "3", gid)

    with ThreadPoolExecutor(max_workers=4) as pool:
        started = list(pool.map(lambda _: goals.start(project, "1", gid, {"ops"}), range(8)))
    assert all(item == started[0] for item in started)
    assert started[0]["current_stage"] == 1 and not started[0]["stages"][1]["thread_id"]
    assert len(store.threads(project, "1")) == 1
    with pytest.raises(AssetError, match="goal_wrong_stage"):
        goals.advance(project, "1", gid, 2, {"ops"})
    with pytest.raises(AssetError, match="goal_tasks_incomplete"):
        goals.advance(project, "1", gid, 1, {"ops"})

    first = store.claim_task()
    assert first["id"] == started[0]["stages"][0]["tasks"][0]["task_id"]
    store.finish_task(first, result="first result")
    wrong = store.create_message(project, "1", "@ops unrelated")
    wrong_run = store.claim_task()
    store.finish_task(wrong_run, result="unrelated result")
    wrong_evidence = asset.archive(project, "1", wrong["task_id"], wrong_run["run_id"])
    asset.review(project, "1", wrong_evidence["id"], True, "")
    with pytest.raises(AssetError, match="goal_artifacts_unapproved"):
        goals.advance(project, "1", gid, 1, {"ops"})
    first_evidence = asset.archive(project, "2", first["id"], first["run_id"])
    with pytest.raises(AssetError, match="goal_artifacts_unapproved"):
        goals.advance(project, "1", gid, 1, {"ops"})
    asset.review(project, "1", first_evidence["id"], True, "checked")
    assert goals.get(project, "2", gid)["stages"][0]["can_accept"]
    with ThreadPoolExecutor(max_workers=4) as pool:
        advanced = list(pool.map(lambda _: goals.advance(project, "1", gid, 1, {"ops"}), range(8)))
    assert all(item == advanced[0] for item in advanced)
    assert advanced[0]["current_stage"] == 2
    assert advanced[0]["stages"][0]["evidence"] == [
        {"task_id": first["id"], "run_id": first["run_id"], "artifact_id": first_evidence["id"]}
    ]
    second = store.claim_task()
    store.finish_task(second, result="second result")
    assert goals.advance(project, "1", gid, 1, {"ops"})["status"] == "active"
    finished = goals.advance(project, "1", gid, 2, {"ops"})
    assert finished["status"] == "completed"
    assert finished["stages"][1]["evidence"][0]["run_id"] == second["run_id"]
    assert goals.advance(project, "1", gid, 2, {"ops"}) == finished
    persisted_store = ProjectStore(store.path)
    persisted_store.initialize()
    assert (
        GoalStore(persisted_store, ChiefStore(persisted_store)).get(project, "1", gid) == finished
    )


def test_goal_rejects_other_project_and_releases_unstarted_draft(workspace):
    store, chief, goals, project, other = workspace
    a, b, foreign = (
        draft(chief, project, "first"),
        draft(chief, project, "second"),
        draft(chief, other, "foreign"),
    )
    with pytest.raises(ProjectNotFound):
        goals.create(project, "1", GoalInput(title="Foreign", stages=stages(a, foreign)), {"ops"})
    assert not goals.list(project, "1") and chief.get(project, "1", a["id"])["goal_id"] is None
    with pytest.raises(AssetError, match="goal_duplicate_plan"):
        goals.create(project, "1", GoalInput(title="Duplicate", stages=stages(a, a)), {"ops"})
    old = EditInput(
        revision=1, goal="New second", assignments=[{"expert_id": "ops", "instruction": "updated"}]
    )
    b2 = chief.edit(project, "1", b["id"], old, {"ops"})
    with pytest.raises(AssetError, match="chief_revision_conflict"):
        goals.create(project, "1", GoalInput(title="Stale", stages=stages(a, b)), {"ops"})
    g = goals.create(project, "1", GoalInput(title="Cancelable", stages=stages(a, b2)), {"ops"})
    goals.start(project, "1", g["id"], {"ops"})
    stopped = goals.cancel(project, "1", g["id"])
    assert stopped["status"] == "canceled"
    assert stopped["stages"][0]["thread_id"]
    assert not stopped["stages"][1]["thread_id"]
    assert chief.get(project, "1", b["id"])["goal_id"] is None
    assert chief.get(project, "1", a["id"])["goal_id"] == g["id"]
    assert store.claim_task() is not None and store.claim_task() is None
    with pytest.raises(AssetError, match="goal_inactive"):
        goals.start(project, "1", g["id"], {"ops"})


def approve_stage(client, a, path, stage):
    task = stage["tasks"][0]
    outcome = expect_status(
        client.post(
            path + "/tasks/" + task["task_id"] + "/artifacts",
            headers=a,
            json={"run_id": task["run_id"]},
        ),
        201,
    )
    assert outcome["run_id"] == task["run_id"]
    reviewed = expect_status(
        client.post(
            path + "/artifacts/" + outcome["id"] + "/review",
            headers=a,
            json={"accept": True},
        ),
        200,
    )
    assert reviewed["review_state"] == "accepted"
    return reviewed["id"]


def latest_stage(client, a, goal_path, index):
    def finished():
        stage = detail(client, a, goal_path)["stages"][index]
        return (
            stage
            if stage["tasks"] and all(t["status"] == "succeeded" for t in stage["tasks"])
            else None
        )

    return wait_for(finished, timeout=35)


def browser_goal(client, a, project, first, second):
    path = API + "/" + project
    url = str(client.base_url).rstrip("/") + "/workspace?project=" + project
    token = a["Authorization"].removeprefix("Bearer ")
    with sync_playwright() as driver:
        executable = os.environ.get("CHROMIUM_EXECUTABLE")
        options = {"executable_path": executable} if executable else {}
        with driver.chromium.launch(**options) as browser:
            page = browser.new_page()
            page.goto(url)
            page.evaluate("(token) => sessionStorage.setItem('auth_token', token)", token)
            page.reload()
            page.get_by_text("分阶段 Goal", exact=True).click()
            page.get_by_label("Goal 名称").fill("浏览器两阶段")
            page.get_by_label("选择 Chief 草稿").first.select_option(first["id"])
            page.get_by_label("阶段验收要求").first.fill("归档并验收第一阶段产物")
            page.get_by_role("button", name="添加阶段").click()
            page.get_by_label("选择 Chief 草稿").nth(1).select_option(second["id"])
            page.get_by_label("阶段验收要求").nth(1).fill("阅读最终答复并确认")
            page.get_by_label("每项任务都需要已验收成果").nth(1).uncheck()
            page.get_by_role("button", name="保存 Goal 草稿").click()
            expect(page.get_by_role("status")).to_contain_text("尚未派单")
            assert not detail(client, a, path + "/threads")
            new = detail(client, a, path + "/goals")[0]
            goal_url = path + "/goals/" + new["id"]
            page.on("dialog", lambda dialog: dialog.accept())
            page.get_by_role("button", name="启动第一阶段").click()
            expect(page.get_by_role("status")).to_contain_text("已派发第 1 阶段")
            first_result = latest_stage(client, a, goal_url, 0)
            page.get_by_role("button", name="刷新 Goal 进度").click()
            # Once refresh completes, the task is visibly successful, but the gate is unchanged.
            expect(page.get_by_role("region", name="Goal 详情")).to_contain_text("已完成")
            expect(page.get_by_role("button", name="验收并推进下一阶段")).to_be_disabled()
            assert not detail(client, a, goal_url)["stages"][1]["thread_id"]
            approved = approve_stage(client, a, path, first_result)
            page.get_by_role("button", name="刷新 Goal 进度").click()
            page.get_by_role("button", name="验收并推进下一阶段").click()
            expect(page.get_by_role("status")).to_contain_text("已派发第 2 阶段")
            latest_stage(client, a, goal_url, 1)
            page.get_by_role("button", name="刷新 Goal 进度").click()
            page.get_by_role("button", name="验收并完成 Goal").click()
            expect(page.get_by_role("region", name="Goal 详情")).to_contain_text(
                "浏览器两阶段 · 已完成"
            )
            return goal_url, approved


def test_goal_live(tmp_path):
    with closing(socket.socket()) as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    home = tmp_path / "goal-instance"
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
        project = create_project(client, a, "Goal project")
        group = API + "/" + project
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
                    "name": "goal-test-fixture",
                    "kind": "openai",
                    "api_key": "local-test-only",
                    "base_url": f"http://127.0.0.1:{model_port}/v1",
                    "models": [{"id": "gpt-4o-mini", "name": "fixture", "visibility": "all"}],
                },
            ),
            201,
        )
        plans = [
            expect_status(
                client.post(
                    group + "/chief/plans",
                    headers=a,
                    json={
                        "goal": title,
                        "assignments": [{"expert_id": EXPERT, "instruction": title}],
                    },
                ),
                201,
            )
            for title in ("第一阶段", "第二阶段")
        ]
        if os.environ.get("WORKBENCH_BROWSER") == "1":
            goal_url, artifact_id = browser_goal(client, a, project, *plans)
        else:
            new = expect_status(
                client.post(
                    group + "/goals",
                    headers=a,
                    json={"title": "API 两阶段", "stages": stages(*plans)},
                ),
                201,
            )
            assert not detail(client, a, group + "/threads")
            goal_url = group + "/goals/" + new["id"]
            expect_status(client.post(goal_url + "/start", headers=a), 200)
            first = latest_stage(client, a, goal_url, 0)
            expect_status(client.post(goal_url + "/advance", headers=a, json={"position": 1}), 409)
            artifact_id = approve_stage(client, a, group, first)
            expect_status(client.post(goal_url + "/advance", headers=a, json={"position": 1}), 200)
            latest_stage(client, a, goal_url, 1)
            expect_status(client.post(goal_url + "/advance", headers=a, json={"position": 2}), 200)
        assert len(calls) == 2
        finished = detail(client, member, goal_url)
        assert finished["status"] == "completed"
        assert finished["stages"][0]["evidence"][0]["artifact_id"] == artifact_id
        assert len(detail(client, a, group + "/threads")) == 2
        expect_status(client.post(goal_url + "/advance", headers=member, json={"position": 1}), 403)
        expect_status(client.get(other + "/goals/" + finished["id"], headers=member), 404)
        assert expect_status(
            client.post(goal_url + "/advance", headers=a, json={"position": 1}), 200
        ) == {
            **finished,
            "can_manage": True,
        }
    with octop_process(home, env, port) as client:
        member = login(client, "wb-member", password)
        assert detail(client, member, goal_url) == finished
