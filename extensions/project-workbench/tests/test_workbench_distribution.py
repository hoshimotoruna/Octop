"""Acceptance against installed wheels, not the source checkout or import overrides."""

from __future__ import annotations

import json
import os
import secrets
import socket
import subprocess
import sys
import time
from contextlib import closing
from importlib.metadata import distribution, version
from pathlib import Path
from zipfile import ZipFile

import pytest
from playwright.sync_api import expect, sync_playwright
from test_chief_conversation import chief_model_fixture
from test_goals import approve_stage, latest_stage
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

WORKBENCH_URL = "OCTOP_WORKBENCH_DATABASE_URL"
WHEEL_ASSETS = [
    "index.html",
    "workbench.js",
    "workbench-assets.js",
    "workbench-chief.js",
    "workbench-goals.js",
    "workbench-sessions.js",
]


def test_clean_fork_wheel_contains_single_workbench():
    wheel = os.environ.get("WORKBENCH_FORK_WHEEL")
    if not wheel:
        pytest.skip("Run in a clean installed wheel environment with WORKBENCH_FORK_WHEEL")
    from importlib.metadata import PackageNotFoundError

    from octop.workbench.octop_project_workbench import extension

    import octop
    from octop.infra.extensions import load_extensions

    root = Path(sys.prefix).resolve()
    assert Path(octop.__file__).resolve().is_relative_to(root)
    assert Path(extension.__file__).resolve().is_relative_to(root)
    with pytest.raises(PackageNotFoundError):
        version("octop-project-workbench")
    installed = {p.as_posix() for p in distribution("octop").files}
    base = "octop/workbench/octop_project_workbench/"
    assert {"octop/dashboard/index.html", *(base + name for name in WHEEL_ASSETS)} <= installed
    assert not any(name.startswith("octop_project_workbench/") for name in installed)
    with ZipFile(wheel) as archive:
        for name in [*WHEEL_ASSETS, "extension.py"]:
            assert (
                archive.read(base + name) == (Path(extension.__file__).parent / name).read_bytes()
            )
    assert [ext.obj for ext in load_extensions() if ext.name == "project_workbench"] == [
        extension.extension
    ]


_RUNTIME = """
import json, sys
from pathlib import Path
from importlib.metadata import version
from octop import __file__ as server_path
from octop.infra.extensions import load_extensions
extensions = [e for e in load_extensions() if e.name == 'project_workbench']
assert len(extensions) == 1
assert Path(server_path).resolve().is_relative_to(Path(sys.prefix).resolve())
print(json.dumps([version('octop-project-workbench'), type(extensions[0].obj).__module__]))
"""


