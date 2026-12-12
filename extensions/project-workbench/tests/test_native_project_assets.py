"""Native project interface: pin a file version, dispatch, archive, review and recover."""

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
from octop.workbench.octop_project_workbench.migrate_postgres import migrate
from octop.workbench.octop_project_workbench.postgres import DATABASE_ENV
from playwright.sync_api import expect, sync_playwright
from test_chief_conversation import chief_model_fixture
from test_live_workbench import (
    API,
    EXPERT,
    create_project,
    detail,
    expect_status,
    login,
    octop_process,
)


@pytest.mark.parametrize("cutover", [False, True], ids=["sqlite", "migrated-postgres"])
def test_native_file_versions_task_history_and_artifact_review(tmp_path, request, cutover):
    if os.environ.get("WORKBENCH_BROWSER") != "1":
        pytest.skip("Set WORKBENCH_BROWSER=1 and build the Octop dashboard")
    with closing(socket.socket()) as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    home = tmp_path / "native-assets-instance"
    home.mkdir()
    password = "Workbench9" + secrets.token_hex(12)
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
    subprocess.run(
        [sys.executable, "-m", "octop", "init", "--yes", "--admin-username", "wb-owner"],
        env=env,
        check=True,
    )
    origin = f"http://127.0.0.1:{port}"
    executable = os.environ.get("CHROMIUM_EXECUTABLE")
    old, latest = b"OFFICE-PLAN-FIRST", b"OFFICE-PLAN-LATEST"
    instruction = "列出这份资料的会议节点"
    reviewed_note = "对照选定版本核对完毕"

    with (
        sync_playwright() as playwright,
        playwright.chromium.launch(
            **({"executable_path": executable} if executable else {})
        ) as browser,
        chief_model_fixture() as (model_port, calls),
    ):

        def page_for(client, name, url):
            session = login(client, name, password)
            expect_status(
                client.patch(
                    "/api/preferences",
                    headers=session,
                    json={"onboarding_completed": True, "locale": "zh"},
                ),
                200,
            )
            token = session["Authorization"].removeprefix("Bearer ")
            context = browser.new_context(
                locale="zh-CN",
                viewport={"width": 1280, "height": 900},
                accept_downloads=True,
            )
            context.add_init_script(
                f"if (location.origin === {json.dumps(origin)}) "
                f"localStorage.setItem('auth_token', {json.dumps(token)});"
            )
            page = context.new_page()
            page.set_default_timeout(12000)
            page.goto(url)
            return page

        with octop_process(home, env, port) as client:
            owner_api = login(client, "wb-owner", password)
            for name in ("wb-member", "wb-guest"):
                expect_status(
                    client.post(
                        "/api/users",
                        headers=owner_api,
                        json={"username": name, "password": password},
                    ),
                    201,
                )
            guest_api = login(client, "wb-guest", password)
            project = create_project(client, owner_api, "原生资料验收")
            other = create_project(client, guest_api, "另一个项目")
            project_api = f"{API}/{project}"
            front = f"{origin}/projects?project={project}"
            expect_status(
                client.put(
                    project_api + "/members",
                    headers=owner_api,
                    json={"username": "wb-member"},
                ),
                204,
            )
            expect_status(
                client.put(
                    project_api + "/experts",
                    headers=owner_api,
                    json={"expert_id": EXPERT},
                ),
                204,
            )
            expect_status(
                client.post(
                    f"{API}/{other}/files",
                    headers=guest_api,
                    files={"file": ("private.txt", b"OUTSIDE-MARKER", "text/plain")},
                ),
                201,
            )
            expect_status(
                client.post(
                    "/api/admin/providers",
                    headers=owner_api,
                    json={
                        "name": "workbench-native-assets-fixture",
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

            owner = page_for(client, "wb-owner", front)
            owner.get_by_role("tab", name="资料与成果").click()
            owner.get_by_label("上传项目文件", exact=True).set_input_files(
                {
                    "name": "brief.txt",
                    "mimeType": "text/plain",
                    "buffer": old,
                }
            )
            v1 = owner.get_by_role("button", name="下载 brief.txt · v1", exact=True)
            expect(v1).to_be_visible()
            owner.get_by_label("上传新版本：brief.txt", exact=True).set_input_files(
                {
                    "name": "brief.txt",
                    "mimeType": "text/plain",
                    "buffer": latest,
                }
            )
            expect(
                owner.get_by_role("button", name="下载 brief.txt · v2", exact=True)
            ).to_be_visible()
            with owner.expect_download() as version_download:
                v1.click()
            assert version_download.value.path().read_bytes() == old

            owner.get_by_role("tab", name="聊天", exact=True).click()
            owner.get_by_role("textbox", name="消息", exact=True).fill(f"@{EXPERT}")
            owner.get_by_role("menuitem").filter(
                has_text=re.compile("运维|Ops|Operations", re.I)
            ).click()
            owner.get_by_role("textbox", name="消息", exact=True).press("End")
            owner.keyboard.insert_text(instruction)
            owner.get_by_role("button", name="任务资料与交付格式").click()
            sources = owner.get_by_role("combobox", name="派单资料版本", exact=True)
            sources.click()
            owner.locator(".octop-select-item-option-content").get_by_text(
                "brief.txt · v1", exact=True
            ).click()
            owner.get_by_role("textbox", name="消息", exact=True).click()
            owner.get_by_role("button", name="发送", exact=True).click()
            expect(owner.get_by_role("log")).to_contain_text(
                "专家已回写：" + instruction, timeout=20000
            )
            owner.get_by_role("button", name="回复", exact=True).last.click()
            expect(owner).to_have_url(re.compile(r"/projects\?project=.+&thread=.+"))
            thread_url = owner.url
            assert len(calls) == 1
            assert calls[0]["attachments"][0]["text"] == old.decode()
            assert latest.decode() not in str(calls[0])
            assert "OUTSIDE-MARKER" not in str(calls[0])
            assert not calls[0]["tools"]

            owner.get_by_role("dialog", name="讨论串").get_by_role(
                "button", name="查看任务", exact=True
            ).click()
            expect(owner.get_by_role("heading", name="项目任务", exact=True)).to_be_visible()
            expect(owner.get_by_text("执行记录", exact=True)).to_be_visible()
            assert owner.get_by_role("link", name="查看原讨论", exact=True).get_attribute(
                "href"
            ) == (urlparse(thread_url).path + "?" + urlparse(thread_url).query)
            owner.get_by_role("button", name="归档成果", exact=True).click()
            expect(owner).to_have_url(re.compile(r"view=assets&artifact=.+"))
            artifact_url = owner.url
            artifact_id = parse_qs(urlparse(artifact_url).query)["artifact"][0]
            expect(owner.get_by_role("button", name="下载成果", exact=True)).to_be_visible()
            member = page_for(client, "wb-member", artifact_url)
            expect(member.get_by_role("button", name="下载成果", exact=True)).to_be_visible()
            expect(member.get_by_role("button", name="通过验收", exact=True)).to_have_count(0)
            guest = page_for(client, "wb-guest", artifact_url)
            expect(guest.get_by_text("群聊或讨论不存在，或你没有访问权限。")).to_be_visible()
            expect(guest.get_by_role("button", name="下载成果", exact=True)).to_have_count(0)

            owner.bring_to_front()
            owner.get_by_role("button", name="通过验收", exact=True).click()
            owner.get_by_role("textbox", name="验收备注", exact=True).fill(reviewed_note)
            owner.get_by_role("button", name="保存验收", exact=True).click()
            expect(owner.get_by_text("验收备注：" + reviewed_note, exact=True)).to_be_visible()
            artifact = next(
                row
                for row in detail(client, owner_api, project_api + "/artifacts")
                if row["id"] == artifact_id
            )
            assert artifact["review_state"] == "accepted"
            version_path = project_api + f"/file-versions/{artifact['version_id']}/download"
            expect_status(client.get(version_path, headers=guest_api), 404)
            with owner.expect_download() as output_download:
                owner.get_by_role("button", name="下载成果", exact=True).click()
            assert output_download.value.path().read_text().strip() == "专家已回写：" + instruction

        if cutover:
            base, _ = request.getfixturevalue("postgres_cluster")
            dsn = base + "/workbench_test"
            migrate(home / "project-workbench" / "projects.sqlite3", dsn, dry_run=False)
            env[DATABASE_ENV] = dsn
        with octop_process(home, env, port) as client:
            owner.goto(artifact_url)
            expect(owner.get_by_text("验收备注：" + reviewed_note, exact=True)).to_be_visible()
            owner.goto(thread_url)
            expect(owner.get_by_role("dialog", name="讨论串").get_by_role("log")).to_contain_text(
                "专家已回写：" + instruction
            )
            assert client.get("/workspace").status_code == 200
