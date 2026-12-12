"""Consent boundaries tested against disposable Octop account and Workbench stores."""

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
from test_live_workbench import API, detail, expect_status, login, octop_process, post

BASE = "/api/project-workbench"
FRIENDS = BASE + "/friends"
INBOX = BASE + "/invitations"


@pytest.fixture(params=["sqlite", "postgres"])
def contact_deployment(tmp_path, request):
    with closing(socket.socket()) as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    home = tmp_path / "contact-deployment"
    home.mkdir()
    password = "Workbench9" + secrets.token_hex(12)
    env = {
        **{
            k: v
            for k, v in os.environ.items()
            if not k.startswith("OCTOP_DATABASE_") and k != "OCTOP_WORKBENCH_DATABASE_URL"
        },
        "OCTOP_HOME": str(home),
        "OCTOP_ADMIN_PASSWORD": password,
        "NO_PROXY": "127.0.0.1,localhost",
        "no_proxy": "127.0.0.1,localhost",
    }
    if request.param == "postgres":
        base, _ = request.getfixturevalue("postgres_cluster")
        env["OCTOP_WORKBENCH_DATABASE_URL"] = base + "/workbench_test"
    subprocess.run(
        [sys.executable, "-m", "octop", "init", "--yes", "--admin-username", "wb-owner"],
        env=env,
        check=True,
    )
    return home, env, port, password


def account(client, owner, password, username):
    expect_status(
        client.post("/api/users", headers=owner, json={"username": username, "password": password}),
        201,
    )
    return login(client, username, password)


def add_friend(client, a, b, name):
    request = expect_status(client.post(FRIENDS, headers=a, json={"username": name}), 201)
    path = FRIENDS + "/" + request["id"] + "/respond"
    expect_status(client.post(path, headers=b, json={"accept": True}), 200)
    return request["id"]


