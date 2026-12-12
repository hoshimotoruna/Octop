"""Browser acceptance against the real Octop dashboard and extension."""

from __future__ import annotations

import json
import os
import re
import secrets
import socket
import subprocess
import sys
from contextlib import closing

import pytest
from playwright.sync_api import expect, sync_playwright
from test_chief_conversation import chief_model_fixture
from test_live_workbench import API, expect_status, login, octop_process


@pytest.mark.parametrize("database", ["sqlite", "postgres"])
def test_native_project_sidebar_and_chief(tmp_path, request, database):
    if os.environ.get("WORKBENCH_BROWSER") != "1":
        pytest.skip("Set WORKBENCH_BROWSER=1 and build the Octop dashboard")
    with closing(socket.socket()) as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    home = tmp_path / "native-instance"
    home.mkdir()
    password = "Workbench9" + secrets.token_hex(12)
    env = {
        **{
            key: value
            for key, value in os.environ.items()
            if not key.startswith("OCTOP_DATABASE_") and key != "OCTOP_WORKBENCH_DATABASE_URL"
        },
        "OCTOP_HOME": str(home),
        "OCTOP_ADMIN_PASSWORD": password,
        "NO_PROXY": "127.0.0.1,localhost",
        "no_proxy": "127.0.0.1,localhost",
    }
    if database == "postgres":
        base, _ = request.getfixturevalue("postgres_cluster")
        env["OCTOP_WORKBENCH_DATABASE_URL"] = base + "/workbench_test"
    subprocess.run(
        [sys.executable, "-m", "octop", "init", "--yes", "--admin-username", "wb-owner"],
        env=env,
        check=True,
    )

    root = f"http://127.0.0.1:{port}"
    first_message = "原生群聊消息"
    secret_message = "项目内讨论才可见"
    chief_turn_1 = "请为试用列三项检查"
    chief_turn_2 = "只保留会员可见性与任务结果"
    executable = os.environ.get("CHROMIUM_EXECUTABLE")
    with (
        sync_playwright() as playwright,
        playwright.chromium.launch(
            **({"executable_path": executable} if executable else {})
        ) as browser,
        chief_model_fixture() as (model_port, calls),
    ):

        def sign_in(client, username):
            context = browser.new_context(locale="zh-CN", viewport={"width": 1280, "height": 900})
            session = login(client, username, password)
            expect_status(
                client.patch(
                    "/api/preferences",
                    headers=session,
                    json={"onboarding_completed": True, "locale": "zh"},
                ),
                200,
            )
            token = session["Authorization"].removeprefix("Bearer ")
            # Seed the authentic token from the disposable server's normal API
            # login. Browser assertions exercise the dashboard after login.
            context.add_init_script(f"localStorage.setItem('auth_token', {json.dumps(token)});")
            page = context.new_page()
            page.set_default_timeout(12000)
            page.goto(root + "/projects")
            expect(page.locator('[data-nav-key="project-chief"]')).to_be_visible(timeout=20000)
            return page

        with octop_process(home, env, port) as client:
            owner_api = login(client, "wb-owner", password)
            for username in ("wb-member", "wb-outsider"):
                expect_status(
                    client.post(
                        "/api/users",
                        headers=owner_api,
                        json={"username": username, "password": password},
                    ),
                    201,
                )
            expect_status(
                client.post(
                    "/api/admin/providers",
                    headers=owner_api,
                    json={
                        "name": "workbench-native-fixture",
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
            owner = sign_in(client, "wb-owner")
            keys = owner.locator("[data-nav-key]").evaluate_all(
                "(items) => items.map(item => item.dataset.navKey)"
            )
            before = keys.index("chat")
            assert keys[before : before + 4] == [
                "chat",
                "project-groups",
                "project-chief",
                "experts",
            ]
            owner.locator('[data-nav-key="project-groups"]').get_by_role(
                "button", name="新建群聊"
            ).click()
            catalog = expect_status(client.get("/api/experts", headers=owner_api), 200)
            names = {item["id"]: item["label"]["zh"] for item in catalog}
            owner.get_by_text("自定义群聊", exact=True).click()
            owner.get_by_role("textbox", name="群聊名称").fill("原生试用群")

            def add_to_picker(picker, expert_ids):
                selector = owner.get_by_role("combobox", name=picker, exact=True)
                for expert_id in expert_ids:
                    if selector.get_attribute("aria-expanded") != "true":
                        selector.locator(
                            "xpath=ancestor::div[contains(@class, 'octop-select-selector')]"
                        ).click()
                    owner.locator(
                        ".octop-select-dropdown:visible .octop-select-item-option-content"
                    ).get_by_text(names[expert_id], exact=True).click()
                selector.press("Escape")

            dlg = owner.get_by_role("dialog", name="新建群聊")
            for expert_id in ("ops-engineer", "tencent-cvm-ops"):
                dlg.get_by_role("checkbox", name=names[expert_id], exact=True).check()
            expect(dlg.get_by_text("立即加入 · 2 个智能体", exact=True)).to_be_visible()
            dlg.get_by_role("button", name="创建智能体", exact=True).click()
            new_agent = owner.get_by_role("dialog", name="创建智能体", exact=True)
            new_agent.get_by_role("textbox", name="智能体名称").fill("小组校对员")
            new_agent.get_by_role("textbox", name="工作说明").fill("核对当前群里的资料。")
            new_agent.get_by_role("button", name="创建并选中").click()
            expect(dlg.get_by_text("立即加入 · 3 个智能体", exact=True)).to_be_visible()
            owner.get_by_role("button", name="创建群聊", exact=True).click()
            expect(owner.get_by_role("heading", name="原生试用群")).to_be_visible()
            owner.get_by_role("button", name="查看群成员").click()
            roster = owner.locator('[aria-label="已启用智能体"]')
            for expert_id in ("ops-engineer", "tencent-cvm-ops"):
                expect(roster).to_contain_text(names[expert_id])
            project = re.search(r"[?&]project=([a-f0-9]+)", owner.url).group(1)
            expect_status(
                client.put(
                    f"{API}/{project}/members", headers=owner_api, json={"username": "wb-member"}
                ),
                204,
            )
            owner.reload()
            owner.get_by_role("button", name="查看群成员").click()
            expect(roster).to_contain_text("小组校对员")
            expect(owner.get_by_text("wb-member", exact=True)).to_be_visible()
            owner.get_by_role("button", name="创建智能体", exact=True).click()
            modal = owner.get_by_role("dialog", name="创建群聊智能体")
            modal.get_by_role("textbox", name="智能体名称").fill("群资料员")
            modal.get_by_role("textbox", name="工作说明").fill("只整理当前项目指定的资料")
            modal.get_by_role("button", name="创建并加入群聊").click()
            expect(modal).not_to_be_visible()
            expect(roster).to_contain_text("群资料员")
            owner.get_by_role("dialog", name="成员与智能体").locator(".octop-drawer-close").click()
            owner.locator('[data-nav-key="project-groups"]').get_by_role(
                "button", name="新建群聊"
            ).click()
            owner.get_by_text("自定义群聊", exact=True).click()
            owner.get_by_role("textbox", name="群聊名称").fill("批量添加群")
            owner.get_by_role("button", name="创建群聊", exact=True).click()
            expect(owner.get_by_role("heading", name="批量添加群")).to_be_visible()
            owner.get_by_role("button", name="查看群成员").click()
            add_to_picker("为群聊选择智能体", ("ops-engineer", "tencent-cvm-ops"))
            owner.get_by_role("button", name="添加智能体", exact=True).click()
            for expert_id in ("ops-engineer", "tencent-cvm-ops"):
                expect(roster).to_contain_text(names[expert_id])
            owner.get_by_role("dialog", name="成员与智能体").locator(".octop-drawer-close").click()
            owner.locator('[data-nav-key="project-groups"]').get_by_role(
                "button", name="新建群聊"
            ).click()
            owner.get_by_text("预设智能体团队", exact=True).click()
            for role in ("市场分析", "竞品研究", "利润测算"):
                expect(owner.get_by_role("checkbox", name=role)).to_be_checked()
            expect(owner.get_by_role("textbox", name="群聊名称")).to_have_value("跨境选品团队")
            owner.get_by_role("checkbox", name="利润测算").uncheck()
            owner.get_by_role("textbox", name="群聊名称").fill("选品测试群")
            dlg.get_by_text("补充好友或智能体", exact=True).click()
            dlg.get_by_role("checkbox", name=names["ops-engineer"], exact=True).check()
            owner.get_by_role("button", name="创建群聊", exact=True).click()
            expect(owner.get_by_role("heading", name="选品测试群")).to_be_visible()
            owner.get_by_role("button", name="查看群成员").click()
            expect(roster).to_contain_text("市场分析")
            expect(roster).to_contain_text("竞品研究")
            expect(roster).to_contain_text(names["ops-engineer"])
            expect(roster).not_to_contain_text("利润测算")
            owner.get_by_role("dialog", name="成员与智能体").locator(".octop-drawer-close").click()
            preset_api = API + "/" + re.search(r"[?&]project=([a-f0-9]+)", owner.url).group(1)
            snapshot = expect_status(client.get(preset_api, headers=owner_api), 200)[
                "project_agents"
            ]
            assert (
                expect_status(client.get(preset_api + "/tasks", headers=owner_api), 200)["items"]
                == []
            )
            assert calls == []
            market_id = next(item["id"] for item in snapshot if item["name"] == "市场分析")
            owner.get_by_role("textbox", name="消息", exact=True).fill(
                f"@{market_id} 不要执行这条普通消息"
            )
            owner.get_by_role("button", name="发送", exact=True).click()
            expect(owner.get_by_role("log")).to_contain_text("不要执行这条普通消息")
            assert (
                expect_status(client.get(preset_api + "/tasks", headers=owner_api), 200)["items"]
                == []
            )
            owner.get_by_role("textbox", name="消息", exact=True).fill("@市场")
            owner.get_by_role("menuitem", name="市场分析", exact=True).click()
            composer = owner.get_by_role("textbox", name="消息", exact=True)
            expect(composer).to_have_value("@市场分析 ")
            expect(owner.get_by_role("button", name="发送", exact=True)).to_be_disabled()
            composer.press("End")
            owner.keyboard.insert_text("整理已提供的市场资料")
            # A native message and its task commit together even if the receipt is lost.
            receipts = []
            thread_endpoint = "**/api/project-workbench/projects/*/threads"

            def lose_receipt(route):
                if route.request.method != "POST":
                    route.continue_()
                    return
                receipts.append(route.request.post_data_json["request_id"])
                assert route.fetch().status == 201
                route.abort("failed")

            owner.route(thread_endpoint, lose_receipt)
            owner.get_by_role("button", name="发送", exact=True).click()
            expect(owner.get_by_text("暂时无法完成，请重试。", exact=True)).to_be_visible()
            expect(composer).to_have_value("@市场分析 整理已提供的市场资料")
            owner.unroute(thread_endpoint, lose_receipt)
            with owner.expect_request(
                lambda request: request.method == "POST" and request.url.endswith("/threads")
            ) as retry:
                owner.get_by_role("button", name="发送", exact=True).click()
            assert retry.value.post_data_json["request_id"] == receipts[0]
            reply = owner.get_by_role("article", name="市场分析的回复", exact=True)
            expect(reply).to_contain_text("专家已回写：整理已提供的市场资料", timeout=20000)
            expect(reply.get_by_text("已完成", exact=True)).to_be_visible()
            expect(reply).to_have_count(1)
            owner.reload()
            expect(reply).to_contain_text("专家已回写：整理已提供的市场资料")
            assert (
                len(
                    expect_status(client.get(preset_api + "/tasks", headers=owner_api), 200)[
                        "items"
                    ]
                )
                == 1
            )
            assert len(calls) == 1 and calls[-1]["tools"] is None
            owner.get_by_role("navigation", name="已加入的群聊").get_by_role(
                "button", name="原生试用群"
            ).click()

            owner.get_by_role("textbox", name="消息").fill(first_message)
            owner.get_by_role("button", name="发送", exact=True).click()
            expect(owner.get_by_role("log")).to_contain_text(first_message)
            owner.get_by_role("button", name="回复", exact=True).click()
            expect(owner).to_have_url(re.compile(r"/projects\?project=.+&thread=.+"))
            discussion_url = owner.url
            project_id = re.search(r"[?&]project=([a-f0-9]+)", discussion_url).group(1)
            group_api = f"{API}/{project_id}"

            member = sign_in(client, "wb-member")
            member.goto(discussion_url)
            member_api = login(client, "wb-member", password)
            expect_status(client.get(preset_api, headers=member_api), 404)
            expect(member.get_by_role("dialog", name="讨论串")).to_be_visible()
            member.get_by_role("dialog").locator(".octop-drawer-close").click()
            member.get_by_role("button", name="查看群成员").click()
            expect(member.get_by_role("button", name="创建智能体", exact=True)).to_have_count(0)
            expect(member.get_by_text("群资料员", exact=True)).to_be_visible()
            member.get_by_role("dialog").locator(".octop-drawer-close").click()
            member.set_viewport_size({"width": 390, "height": 844})
            member.get_by_role("button", name="回复", exact=True).click()
            discussion = member.get_by_role("dialog", name="讨论串")
            discussion.get_by_role("button", name="@智能体", exact=True).click()
            discussion.get_by_role("menuitem", name=names["ops-engineer"], exact=True).click()
            expect(discussion.get_by_role("button", name="发送", exact=True)).to_be_disabled()
            reply_composer = discussion.get_by_role("textbox", name="回复消息")
            expect(reply_composer).to_have_value(f"@{names['ops-engineer']} ")
            reply_composer.press("End")
            member.keyboard.insert_text(secret_message)
            discussion.get_by_role("button", name="发送", exact=True).click()
            owner.bring_to_front()
            expect(owner.get_by_role("dialog", name="讨论串").get_by_role("log")).to_contain_text(
                "专家已回写：" + secret_message, timeout=20000
            )
            existing = len(
                expect_status(client.get(group_api + "/tasks", headers=owner_api), 200)["items"]
            )
            assert existing == 1
            owner.get_by_role("dialog", name="讨论串").locator(".octop-drawer-close").click()

            owner.locator('[data-nav-key="project-chief"]').get_by_role(
                "button", name="助理"
            ).click()
            owner.get_by_role("combobox", name="选择项目").click()
            owner.locator(".octop-select-item-option-content").get_by_text(
                "原生试用群", exact=True
            ).click()
            chief_url = owner.url
            for message in (chief_turn_1, chief_turn_2):
                owner.get_by_role("textbox", name="给助理的消息").fill(message)
                owner.get_by_role("button", name="发送给助理").click()
                expect(owner.get_by_role("log")).to_contain_text("Chief 回复：" + message)
            assert calls[-1]["conversation"][0]["content"] == chief_turn_1
            assert secret_message not in str(calls[-1])
            assert not calls[-1]["tools"]
            owner.get_by_role("button", name="生成分工草稿").click()
            expect(owner.get_by_role("textbox", name="第 1 项说明")).to_have_value(
                "根据明确需求整理清单"
            )
            assert (
                len(
                    expect_status(client.get(group_api + "/tasks", headers=owner_api), 200)["items"]
                )
                == existing
            )
            owner.get_by_role("textbox", name="第 1 项说明").fill("核对审批后才派单")
            owner.get_by_role("button", name="保存修改").click()
            expect(owner.get_by_text("v2", exact=True)).to_be_visible()
            owner.get_by_role("button", name="确认并派单").click()
            owner.get_by_role("button", name="确认派单", exact=True).click()
            dispatched = owner.get_by_role("link", name="查看原讨论")
            expect(dispatched).to_be_visible()
            dispatched.click()
            expect(owner.get_by_role("dialog", name="讨论串").get_by_role("log")).to_contain_text(
                "专家已回写：核对审批后才派单", timeout=15000
            )
            assert (
                len(
                    expect_status(client.get(group_api + "/tasks", headers=owner_api), 200)["items"]
                )
                == existing + 1
            )

            outsider = sign_in(client, "wb-outsider")
            outsider.goto(discussion_url)
            expect(outsider.get_by_text("群聊或讨论不存在，或你没有访问权限。")).to_be_visible()
            expect(outsider.get_by_text(secret_message, exact=True)).to_have_count(0)
            member.goto(chief_url)
            expect(member.get_by_text("此项目不可用，或你不是项目管理员。")).to_be_visible()
            expect(member.get_by_text(chief_turn_1, exact=True)).to_have_count(0)

        with octop_process(home, env, port) as client:
            owner_api = login(client, "wb-owner", password)
            assert (
                expect_status(client.get(preset_api, headers=owner_api), 200)["project_agents"]
                == snapshot
            )
            owner.goto(chief_url)
            expect(owner.get_by_role("log")).to_contain_text("Chief 回复：" + chief_turn_2)
            owner.goto(discussion_url)
            expect(owner.get_by_role("dialog", name="讨论串").get_by_role("log")).to_contain_text(
                "专家已回写：" + secret_message
            )
            assert client.get("/workspace").status_code == 200
