from __future__ import annotations

import os
import secrets
import socket
import sqlite3
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path

import pytest
from octop.workbench.octop_project_workbench.assets import MAX_UPLOAD, AssetError, AssetStore
from octop.workbench.octop_project_workbench.store import (
    SCHEMA,
    OwnerRequired,
    ProjectNotFound,
    ProjectStore,
    RequestConflict,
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
    post,
    task_status,
    wait_for,
)


@pytest.fixture
def workbench(tmp_path):
    store = ProjectStore(tmp_path / "workspace.sqlite3")
    store.initialize()
    a = store.create("1", "A")["id"]
    b = store.create("1", "B")["id"]
    store.add_member(a, "1", "2")
    store.enable_expert(a, "1", "ops")
    return store, AssetStore(store), a, b


def test_file_version_pins_context_and_dedup_checks_options(workbench):
    store, assets, a, b = workbench
    first = assets.upload(a, "1", "素材.txt", b"approved-old")
    other_project = assets.upload(b, "1", "other.txt", b"outside-private")
    expectation = {"format": "csv", "headers": ["name"]}
    original = store.create_message(
        a, "2", "@ops make it", request_id="same", version_ids=(first["id"],), delivery=expectation
    )
    latest = assets.upload(a, "2", "update.txt", b"newer-content", first["file_id"])
    assert latest["name"] == first["name"] and latest["version"] == 2
    assert assets.download(a, "2", first["id"]) == ("素材-v1.txt", b"approved-old")
    assert assets.download(a, "2", latest["id"]) == ("素材-v2.txt", b"newer-content")
    assert (
        store.create_message(
            a,
            "2",
            "@ops make it",
            request_id="same",
            version_ids=(first["id"],),
            delivery=expectation,
        )
        == original
    )
    with pytest.raises(RequestConflict):
        store.create_message(a, "2", "@ops make it", request_id="same", version_ids=(latest["id"],))
    with pytest.raises(RequestConflict):
        store.create_message(
            a,
            "2",
            "@ops make it",
            request_id="same",
            version_ids=(first["id"],),
            delivery={"format": "csv", "headers": ["other"]},
        )
    with pytest.raises(AssetError, match="not_found"):
        store.create_message(a, "1", "@ops outside", version_ids=(other_project["id"],))
    with pytest.raises(AssetError, match="attachments_require_dispatch"):
        store.create_message(a, "1", "plain message", version_ids=(first["id"],))
    binary = assets.upload(a, "1", "source.pdf", b"%PDF-1.7")
    with pytest.raises(AssetError, match="attachment_not_text"):
        store.create_message(a, "2", "@ops outside", version_ids=(binary["id"],))
    task = store.claim_task()
    context = store.context(task)
    assert context["attachments"] == [
        {"name": "素材.txt", "version": 1, "text": "approved-old", "truncated": False}
    ]
    assert context["delivery"] == expectation
    assert len(store.threads(a, "2")) == 1
    with pytest.raises(ProjectNotFound):
        assets.download(a, "3", first["id"])
    with pytest.raises(AssetError, match="not_found"):
        assets.download(a, "1", other_project["id"])
    with pytest.raises(AssetError, match="invalid_filename"):
        assets.upload(a, "1", "../outside.txt", b"x")
    with pytest.raises(AssetError, match="file_too_large"):
        assets.upload(a, "1", "big.txt", b"a" * (MAX_UPLOAD + 1))


def test_artifact_checks_provenance_and_owner_review(workbench):
    store, assets, a, b = workbench
    spec = {"format": "csv", "headers": ["name", "status"]}
    task = store.create_message(a, "2", "@ops report", delivery=spec)
    run = store.claim_task()
    with pytest.raises(AssetError, match="run_not_archivable"):
        assets.archive(a, "2", task["task_id"], run["run_id"])
    store.finish_task(run, result="name,status\nSynthetic,done")
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(
            pool.map(lambda _: assets.archive(a, "2", task["task_id"], run["run_id"]), range(8))
        )
    artifact = results[0]
    assert all(result["id"] == artifact["id"] for result in results)
    assert artifact["message_id"] == task["id"]
    assert artifact["thread_id"] == task["thread_id"]
    assert artifact["run_id"] == run["run_id"]
    assert artifact["review_state"] == "pending"
    assert all(check["passed"] for check in artifact["checks"])
    assert assets.download(a, "2", artifact["version_id"])[1] == b"name,status\nSynthetic,done\n"
    with pytest.raises(OwnerRequired):
        assets.review(a, "2", artifact["id"], True, "")
    with pytest.raises(AssetError, match="not_found"):
        assets.archive(b, "1", task["task_id"], run["run_id"])
    reviewed = assets.review(a, "1", artifact["id"], True, "checked")
    assert reviewed["reviewer_id"] == "1" and reviewed["review_state"] == "accepted"
    assert assets.review(a, "1", artifact["id"], True, "checked") == reviewed
    with pytest.raises(AssetError, match="already_reviewed"):
        assets.review(a, "1", artifact["id"], False, "second decision")

    bad = store.create_message(a, "2", "@ops missing column", delivery=spec)
    run = store.claim_task()
    store.finish_task(run, result="name\nMissing")
    blocked = assets.archive(a, "2", bad["task_id"], run["run_id"])
    assert blocked["checks"][1]["missing"] == ["status"]
    with pytest.raises(AssetError, match="checks_failed"):
        assets.review(a, "1", blocked["id"], True, "")
    assert (
        assets.review(a, "1", blocked["id"], False, "missing status")["review_state"] == "rejected"
    )