def test_friend_and_invite_permissions(contact_deployment):
    home, env, port, password = contact_deployment
    with octop_process(home, env, port) as client:
        a = login(client, "wb-owner", password)
        b = account(client, a, password, "wb-friend")
        c = account(client, a, password, "wb-other")
        d = account(client, a, password, "wb-declined")
        expect_status(client.get(FRIENDS), 401)
        expect_status(client.get(INBOX), 401)
        expect_status(client.post(FRIENDS, headers=a, json={"username": "wb-fr"}), 404)
        expect_status(client.post(FRIENDS, headers=a, json={"username": "wb-owner"}), 422)
        pending = expect_status(
            client.post(FRIENDS, headers=a, json={"username": "wb-friend"}), 201
        )
        assert set(pending) == {"id", "username", "available", "direction", "status"}
        assert len(detail(client, b, FRIENDS)) == 1
        assert detail(client, c, FRIENDS) == []
        f = pending["id"]
        decide = FRIENDS + "/" + f + "/respond"
        expect_status(client.post(decide, headers=a, json={"accept": True}), 404)
        expect_status(client.post(decide, headers=c, json={"accept": True}), 404)
        reverse = expect_status(client.post(FRIENDS, headers=b, json={"username": "wb-owner"}), 201)
        assert (
            reverse["id"] == f
            and reverse["direction"] == "received"
            and reverse["status"] == "pending"
        )
        expect_status(
            client.post(API, headers=a, json={"name": "not created", "friend_ids": [f]}), 404
        )
        assert detail(client, a, API) == []
        for _ in range(2):
            assert (
                expect_status(client.post(decide, headers=b, json={"accept": True}), 200)["status"]
                == "accepted"
            )

        declined = expect_status(
            client.post(FRIENDS, headers=a, json={"username": "wb-declined"}), 201
        )
        reject = FRIENDS + "/" + declined["id"] + "/respond"
        expect_status(client.post(reject, headers=d, json={"accept": False}), 200)
        expect_status(client.post(reject, headers=d, json={"accept": True}), 409)
        expect_status(
            client.post(
                API, headers=a, json={"name": "unavailable", "friend_ids": [declined["id"]]}
            ),
            404,
        )
        other = add_friend(client, a, c, "wb-other")

        created = expect_status(
            client.post(
                API,
                headers=a,
                json={
                    "name": "Synthetic private group",
                    "friend_ids": [f, f],
                    "preset_id": "cross-border-product-research",
                    "preset_role_ids": ["market"],
                },
            ),
            201,
        )
        project = API + "/" + created["id"]
        root = post(client, a, project + "/threads", "private synthetic discussion")["id"]
        request = project + "/invitations"
        (invite,) = detail(client, b, INBOX)
        assert invite == {
            "id": invite["id"],
            "project_name": "Synthetic private group",
            "inviter": "wb-owner",
        }
        assert detail(client, c, INBOX) == []
        assert detail(client, b, API) == []
        for path in [project, project + "/threads/" + root, project + "/files", request]:
            expect_status(client.get(path, headers=b), 404)
        address = INBOX + "/" + invite["id"] + "/respond"
        expect_status(client.post(address, headers=c, json={"accept": True}), 404)
        expect_status(client.post(address, headers=a, json={"accept": True}), 404)

        other_invites = expect_status(
            client.post(request, headers=a, json={"friend_ids": [other]}), 201
        )
        assert other_invites == expect_status(
            client.post(request, headers=a, json={"friend_ids": [other]}), 201
        )
        revoke = request + "/" + other_invites[0]["id"]
        expect_status(client.delete(revoke, headers=c), 404)
        for _ in range(2):
            expect_status(client.delete(revoke, headers=a), 204)
        assert detail(client, c, INBOX) == []
        expect_status(
            client.post(
                INBOX + "/" + other_invites[0]["id"] + "/respond", headers=c, json={"accept": True}
            ),
            409,
        )
        expect_status(client.get(project, headers=c), 404)

        for _ in range(2):
            assert (
                expect_status(client.post(address, headers=b, json={"accept": True}), 200)[
                    "project_id"
                ]
                == created["id"]
            )
        assert [item["username"] for item in detail(client, a, project)["members"]] == [
            "wb-owner",
            "wb-friend",
        ]
        expect_status(client.get(request, headers=b), 403)
        expect_status(client.post(request, headers=b, json={"friend_ids": [f]}), 403)
        assert (
            detail(client, b, project + "/threads/" + root)[0]["body"]
            == "private synthetic discussion"
        )

        again = expect_status(client.post(API, headers=a, json={"name": "Decline me"}), 201)
        invite_path = API + "/" + again["id"] + "/invitations"
        (rejected,) = expect_status(
            client.post(invite_path, headers=a, json={"friend_ids": [other]}), 201
        )
        rejected_path = INBOX + "/" + rejected["id"] + "/respond"
        assert (
            expect_status(client.post(rejected_path, headers=c, json={"accept": False}), 200)[
                "status"
            ]
            == "declined"
        )
        expect_status(client.get(API + "/" + again["id"], headers=c), 404)
        expect_status(client.post(rejected_path, headers=c, json={"accept": True}), 409)

    with octop_process(home, env, port) as client:
        a = login(client, "wb-owner", password)
        b = login(client, "wb-friend", password)
        c = login(client, "wb-other", password)
        assert detail(client, b, FRIENDS)[0]["status"] == "accepted"
        assert {i["status"] for i in detail(client, a, request)} == {"accepted", "revoked"}
        assert (
            detail(client, b, project + "/threads/" + root)[0]["body"]
            == "private synthetic discussion"
        )
        assert len(detail(client, b, project)["project_agents"]) == 1
        assert detail(client, c, INBOX) == []
        expect_status(client.get(project, headers=c), 404)