@pytest.mark.parametrize("postgres", [False, True], ids=["sqlite", "postgres"])
def test_upgrade_from_installed_092_preserves_state_and_does_not_redispatch(
    tmp_path, request, postgres
):
    old = os.environ.get("WORKBENCH_LEGACY_PYTHON")
    new = os.environ.get("WORKBENCH_UPGRADED_PYTHON")
    if not old or not new:
        pytest.skip(
            "Set WORKBENCH_LEGACY_PYTHON and WORKBENCH_UPGRADED_PYTHON to installed test venvs"
        )
    old, new = str(Path(old).absolute()), str(Path(new).absolute())
    assert old != new
    assert json.loads(
        subprocess.check_output([old, "-I", "-c", _RUNTIME], cwd=tmp_path, timeout=45)
    ) == ["0.9.2", "octop_project_workbench.extension"]
    assert json.loads(
        subprocess.check_output([new, "-I", "-c", _RUNTIME], cwd=tmp_path, timeout=45)
    ) == ["0.9.2", "octop.workbench.octop_project_workbench.extension"]
    home = tmp_path / "octop"
    home.mkdir()
    password = "Workbench1" + secrets.token_hex(12)
    env = {
        **{
            name: value
            for name, value in os.environ.items()
            if not name.startswith("OCTOP_DATABASE_") and name not in {WORKBENCH_URL, "PYTHONPATH"}
        },
        "OCTOP_HOME": str(home),
        "OCTOP_ADMIN_PASSWORD": password,
        "NO_PROXY": "127.0.0.1,localhost",
        "no_proxy": "127.0.0.1,localhost",
    }
    if postgres:
        base, _ = request.getfixturevalue("postgres_cluster")
        env[WORKBENCH_URL] = base + "/workbench_test"
    subprocess.run(
        [old, "-I", "-m", "octop", "init", "--yes", "--admin-username", "wb-owner"],
        env=env,
        cwd=tmp_path,
        check=True,
        timeout=90,
    )
    with closing(socket.socket()) as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    source_content = b"ORIGINAL-WORKBENCH-092"

    with chief_model_fixture() as (model_port, calls):
        with octop_process(home, env, port, installed_python=old) as client:
            owner = login(client, "wb-owner", password)
            for name in ("wb-member", "wb-outsider"):
                expect_status(
                    client.post(
                        "/api/users", headers=owner, json={"username": name, "password": password}
                    ),
                    201,
                )
            member = login(client, "wb-member", password)
            owner_id = detail(client, owner, "/api/auth/me")["id"]
            group = f"{API}/{create_project(client, owner, '0.9.2 升级项目')}"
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
                        "name": "bundled-upgrade-fixture",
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
            first = expect_status(
                client.post(
                    group + "/files",
                    headers=member,
                    files={"file": ("evidence.txt", source_content, "text/plain")},
                ),
                201,
            )
            second = expect_status(
                client.post(
                    group + f"/files/{first['file_id']}/versions",
                    headers=member,
                    files={"file": ("evidence.txt", b"UPDATED-VERSION", "text/plain")},
                ),
                201,
            )
            chief_path = group + "/chief/conversation"
            body = {"message": "准备升级检查", "request_id": "pre-upgrade-chief"}
            dialogue = expect_status(client.post(chief_path, headers=owner, json=body), 201)
            phase1 = expect_status(
                client.post(
                    group + "/chief/plans",
                    headers=owner,
                    json={
                        "goal": "验证原资料版本",
                        "source_ids": [first["id"]],
                        "assignments": [
                            {
                                "expert_id": EXPERT,
                                "instruction": "检查原始版本",
                                "version_ids": [first["id"]],
                            }
                        ],
                    },
                ),
                201,
            )
            goal = expect_status(
                client.post(
                    group + "/goals",
                    headers=owner,
                    json={
                        "title": "保留原验收",
                        "stages": [
                            {
                                "plan_id": phase1["id"],
                                "revision": phase1["revision"],
                                "criteria": "验收归档",
                                "require_artifacts": True,
                            }
                        ],
                    },
                ),
                201,
            )
            gpath = group + "/goals/" + goal["id"]
            expect_status(client.post(gpath + "/start", headers=owner), 200)
            stage = latest_stage(client, member, gpath, 0)
            artifact = approve_stage(client, owner, group, stage)
            completed = expect_status(
                client.post(gpath + "/advance", headers=owner, json={"position": 1}), 200
            )
            assert completed["status"] == "completed"
            assert completed["stages"][0]["evidence"][0]["artifact_id"] == artifact
            thread = group + "/threads/" + stage["thread_id"]
            old_history = detail(client, member, thread)
            task = stage["tasks"][0]
            task_path = group + "/tasks/" + task["task_id"]
            task_before = detail(client, member, task_path)
            assert calls[-1]["attachments"][0]["text"] == source_content.decode()
            assert len(calls) == 2

        # The upgrade is a change of installed wheel only: same Octop home and
        # workbench backend, original standalone entry point still installed.
        for index in range(2):
            with octop_process(home, env, port, installed_python=new) as client:
                owner = login(client, "wb-owner", password)
                member = login(client, "wb-member", password)
                outsider = login(client, "wb-outsider", password)
                assert detail(client, owner, "/api/auth/me")["id"] == owner_id
                assert detail(client, owner, gpath) == completed
                expect_status(client.get(gpath, headers=outsider), 404)
                expect_status(client.get(thread, headers=outsider), 404)
                expect_status(client.get(chief_path, headers=member), 403)
                assert detail(client, owner, chief_path) == dialogue
                assert (
                    expect_status(client.post(chief_path, headers=owner, json=body), 201)
                    == dialogue
                )
                assert detail(client, member, task_path) == task_before
                project_id = group.rsplit("/", 1)[1]
                discussion_url = f"/projects?project={project_id}&thread={stage['thread_id']}"
                native_page = client.get(discussion_url, headers=member)
                assert native_page.status_code == 200 and 'id="root"' in native_page.text
                index_response = client.get("/workspace", headers=member)
                assert index_response.status_code == 200 and "项目工作台" in index_response.text
                for script in WHEEL_ASSETS[1:]:
                    resource = client.get("/workspace/" + script, headers=member)
                    assert (
                        resource.status_code == 200
                        and "javascript" in resource.headers["content-type"]
                    )
                for file, contents in [(first, source_content), (second, b"UPDATED-VERSION")]:
                    download = group + f"/file-versions/{file['id']}/download"
                    assert client.get(download, headers=member).content == contents
                    expect_status(client.get(download, headers=outsider), 404)
                replay = expect_status(
                    client.post(gpath + "/advance", headers=owner, json={"position": 1}), 200
                )
                assert replay == completed
                if index == 0:
                    assert detail(client, member, thread) == old_history
                    time.sleep(1.1)
                    assert len(calls) == 2
                    sent = expect_status(
                        client.post(
                            thread,
                            headers=member,
                            json={"body": f"@{EXPERT} 升级后继续", "request_id": "post-upgrade"},
                        ),
                        201,
                    )
                    reply = wait_for(
                        lambda session=member: task_status(client, session, thread, "succeeded")
                    )
                    assert reply["task_id"] == sent["task_id"]
                    assert calls[-1]["expert_session"][-1]["answer"] == old_history[-1]["result"]
                else:
                    assert detail(client, member, thread)[:-1] == old_history
                    assert detail(client, member, thread)[-1]["id"] == sent["id"]
                    time.sleep(1.1)
                    if os.environ.get("WORKBENCH_BROWSER") == "1":
                        expect_status(
                            client.patch(
                                "/api/preferences",
                                headers=member,
                                json={"onboarding_completed": True, "locale": "zh"},
                            ),
                            200,
                        )
                        origin = str(client.base_url).rstrip("/")
                        token = member["Authorization"].removeprefix("Bearer ")
                        executable = os.environ.get("CHROMIUM_EXECUTABLE")
                        with (
                            sync_playwright() as driver,
                            driver.chromium.launch(
                                **({"executable_path": executable} if executable else {})
                            ) as browser,
                        ):
                            page = browser.new_page(locale="zh-CN")
                            page.add_init_script(
                                f"if (location.origin === {json.dumps(origin)}) "
                                f"localStorage.setItem('auth_token', {json.dumps(token)});"
                            )
                            page.goto(origin + discussion_url)
                            expect(page.get_by_role("log")).to_contain_text(
                                old_history[-1]["result"]
                            )
                            expect(page.get_by_role("log")).to_contain_text(
                                "专家已回写：升级后继续"
                            )
                            page.goto(
                                origin
                                + f"/projects?project={project_id}&view=goals&goal={goal['id']}"
                            )
                            expect(page.get_by_role("region", name="目标详情")).to_contain_text(
                                "保留原验收"
                            )
                            expect(page.get_by_role("button", name="启动第一阶段")).to_have_count(0)
                assert len(calls) == 3
    assert (home / "project-workbench" / "projects.sqlite3").is_file() is (not postgres)