def test_projects_and_task_attempts_survive_asset_schema_upgrade(tmp_path):
    path = tmp_path / "0.3.sqlite3"
    with closing(sqlite3.connect(path)) as db, db:
        db.executescript(SCHEMA)
        db.execute("INSERT INTO projects VALUES ('legacy', '1', 'Legacy')")
        db.execute("PRAGMA user_version = 1")
    store = ProjectStore(path)
    store.initialize()
    assets = AssetStore(store)
    first = assets.upload("legacy", "1", "source.txt", b"old")
    again = ProjectStore(path)
    again.initialize()
    assert AssetStore(again).download("legacy", "1", first["id"])[1] == b"old"


def browser_assets(client, password, project, first, file_id):
    url = str(client.base_url).rstrip("/") + "/workspace"
    with sync_playwright() as driver:
        executable = os.environ.get("CHROMIUM_EXECUTABLE")
        options = {"executable_path": executable} if executable else {}
        with driver.chromium.launch(**options) as browser:
            page = browser.new_page(accept_downloads=True)
            a = login(client, "wb-owner", password)
            token = a["Authorization"].removeprefix("Bearer ")
            page.goto(url + "?project=" + project)
            page.evaluate("(token) => sessionStorage.setItem('auth_token', token)", token)
            page.reload()
            page.get_by_text("项目文件", exact=True).click()
            expect(page.get_by_role("button", name="下载 v1", exact=True)).to_be_visible()

            page.get_by_label("上传到").select_option(file_id)
            page.get_by_label("选择项目文件").set_input_files(
                {"name": "upload.txt", "mimeType": "text/plain", "buffer": b"browser-newer-only"}
            )
            page.get_by_role("button", name="上传文件").click()
            expect(page.get_by_role("button", name="下载 v3", exact=True)).to_be_visible()
            with page.expect_download() as download:
                page.get_by_role("button", name="下载 v1", exact=True).click()
            assert download.value.suggested_filename == "source-v1.txt"
            assert Path(download.value.path()).read_bytes() == b"A-first-only"

            fields = page.locator("#new-asset-options")
            fields.get_by_text("资料和交付格式（仅派单）", exact=True).click()
            fields.get_by_label("派单资料", exact=False).select_option([first])
            fields.get_by_label("成果格式").select_option("csv")
            fields.get_by_label("CSV 表头", exact=False).fill("姓名，状态")
            page.get_by_label("新讨论").fill(f"@{EXPERT} browser archive")
            page.get_by_role("button", name="发送消息").click()
            expect(page.get_by_role("button", name="查看任务", exact=False)).to_be_visible()
            expect(page.locator("#messages")).to_contain_text("测试样本", timeout=15_000)
            page.get_by_role("button", name="查看任务", exact=False).click()
            expect(page.get_by_role("button", name="source.txt · v1")).to_be_visible()
            page.get_by_role("button", name="归档成果", exact=True).click()
            expect(page.get_by_role("list", name="成果列表")).to_contain_text("CSV 表头：通过")
            page.get_by_role("button", name="确认通过").last.click()
            expect(page.get_by_role("status")).to_contain_text("成果已验收")
            assert "browser-newer-only" not in page.locator("#messages").inner_text()
            page.get_by_role("button", name="查看智能体会话").click()
            expect(page.get_by_role("region", name="智能体会话详情")).to_contain_text(
                "browser archive"
            )
            page.get_by_role("button", name="在原讨论继续派单").click()
            expect(page.get_by_label("回复", exact=True)).to_have_value(f"@{EXPERT} ")
            page.get_by_role("button", name="用于新派单").first.click()
            expect(fields.get_by_label("派单资料", exact=False)).to_be_visible()
            page.get_by_label("新讨论").fill(f"@{EXPERT} browser handoff")
            page.get_by_role("button", name="发送消息").click()
            expect(page.locator("#messages")).to_contain_text("已分析", timeout=15_000)
            page.get_by_role("button", name="查看任务", exact=False).click()
            expect(page.get_by_role("link", name="来源讨论")).to_be_visible()