def test_friend_and_invite_browser(contact_deployment):
    if os.environ.get("WORKBENCH_BROWSER") != "1":
        pytest.skip("Set WORKBENCH_BROWSER=1 and build the Octop dashboard")
    home, env, port, password = contact_deployment
    executable = os.environ.get("CHROMIUM_EXECUTABLE")
    with (
        octop_process(home, env, port) as client,
        sync_playwright() as playwright,
        playwright.chromium.launch(
            **({"executable_path": executable} if executable else {})
        ) as browser,
    ):
        a = login(client, "wb-owner", password)
        b = account(client, a, password, "wb-friend")
        c = account(client, a, password, "wb-other")
        add_friend(client, a, c, "wb-other")

        def page(headers):
            expect_status(
                client.patch(
                    "/api/preferences",
                    headers=headers,
                    json={
                        "onboarding_completed": True,
                        "locale": "zh",
                    },
                ),
                200,
            )
            context = browser.new_context(locale="zh-CN", viewport={"width": 1200, "height": 900})
            token = headers["Authorization"].removeprefix("Bearer ")
            context.add_init_script(f"localStorage.setItem('auth_token', {json.dumps(token)});")
            tab = context.new_page()
            tab.set_default_timeout(15000)
            tab.goto(f"http://127.0.0.1:{port}/projects")
            expect(tab.get_by_role("button", name="好友与邀请")).to_be_visible()
            return tab

        def choose(tab, picker, label):
            src = tab.get_by_role("combobox", name=picker)
            src.locator("xpath=ancestor::div[contains(@class, 'octop-select-selector')]").click()
            tab.locator(
                ".octop-select-dropdown:visible .octop-select-item-option-content"
            ).get_by_text(label, exact=True).click()
            src.press("Escape")

        owner, friend = page(a), page(b)
        owner.get_by_role("button", name="好友与邀请").click()
        mine = owner.get_by_role("dialog", name="好友与邀请")
        mine.get_by_role("textbox", name="好友的完整 Octop 用户名").fill("wb-friend")
        mine.get_by_role("button", name="发送好友申请").click()
        expect(mine.get_by_text("待对方确认")).to_be_visible()
        friend.get_by_role("button", name="好友与邀请").click()
        inbox = friend.get_by_role("dialog", name="好友与邀请")
        inbox.get_by_role("button", name="接受好友").click()
        expect(inbox.get_by_text("已是好友")).to_be_visible()
        mine.get_by_role("button", name=re.compile(r"^刷\s*新$")).click()
        expect(mine.get_by_text("已是好友")).to_have_count(2)
        owner.keyboard.press("Escape")
        expect(mine).not_to_be_visible()

        owner.locator('[data-nav-key="project-groups"]').get_by_role(
            "button", name="新建群聊", exact=True
        ).click()
        owner.get_by_text("预设智能体团队", exact=True).click()
        owner.get_by_role("textbox", name="群聊名称").fill("好友与智能体测试群")
        dialog = owner.get_by_role("dialog", name="新建群聊")
        dialog.get_by_text("补充好友或智能体", exact=True).click()
        dialog.get_by_text("好友", exact=True).click()
        dialog.get_by_role("checkbox", name="wb-friend", exact=True).check()
        expect(dialog.get_by_text("等待接受 · 1 位好友", exact=True)).to_be_visible()
        owner.get_by_role("button", name="创建群聊", exact=True).click()
        expect(owner.get_by_role("heading", name="好友与智能体测试群")).to_be_visible()
        private_url = owner.url
        expect(owner.get_by_role("dialog", name="新建群聊")).not_to_be_visible()
        owner.get_by_role("button", name="查看群成员").click()
        roster = owner.get_by_label("已启用智能体")
        expect(roster.get_by_text("市场分析", exact=True)).to_be_visible()
        expect(owner.get_by_role("button", name="撤回邀请")).to_have_count(1)
        friend.goto(private_url)
        expect(friend.get_by_text("群聊或讨论不存在，或你没有访问权限。")).to_be_visible()
        friend.get_by_role("button", name="好友与邀请").click()
        inbox.get_by_role("tab", name="入群邀请").click()
        expect(
            inbox.get_by_text("接受后，你可以查看该项目已有的讨论、任务和文件。")
        ).to_be_visible()
        inbox.get_by_role("button", name="接受并入群").click()
        expect(friend.get_by_role("heading", name="好友与智能体测试群")).to_be_visible()
        owner.get_by_role("button", name="刷新邀请").click()
        expect(owner.get_by_text("已接受", exact=True)).to_be_visible()
        choose(owner, "选择要邀请的好友", "wb-other")
        owner.get_by_role("button", name="发送入群邀请").click()
        expect(owner.get_by_text("待确认", exact=True)).to_be_visible()
        owner.get_by_role("button", name="撤回邀请").click()
        expect(owner.get_by_text("已撤回", exact=True)).to_be_visible()
        assert detail(client, c, INBOX) == []
