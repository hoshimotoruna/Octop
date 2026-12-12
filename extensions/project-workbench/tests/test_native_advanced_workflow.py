"""Exercise the native advanced views with three accounts and an installed extension."""

from __future__ import annotations

import json
import os
import re
import secrets
import socket
import subprocess
import sys
from contextlib import closing
from urllib.parse import parse_qs, urlparse

import pytest
from octop.workbench.octop_project_workbench.postgres import DATABASE_ENV
from playwright.sync_api import expect, sync_playwright
from test_goals import latest_stage
from test_live_workbench import (
    API,
    EXPERT,
    create_project,
    detail,
    expect_status,
    login,
    model_fixture,
    octop_process,
    task_status,
    wait_for,
)


@pytest.mark.parametrize("postgres", [False, True], ids=["sqlite", "postgres"])
def test_native_advanced_workflow(tmp_path, request, postgres):
    if os.environ.get("WORKBENCH_BROWSER") != "1":
        pytest.skip("Set WORKBENCH_BROWSER=1 and build the Octop dashboard")
    with closing(socket.socket()) as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    home = tmp_path / "native-advanced"
    home.mkdir()
    password = "Workbench92" + secrets.token_hex(12)
    env = {
        **{
            key: value
            for key, value in os.environ.items()
            if not key.startswith("OCTOP_DATABASE_") and key != DATABASE_ENV
        },
        "OCTOP_HOME": str(home),
        "OCTOP_ADMIN_PASSWORD": password,
        "NO_PROXY": "127.0.0.1,localhost",
        "no_proxy": "127.0.0.1,localhost",
    }
    if postgres:
        base, _ = request.getfixturevalue("postgres_cluster")
        env[DATABASE_ENV] = base + "/workbench_test"
    subprocess.run(
        [sys.executable, "-m", "octop", "init", "--yes", "--admin-username", "wb-owner"],
        env=env,
        check=True,
        timeout=90,
    )
    origin = f"http://127.0.0.1:{port}"
    executable = os.environ.get("CHROMIUM_EXECUTABLE")
    with (
        model_fixture() as (model_port, calls),
        sync_playwright() as driver,
        driver.chromium.launch(
            **({"executable_path": executable} if executable else {})
        ) as browser,
    ):

        def page_for(client, account, url):
            expect_status(
                client.patch(
                    "/api/preferences",
                    headers=account,
                    json={"onboarding_completed": True, "locale": "zh"},
                ),
                200,
            )
            token = account["Authorization"].removeprefix("Bearer ")
            context = browser.new_context(locale="zh-CN", viewport={"width": 1350, "height": 900})
            context.add_init_script(
                f"if (location.origin === {json.dumps(origin)}) "
                f"localStorage.setItem('auth_token', {json.dumps(token)});"
            )
            page = context.new_page()
            page.set_default_timeout(14000)
            page.goto(url)
            return page

        with octop_process(home, env, port) as client:
            owner = login(client, "wb-owner", password)
            for name in ("wb-member", "wb-guest"):
                expect_status(
                    client.post(
                        "/api/users", headers=owner, json={"username": name, "password": password}
                    ),
                    201,
                )
            member, guest = [login(client, name, password) for name in ("wb-member", "wb-guest")]
            project = create_project(client, owner, "原生高级工作流")
            other = create_project(client, guest, "外部项目")
            path, foreign = f"{API}/{project}", f"{API}/{other}"
            front = f"{origin}/projects?project={project}"
            expect_status(
                client.put(path + "/members", headers=owner, json={"username": "wb-member"}), 204
            )
            for url, principal, brief in [
                (path, owner, "CURRENT-ONLY"),
                (foreign, guest, "OTHER-ONLY"),
            ]:
                expect_status(
                    client.put(url + "/experts", headers=principal, json={"expert_id": EXPERT}), 204
                )
                expect_status(
                    client.put(url + "/brief", headers=principal, json={"body": brief}), 204
                )
            expect_status(
                client.post(
                    "/api/admin/providers",
                    headers=owner,
                    json={
                        "name": "native-advanced-fixture",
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
            page = page_for(client, owner, front)
            page.get_by_role("button", name="更多群聊操作").click()
            page.get_by_role("menuitem", name="助理分工", exact=True).click()
            page.get_by_role("button", name="新建分工草稿", exact=True).click()
            page.get_by_role("textbox", name="分工目标", exact=True).fill("专门生成草稿")
            page.get_by_role("button", name="生成分工草稿", exact=True).click()
            expect(page.get_by_role("textbox", name="第 1 项说明", exact=True)).to_have_value(
                "整理合成测试资料"
            )
            assert detail(client, owner, path + "/threads") == []
            page.get_by_role("textbox", name="第 1 项说明", exact=True).fill("人工修订后的任务")
            page.get_by_role("button", name="保存草稿", exact=True).click()
            dispatch = page.get_by_role("button", name="确认此版本并派单", exact=True)
            expect(dispatch).to_be_enabled()
            plan_id = parse_qs(urlparse(page.url).query)["plan"][0]
            plan_path = path + "/chief/plans/" + plan_id
            plan = detail(client, owner, plan_path)
            assert plan["revision"] == 2 and plan["tasks"] == []
            member_page = page_for(client, member, page.url)
            expect(member_page.get_by_text("人工修订后的任务", exact=True)).to_be_visible()
            expect(member_page.get_by_role("button", name="保存草稿", exact=True)).to_have_count(0)
            page.bring_to_front()
            dispatch.click()
            assert detail(client, owner, path + "/threads") == []
            page.get_by_role("button", name="确认派单", exact=True).click()
            expect(page.get_by_role("link", name="打开分工讨论串", exact=True)).to_be_visible()
            dispatched = detail(client, owner, plan_path)
            again = expect_status(
                client.post(plan_path + "/confirm", headers=owner, json={"revision": 2}), 200
            )
            assert again["tasks"] == dispatched["tasks"]
            assert len(detail(client, owner, path + "/threads")) == 1
            expect_status(client.get(plan_path, headers=guest), 404)

            for title in ("阶段甲草稿", "阶段乙草稿"):
                expect_status(
                    client.post(
                        path + "/chief/plans",
                        headers=owner,
                        json={
                            "goal": title,
                            "assignments": [{"expert_id": EXPERT, "instruction": title}],
                        },
                    ),
                    201,
                )
            page.get_by_role("button", name="更多群聊操作").click()
            page.get_by_role("menuitem", name="分阶段目标", exact=True).click()
            page.get_by_role("button", name="新建目标", exact=True).click()
            page.get_by_role("textbox", name="目标名称", exact=True).fill("双阶段浏览器验收")

            def select_draft(position, label):
                select = page.get_by_role("combobox", name=f"阶段 {position} 草稿", exact=True)
                select.click()
                expect(select).to_have_attribute("aria-expanded", "true")
                list_id = select.get_attribute("aria-controls")
                assert list_id
                dropdown = page.locator(".octop-select-dropdown").filter(
                    has=page.locator(f'[id="{list_id}"]')
                )
                dropdown.locator(".octop-select-item-option-content").get_by_text(
                    label + " · v1", exact=True
                ).click()

            select_draft(1, "阶段甲草稿")
            page.get_by_role("textbox", name="阶段 1 验收标准", exact=True).fill("需要已验收的证据")
            page.get_by_role("button", name="添加阶段", exact=True).click()
            select_draft(2, "阶段乙草稿")
            page.get_by_role("textbox", name="阶段 2 验收标准", exact=True).fill("审读文本即可")
            page.get_by_role("checkbox", name="阶段 2 需要已验收成果", exact=True).uncheck()
            page.get_by_role("button", name="保存目标", exact=True).click()
            start = page.get_by_role("button", name="启动第一阶段", exact=True)
            expect(start).to_be_enabled()
            goal_front = page.url
            goal_id = parse_qs(urlparse(goal_front).query)["goal"][0]
            goal_path = path + "/goals/" + goal_id
            assert len(detail(client, owner, path + "/threads")) == 1
            start.click()
            assert len(detail(client, owner, path + "/threads")) == 1
            page.get_by_role("button", name="确认执行", exact=True).click()
            first = latest_stage(client, owner, goal_path, 0)
            assert not detail(client, owner, goal_path)["stages"][1]["tasks"]
            advance = page.get_by_role("button", name="完成当前阶段", exact=True)
            expect(advance).to_be_disabled()
            member_page.goto(goal_front)
            expect(member_page.get_by_role("region", name="目标详情", exact=True)).to_be_visible()
            expect(
                member_page.get_by_role("button", name="完成当前阶段", exact=True)
            ).to_have_count(0)
            guest_page = page_for(client, guest, goal_front)
            expect(guest_page.get_by_text("群聊或讨论不存在，或你没有访问权限。")).to_be_visible()
            expect_status(client.get(goal_path, headers=guest), 404)

            page.bring_to_front()
            stage = page.get_by_role("article", name="阶段 1", exact=True)
            stage.get_by_role("link", name="查看任务", exact=True).click()
            page.get_by_role("button", name="归档成果", exact=True).click()
            expect(page).to_have_url(re.compile(r"view=assets&artifact=.+"))
            artifact_front = page.url
            artifact_id = parse_qs(urlparse(artifact_front).query)["artifact"][0]
            expect(page.get_by_role("button", name="用于后续派单", exact=True)).to_have_count(0)
            page.get_by_role("button", name="通过验收", exact=True).click()
            page.get_by_role("button", name="保存验收", exact=True).click()
            expect(page.get_by_role("button", name="用于后续派单", exact=True)).to_be_visible()

            page.goto(goal_front)
            expect(advance).to_be_enabled()
            advance.click()
            assert not detail(client, owner, goal_path)["stages"][1]["tasks"]
            page.get_by_role("button", name="确认执行", exact=True).click()
            latest_stage(client, owner, goal_path, 1)
            expect(advance).to_be_enabled(timeout=10000)
            advance.click()
            page.get_by_role("button", name="确认执行", exact=True).click()
            finished_goal = wait_for(
                lambda: (
                    record
                    if (record := detail(client, owner, goal_path))["status"] == "completed"
                    else None
                )
            )
            assert finished_goal["stages"][0]["evidence"][0]["artifact_id"] == artifact_id

            previous_count = len(detail(client, owner, path + "/tasks")["items"])
            page.goto(artifact_front)
            page.get_by_role("button", name="用于后续派单", exact=True).click()
            expect(page.get_by_text(re.compile("已带入成果："))).to_be_visible()
            thread_drawer = page.get_by_role("dialog", name="讨论串")
            expect(
                thread_drawer.get_by_role("button", name="发送回复", exact=True)
            ).to_be_disabled()
            assert len(detail(client, owner, path + "/tasks")["items"]) == previous_count
            thread_drawer.get_by_role("textbox", name="回复消息", exact=True).fill(f"@{EXPERT}")
            page.get_by_role("menuitem").filter(
                has_text=re.compile("运维|Ops|Operations", re.I)
            ).click()
            thread_drawer.get_by_role("textbox", name="回复消息", exact=True).fill(
                "按已验收成果续派"
            )
            thread_drawer.get_by_role("button", name="创建任务", exact=True).click()
            thread_id = first["thread_id"]
            discussion = path + "/threads/" + thread_id
            followup = wait_for(
                lambda: (
                    result
                    if (result := task_status(client, owner, discussion, "succeeded"))
                    and result["body"].endswith("按已验收成果续派")
                    else None
                )
            )
            assert calls[-1]["attachments"][0]["source"] == "accepted_project_artifact"
            assert calls[-1]["attachments"][0]["text"].strip() == "已分析：CURRENT-ONLY"
            assert "OTHER-ONLY" not in str(calls[-1])
            sent_message = thread_drawer.locator("article").filter(has_text="按已验收成果续派")
            sent_message.get_by_role("button", name="查看任务", exact=True).click()
            page.get_by_role("button", name="查看智能体会话", exact=True).click()
            expect(page.get_by_role("region", name="会话详情", exact=True)).to_be_visible()
            expect(page.get_by_text("按已验收成果续派", exact=True)).to_be_visible()
            session = parse_qs(urlparse(page.url).query)["session"][0]
            expect_status(client.get(path + "/sessions/" + session, headers=guest), 404)
            expect_status(client.get(foreign + "/sessions/" + session, headers=guest), 404)
            expect(page.get_by_role("link", name="查看原讨论", exact=True)).to_be_visible()
            page.get_by_role("button", name="在原讨论继续派单", exact=True).click()
            expect(thread_drawer.get_by_role("textbox", name="回复消息", exact=True)).to_have_value(
                ""
            )
            expect(thread_drawer.get_by_role("button", name="取消派单模式")).to_be_visible()
            expect(
                thread_drawer.get_by_role("button", name="创建任务", exact=True)
            ).to_be_disabled()
            assert detail(client, owner, discussion)[-1]["task_id"] == followup["task_id"]
            assert len(detail(client, owner, path + "/tasks")["items"]) == previous_count + 1
            assert client.get("/workspace").status_code == 200
            for context in browser.contexts:
                context.close()

        with octop_process(home, env, port) as client:
            owner = login(client, "wb-owner", password)
            assert detail(client, owner, goal_path) == finished_goal
            assert detail(client, owner, discussion)[-1]["task_id"] == followup["task_id"]
            assert client.get("/workspace").status_code == 200