def test_octop_assets_live(tmp_path):
    with closing(socket.socket()) as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    home = tmp_path / "files-instance"
    home.mkdir()
    password = "Workbench9" + secrets.token_hex(10)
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
        for user in ("wb-member", "wb-outsider"):
            expect_status(
                client.post("/api/users", headers=a, json={"username": user, "password": password}),
                201,
            )
        b = login(client, "wb-member", password)
        outsider = login(client, "wb-outsider", password)
        project = create_project(client, a, "project with assets")
        local = API + "/" + project
        external = API + "/" + create_project(client, outsider, "other project")
        expect_status(
            client.put(local + "/members", headers=a, json={"username": "wb-member"}), 204
        )
        expect_status(client.put(local + "/experts", headers=a, json={"expert_id": EXPERT}), 204)
        expect_status(
            client.post(
                "/api/admin/providers",
                headers=a,
                json={
                    "name": "assets-local-fixture",
                    "kind": "openai",
                    "api_key": "local-test-only",
                    "base_url": f"http://127.0.0.1:{model_port}/v1",
                    "models": [{"id": "gpt-4o-mini", "name": "fixture", "visibility": "all"}],
                },
            ),
            201,
        )
        upload = {"file": ("source.txt", b"A-first-only", "text/plain")}
        first = expect_status(client.post(local + "/files", headers=a, files=upload), 201)
        latest = expect_status(
            client.post(
                local + f"/files/{first['file_id']}/versions",
                headers=b,
                files={"file": ("source.txt", b"A-second-only", "text/plain")},
            ),
            201,
        )
        outside = expect_status(
            client.post(
                external + "/files",
                headers=outsider,
                files={"file": ("outside.txt", b"B-secret-only", "text/plain")},
            ),
            201,
        )
        assert latest["version"] == 2
        fpath = f"/file-versions/{first['id']}/download"
        assert client.get(local + fpath, headers=b).content == b"A-first-only"
        assert client.get(local + fpath, headers=outsider).status_code == 404
        assert client.get(external + fpath, headers=outsider).status_code == 404
        assert client.post(local + "/files", files=upload).status_code == 401

        thread = post(client, b, local + "/threads", "Synthetic work")
        discussion = local + "/threads/" + thread["id"]
        payload = {
            "body": f"@{EXPERT} produce CSV",
            "request_id": "asset-1",
            "delivery": {"format": "csv", "headers": ["姓名", "状态"]},
        }
        expect_status(
            client.post(discussion, headers=b, json={**payload, "version_ids": [outside["id"]]}),
            404,
        )
        sent = expect_status(
            client.post(discussion, headers=b, json={**payload, "version_ids": [first["id"]]}), 201
        )
        expect_status(
            client.post(discussion, headers=b, json={**payload, "version_ids": [latest["id"]]}), 409
        )
        assert (
            expect_status(
                client.post(discussion, headers=b, json={**payload, "version_ids": [first["id"]]}),
                201,
            )
            == sent
        )
        result = wait_for(lambda: task_status(client, b, discussion, "succeeded"))
        assert "测试样本" in result["result"]
        assert calls[-1]["attachments"] == [
            {"name": "source.txt", "version": 1, "text": "A-first-only", "truncated": False}
        ]
        artifact = expect_status(
            client.post(
                local + "/tasks/" + sent["task_id"] + "/artifacts",
                headers=b,
                json={"run_id": result["run_id"]},
            ),
            201,
        )
        review = local + "/artifacts/" + artifact["id"] + "/review"
        expect_status(client.post(review, headers=b, json={"accept": True}), 403)
        expect_status(client.get(local + "/artifacts", headers=outsider), 404)
        reviewed = expect_status(client.post(review, headers=a, json={"accept": True}), 200)
        assert reviewed["review_state"] == "accepted"
        assert reviewed["message_id"] == sent["id"] and reviewed["run_id"] == result["run_id"]

        if os.environ.get("WORKBENCH_BROWSER") == "1":
            browser_assets(client, password, project, first["id"], first["file_id"])
            assert calls[-1]["attachments"][0]["source"] == "accepted_project_artifact"
            assert "测试样本" in calls[-1]["attachments"][0]["text"]

    with octop_process(home, env, port) as client:
        b = login(client, "wb-member", password)
        assert client.get(local + fpath, headers=b).content == b"A-first-only"
        assert detail(client, b, local + "/artifacts")[-1]["review_state"] == "accepted"
