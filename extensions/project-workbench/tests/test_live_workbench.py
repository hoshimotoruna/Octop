"""Run against an installed extension, a real Octop process and a local model fixture."""

from __future__ import annotations

import json
import os
import secrets
import shutil
import socket
import sqlite3
import subprocess
import sys
import time
from collections.abc import Iterator
from contextlib import closing, contextmanager, suppress
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import urlparse

import httpx
import pytest
from octop.workbench.octop_project_workbench.migrate_postgres import migrate
from octop.workbench.octop_project_workbench.postgres import DATABASE_ENV
from playwright.sync_api import expect, sync_playwright

API = "/api/project-workbench/projects"
EXPERT = "ops-engineer"


def wait_for(callback, timeout=25):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = callback()
        if result:
            return result
        time.sleep(0.2)
    pytest.fail("Timed out waiting for Octop")


@contextmanager
def octop_process(home, env, port, *, installed_python=None):
    log = home / "test-server.log"
    python = [installed_python, "-I"] if installed_python else [sys.executable]
    with log.open("ab") as output:
        proc = subprocess.Popen(
            [*python, "-m", "octop", "run", "--host", "127.0.0.1", "--port", str(port)],
            env=env,
            cwd=home.parent if installed_python else None,
            stdout=output,
            stderr=subprocess.STDOUT,
        )
        try:
            with httpx.Client(base_url=f"http://127.0.0.1:{port}", trust_env=False) as client:

                def healthy():
                    if proc.poll() is not None:
                        pytest.fail(log.read_text()[-5000:])
                    try:
                        return client.get("/api/health", timeout=1).is_success
                    except httpx.TransportError:
                        return False

                wait_for(healthy)
                yield client
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)


@contextmanager
def model_fixture() -> Iterator[tuple[int, list[dict]]]:
    """Records real provider requests but never calls an external model."""
    calls: list[dict] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            messages = body["messages"]
            context = json.loads(messages[-1]["content"])
            calls.append({"system": messages[0]["content"], **context, "tools": body.get("tools")})
            planning = "goal" in context and "experts" in context
            instruction = context.get("instruction", "")
            if instruction == "parallel-fail":
                time.sleep(5)
            if instruction in {"simulate failure", "parallel-fail"}:
                self.send_response(400)
                result = {
                    "error": {"message": "PRIVATE_PROVIDER_ERROR", "type": "invalid_request_error"}
                }
            else:
                if instruction == "answer in A":
                    time.sleep(1.2)
                if instruction == "hold the worker":
                    time.sleep(5)
                self.send_response(200)
                if planning:
                    answer = json.dumps(
                        {
                            "assignments": [
                                {
                                    "expert": 99 if context["goal"] == "bad suggestion" else 1,
                                    "instruction": "整理合成测试资料",
                                    "sources": [1] if context.get("sources") else [],
                                    "format": "md",
                                }
                            ]
                        },
                        ensure_ascii=False,
                    )
                else:
                    answer = "已分析：" + context["project_brief"]
                if (context.get("delivery") or {}).get("format") == "csv":
                    answer = "姓名,状态\n测试样本,完成"
                result = {
                    "id": "chatcmpl-workbench-test",
                    "object": "chat.completion",
                    "created": int(time.time()),
                    "model": body["model"],
                    "choices": [
                        {
                            "index": 0,
                            "message": {"role": "assistant", "content": answer},
                            "finish_reason": "stop",
                        }
                    ],
                    "usage": {"prompt_tokens": 12, "completion_tokens": 5, "total_tokens": 17},
                }
            data = json.dumps(result).encode()
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            with suppress(BrokenPipeError, ConnectionResetError):
                self.wfile.write(data)

        def log_message(self, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server.server_port, calls
        finally:
            server.shutdown()
            thread.join()


@contextmanager
def record_real_inference(provider: str):
    """Forward real requests to the local model and retain synthetic inputs for assertions."""
    calls: list[dict] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            if self.path != "/v1/chat/completions":
                self.send_error(404)
                return
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            with httpx.Client(trust_env=False, timeout=75) as client:
                result = client.post(provider.rstrip("/") + "/chat/completions", json=body)
            calls.append({"input": body, "response": result.json(), "status": result.status_code})
            self.send_response(result.status_code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(result.content)))
            self.end_headers()
            with suppress(BrokenPipeError, ConnectionResetError):
                self.wfile.write(result.content)

        def log_message(self, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/v1", calls
        finally:
            server.shutdown()
            thread.join()


def expect_status(response, status):
    assert response.status_code == status, response.text
    return response.json() if status != 204 else None


def login(client, username, password):
    body = expect_status(
        client.post("/api/auth/login", json={"username": username, "password": password}), 200
    )
    return {"Authorization": "Bearer " + body["access_token"]}


def create_project(client, session, name):
    return expect_status(client.post(API, json={"name": name}, headers=session), 201)["id"]


def post(client, session, path, body):
    return expect_status(client.post(path, headers=session, json={"body": body}), 201)


def detail(client, session, path):
    return expect_status(client.get(path, headers=session), 200)


def task_status(client, session, path, state):
    messages = detail(client, session, path)
    item = messages[-1]
    if item["status"] in ("succeeded", "failed"):
        assert item["status"] == state, item
        return item
    return None


def browser_acceptance(client, password, a_path, b_path, a_thread, executable):
    url = str(client.base_url) + "/workspace"

    def login_page(page, username, *, remember=True):
        # Authenticate with the real Octop API, then use the same token storage
        # as the dashboard. This test does not depend on a login widget.
        token = login(client, username, password)["Authorization"].removeprefix("Bearer ")
        page.goto(url)
        page.evaluate(
            """([remember, token]) => {
                (remember ? localStorage : sessionStorage).setItem('auth_token', token);
            }""",
            [remember, token],
        )
        page.reload()

    a_id, b_id = (path.rsplit("/", 1)[-1] for path in (a_path, b_path))
    with sync_playwright() as playwright:
        launch_args = {"executable_path": executable} if executable else {}
        with playwright.chromium.launch(**launch_args) as browser:
            owner = browser.new_page()
            login_page(owner, "wb-owner")
            owner.goto(url)
            owner.get_by_label("项目名称").fill("browser project")
            owner.get_by_role("button", name="创建项目").click()
            expect(owner.get_by_role("heading", name="browser project")).to_be_visible()
            owner.reload()
            expect(owner.get_by_role("heading", name="browser project")).to_be_visible()

            guest = browser.new_page()
            login_page(guest, "wb-guest", remember=False)
            guest.goto(f"{url}?project={a_id}")
            expect(guest.get_by_role("status")).to_contain_text("没有访问权限")
            expect(guest.locator("#group")).to_be_hidden()
            expect(guest.get_by_text("project A", exact=True)).to_have_count(0)

            owner.goto(f"{url}?project={a_id}")
            expect(owner.get_by_role("heading", name="project A")).to_be_visible()
            owner.get_by_text("项目管理", exact=True).click()
            owner.get_by_label("已有 Octop 用户名").fill("wb-guest")
            owner.get_by_role("button", name="添加成员").click()
            expect(owner.locator("#members")).to_contain_text("wb-guest")
            guest.reload()
            expect(guest.get_by_role("heading", name="project A")).to_be_visible()
            expect(guest.locator("#manage")).to_be_hidden()
            guest.get_by_label("新讨论").fill("browser group message")
            guest.get_by_role("button", name="发送消息").click()
            expect(guest.get_by_role("heading", name="讨论串")).to_be_visible()
            guest.get_by_role("button", name="@运维工程师 Ops").last.click()
            expect(guest.get_by_label("回复", exact=True)).to_have_value(f"@{EXPERT} ")
            guest.get_by_label("回复", exact=True).fill(f"@{EXPERT} browser reply")
            guest.get_by_role("button", name="发送回复").click()
            expect(guest.locator("#messages")).to_contain_text(
                "已分析：A-only-material", timeout=15_000
            )

            # The server receives the message, but the browser loses the HTTP response.
            a = login(client, "wb-owner", password)
            old_ids = {item["id"] for item in detail(client, a, a_path + "/tasks")["items"]}
            replay_ids = []

            def lose_response(route):
                if route.request.method != "POST":
                    route.continue_()
                    return
                replay_ids.append(route.request.post_data_json["request_id"])
                assert route.fetch().status == 201
                route.abort("failed")

            route_pattern = "**/api/project-workbench/projects/*/threads"
            guest.route(route_pattern, lose_response)
            guest.get_by_label("新讨论").fill(f"@{EXPERT} browser uncertain")
            guest.get_by_role("button", name="发送消息").click()
            expect(guest.get_by_role("status")).not_to_be_empty()
            expect(guest.get_by_label("新讨论")).to_have_value(f"@{EXPERT} browser uncertain")
            guest.unroute(route_pattern, lose_response)

            with guest.expect_request(
                lambda request: request.method == "POST" and request.url.endswith("/threads")
            ) as retry:
                guest.get_by_role("button", name="发送消息").click()
            assert retry.value.post_data_json["request_id"] == replay_ids[0]
            expect(guest.locator("#messages")).to_contain_text(
                "已分析：A-only-material", timeout=15_000
            )
            current_tasks = detail(client, a, a_path + "/tasks")["items"]
            assert len({item["id"] for item in current_tasks} - old_ids) == 1

            guest.get_by_role("button", name="查看任务").last.click()
            expect(guest.get_by_role("heading", name="任务详情")).to_be_visible()
            expect(guest.get_by_role("list", name="执行记录")).to_contain_text("第 1 次 · 已完成")
            expect(guest.get_by_role("link", name="回到原讨论串")).to_be_visible()

            guest.goto(f"{url}?project={b_id}&thread={a_thread}")
            expect(guest.get_by_role("status")).to_contain_text("没有访问权限")
            expect(guest.get_by_text("A-only-material")).to_have_count(0)


def test_live_workbench(tmp_path):
    with closing(socket.socket()) as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    home = tmp_path / "instance"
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
    # Simulate upgrading 0.1.0 without changing its existing project ownership.
    old_db = home / "project-workbench" / "projects.sqlite3"
    old_db.parent.mkdir()
    with closing(sqlite3.connect(old_db)) as db, db:
        db.execute(
            "CREATE TABLE projects (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL)"
        )
        db.execute(
            "INSERT INTO projects VALUES ('legacy-project', '1', 'Before extension upgrade')"
        )

    with model_fixture() as (model_port, calls):
        with octop_process(home, env, port) as client:
            a = login(client, "wb-owner", password)
            for name in ["wb-member", "wb-guest"]:
                expect_status(
                    client.post(
                        "/api/users", headers=a, json={"username": name, "password": password}
                    ),
                    201,
                )
            b = login(client, "wb-member", password)
            outsider = login(client, "wb-guest", password)
            expect_status(client.get(API), 401)
            assert "项目工作台" in client.get("/workspace").text
            assert "workbench" in client.get("/workspace/workbench.js").text
            assert detail(client, a, API + "/legacy-project")["name"] == "Before extension upgrade"
            expect_status(client.get(API + "/legacy-project", headers=b), 404)
            expect_status(
                client.post(
                    API,
                    headers=a,
                    json={"name": "Rejected roster", "expert_ids": [EXPERT, "unlisted"]},
                ),
                404,
            )
            assert [p["name"] for p in detail(client, a, API)] == ["Before extension upgrade"]
            preset_url = "/api/project-workbench/team-presets"
            expect_status(client.get(preset_url), 401)
            presets = {item["id"]: item for item in detail(client, a, preset_url)}
            assert set(presets) == {
                "cross-border-product-research",
                "content-planning",
                "product-delivery",
            }
            preset = presets["cross-border-product-research"]
            assert [role["id"] for role in preset["roles"]] == ["market", "competitors", "margin"]
            assert all("instructions" not in role for role in preset["roles"])
            for body, expected in (
                ({"preset_id": "missing"}, 404),
                ({"preset_id": preset["id"], "preset_role_ids": []}, 422),
                ({"preset_id": preset["id"], "preset_role_ids": ["unknown"]}, 422),
                ({"preset_role_ids": ["market"]}, 422),
                ({"preset_id": preset["id"], "expert_ids": ["unlisted"]}, 404),
            ):
                expect_status(
                    client.post(API, headers=a, json={"name": "Rejected team", **body}),
                    expected,
                )
            assert [p["name"] for p in detail(client, a, API)] == ["Before extension upgrade"]
            a_path = API + "/" + create_project(client, a, "project A")
            b_path = API + "/" + create_project(client, b, "project B")
            assert [p["name"] for p in detail(client, b, API)] == ["project B"]
            expect_status(client.get(a_path, headers=b), 404)
            expect_status(client.get(b_path, headers=a), 404)

            expect_status(
                client.put(a_path + "/members", headers=a, json={"username": "wb-member"}), 204
            )
            assert {p["name"] for p in detail(client, b, API)} == {"project A", "project B"}
            expect_status(
                client.put(a_path + "/members", headers=b, json={"username": "wb-guest"}), 403
            )
            expect_status(
                client.put(a_path + "/members", headers=a, json={"username": "no-such-user"}), 404
            )
            expect_status(client.put(a_path + "/brief", headers=b, json={"body": "tamper"}), 403)
            for path, owner, letter in [(a_path, a, "A"), (b_path, b, "B")]:
                expect_status(
                    client.put(
                        path + "/brief", headers=owner, json={"body": f"{letter}-only-material"}
                    ),
                    204,
                )

            a_id = post(client, a, a_path + "/threads", "A-only-discussion")["id"]
            b_id = post(client, b, b_path + "/threads", "B-only-discussion")["id"]
            ta, tb = a_path + "/threads/" + a_id, b_path + "/threads/" + b_id
            post(client, b, ta, "member reply")
            assert detail(client, a, ta)[1]["author"] == "wb-member"
            for path in [a_path, a_path + "/threads", ta, b_path, tb]:
                expect_status(client.get(path, headers=outsider), 404)
            expect_status(client.post(ta, headers=outsider, json={"body": "outside"}), 404)
            expect_status(client.get(a_path + "/threads/" + b_id, headers=b), 404)
            expect_status(
                client.post(b_path + "/threads/" + a_id, headers=b, json={"body": "wrong thread"}),
                404,
            )

            assert any(e["id"] == EXPERT for e in detail(client, a, "/api/experts"))
            expect_status(
                client.put(a_path + "/experts", headers=b, json={"expert_id": EXPERT}), 403
            )
            expect_status(client.post(ta, headers=b, json={"body": f"@{EXPERT} not enabled"}), 422)
            assert len(detail(client, a, ta)) == 2
            batch_path = a_path + "/experts/batch"
            roster = [EXPERT, "tencent-cvm-ops", "tencent-cvm-ops"]
            expect_status(client.put(batch_path, headers=b, json={"expert_ids": roster}), 403)
            expect_status(
                client.put(batch_path, headers=outsider, json={"expert_ids": roster}), 404
            )
            expect_status(
                client.put(batch_path, headers=a, json={"expert_ids": [EXPERT, "unlisted"]}), 404
            )
            assert detail(client, a, a_path)["expert_ids"] == []
            for _ in range(2):
                expect_status(client.put(batch_path, headers=a, json={"expert_ids": roster}), 204)
            assert detail(client, a, a_path)["expert_ids"] == sorted({EXPERT, "tencent-cvm-ops"})
            assert detail(client, b, b_path)["expert_ids"] == []

            project = expect_status(
                client.post(
                    API,
                    headers=a,
                    json={"name": "All roles", "preset_id": preset["id"], "preset_locale": "en"},
                ),
                201,
            )
            preset_path = API + "/" + project["id"]
            preset_group = detail(client, a, preset_path)
            assert {role["name"] for role in preset_group["project_agents"]} == {
                "Market analyst",
                "Competitor researcher",
                "Margin analyst",
            }
            assert detail(client, a, preset_path + "/tasks")["items"] == []
            expect_status(client.get(preset_path, headers=b), 404)
            agent_id = preset_group["project_agents"][0]["id"]
            expect_status(client.post(tb, headers=b, json={"body": f"@{agent_id} not yours"}), 422)

            new_agent = {
                "name": "项目资料员",
                "instructions": "ROLE-CHECK-A-ONLY：整理项目里指定的资料。",
            }
            expect_status(client.post(a_path + "/agents", headers=b, json=new_agent), 403)
            expect_status(client.post(a_path + "/agents", headers=outsider, json=new_agent), 404)
            created_agent = expect_status(
                client.post(a_path + "/agents", headers=a, json=new_agent), 201
            )
            same = expect_status(client.post(a_path + "/agents", headers=a, json=new_agent), 201)
            assert same == created_agent
            expect_status(
                client.post(
                    a_path + "/agents", headers=a, json={**new_agent, "instructions": "different"}
                ),
                409,
            )
            assert detail(client, b, a_path)["project_agents"] == [created_agent]
            assert detail(client, b, b_path)["project_agents"] == []
            custom_id = created_agent["id"]
            assert custom_id in detail(client, b, a_path)["expert_ids"]
            assert detail(client, a, a_path + "/tasks")["items"] == []
            expect_status(
                client.put(b_path + "/experts/batch", headers=b, json={"expert_ids": [custom_id]}),
                404,
            )
            expect_status(
                client.post(tb, headers=b, json={"body": f"@{custom_id} other project"}),
                422,
            )

            for path, owner in [(a_path, a), (b_path, b)]:
                expect_status(
                    client.put(path + "/experts", headers=owner, json={"expert_id": EXPERT}), 204
                )

            expect_status(
                client.post(
                    "/api/admin/providers",
                    headers=a,
                    json={
                        "name": "workbench-fixture",
                        "kind": "openai",
                        "base_url": f"http://127.0.0.1:{model_port}/v1",
                        "api_key": "local-test-only",
                        "models": [
                            {
                                "id": "gpt-4o-mini",
                                "name": "Workbench fixture",
                                "visibility": "all",
                            }
                        ],
                    },
                ),
                201,
            )
            for path, letter in [(ta, "A"), (tb, "B")]:
                sent = post(client, b, path, f"@{EXPERT} answer in {letter}")
                if letter == "A":
                    wait_for(lambda: detail(client, b, ta)[-1]["status"] == "running")
                card = wait_for(lambda p=path: task_status(client, b, p, "succeeded"))
                assert card["task_id"] == sent["task_id"]
                assert card["result"] == f"已分析：{letter}-only-material"
            assert len(calls) == 2
            for call, letter, other in zip(calls, "AB", "BA", strict=True):
                assert "运维工程师" in call["system"]
                assert call["tools"] is None
                assert f"{letter}-only-material" == call["project_brief"]
                context = json.dumps(call)
                assert f"{letter}-only-discussion" in context
                assert f"{other}-only-" not in context
            custom = post(client, b, ta, f"@{custom_id} summarize project sources")
            custom_task = a_path + "/tasks/" + custom["task_id"]
            wait_for(lambda: detail(client, b, custom_task)["status"] == "succeeded")
            assert calls[-1]["instruction"] == "summarize project sources"
            assert "ROLE-CHECK-A-ONLY" in calls[-1]["system"]
            assert calls[-1]["tools"] is None
            assert "B-only-" not in json.dumps(calls[-1])
            failure = post(client, b, ta, f"@{EXPERT} simulate failure")
            card = wait_for(lambda: task_status(client, b, ta, "failed"))
            assert card["error"] == "execution_failed" and card["result"] is None
            assert "PRIVATE_PROVIDER_ERROR" not in str(card)
            failed_path = a_path + "/tasks/" + failure["task_id"]
            expect_status(client.get(failed_path, headers=outsider), 404)
            expect_status(client.get(b_path + "/tasks/" + failure["task_id"], headers=b), 404)
            first_run = detail(client, b, failed_path)["run_id"]
            run_input = {"run_id": first_run}
            expect_status(
                client.post(failed_path + "/retry", headers=outsider, json=run_input), 404
            )
            retry_url = failed_path + "/retry"
            retry = expect_status(client.post(retry_url, headers=b, json=run_input), 202)
            assert expect_status(client.post(retry_url, headers=a, json=run_input), 202) == retry
            wait_for(
                lambda: (
                    (task := detail(client, b, failed_path))["status"] == "failed"
                    and task["run_id"] == retry["run_id"]
                )
            )
            runs = detail(client, b, failed_path)["runs"]
            assert [(run["attempt"], run["status"]) for run in runs] == [
                (2, "failed"),
                (1, "failed"),
            ]
            assert "PRIVATE_PROVIDER_ERROR" not in str(runs)

            hold = post(client, b, tb, f"@{EXPERT} hold the worker")
            hold_path = b_path + "/tasks/" + hold["task_id"]
            wait_for(lambda: detail(client, b, hold_path)["status"] == "running")
            cancel = post(client, b, tb, f"@{EXPERT} do not run")
            cancel_path = b_path + "/tasks/" + cancel["task_id"]
            queued = detail(client, b, cancel_path)
            assert queued["status"] == "queued"
            expect_status(
                client.post(cancel_path + "/cancel", headers=b, json={"run_id": queued["run_id"]}),
                200,
            )
            assert detail(client, b, cancel_path)["status"] == "canceled"
            wait_for(lambda: detail(client, b, hold_path)["status"] == "succeeded")
            assert not any(c["instruction"] == "do not run" for c in calls)

            if os.environ.get("WORKBENCH_BROWSER") == "1":
                browser_acceptance(
                    client, password, a_path, b_path, a_id, os.environ.get("CHROMIUM_EXECUTABLE")
                )

            before_stop = post(client, b, tb, f"@{EXPERT} hold the worker")
            stopped_path = b_path + "/tasks/" + before_stop["task_id"]
            wait_for(lambda: detail(client, b, stopped_path)["status"] == "running")

        with octop_process(home, env, port) as client:
            a = login(client, "wb-owner", password)
            b = login(client, "wb-member", password)
            assert detail(client, a, a_path)["members"][1]["username"] == "wb-member"
            assert detail(client, a, a_path)["project_agents"] == [created_agent]
            assert detail(client, a, custom_task)["status"] == "succeeded"
            assert detail(client, b, b_path)["brief"] == "B-only-material"
            assert detail(client, b, failed_path)["status"] == "failed"
            assert len(detail(client, b, failed_path)["runs"]) == 2
            assert detail(client, b, cancel_path)["status"] == "canceled"
            stopped = detail(client, b, stopped_path)
            assert stopped["status"] == "interrupted" and len(stopped["runs"]) == 1
            assert detail(client, b, tb)[1]["result"] == "已分析：B-only-material"
            expect_status(client.get(b_path, headers=a), 404)


@pytest.mark.parametrize("cutover", [False, True], ids=["sqlite", "migrated-postgres"])
def test_real_model(tmp_path, request, cutover):
    provider = os.environ.get("WORKBENCH_REAL_MODEL_URL")
    if not provider:
        pytest.skip("Set WORKBENCH_REAL_MODEL_URL to an OpenAI-compatible local inference server")
    model = os.environ.get("WORKBENCH_REAL_MODEL_ID")
    assert model, "Set WORKBENCH_REAL_MODEL_ID"
    assert urlparse(provider).hostname in {"127.0.0.1", "::1", "localhost"}, (
        "The smoke test uses a local model and runs without credentials"
    )
    with closing(socket.socket()) as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    home = tmp_path / "real-instance"
    home.mkdir()
    snapshot = tmp_path / "workbench-before-recovery.sqlite3"
    password = "Workbench9" + secrets.token_hex(12)
    env = {
        **{
            k: v
            for k, v in os.environ.items()
            if not k.startswith("OCTOP_DATABASE_") and k != DATABASE_ENV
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
    markers = ("RED-ASTER-41", "BLUE-LOTUS-82")
    cases = []
    with (
        record_real_inference(provider) as (proxy, calls),
        octop_process(home, env, port) as client,
    ):
        a = login(client, "wb-owner", password)
        expect_status(
            client.post(
                "/api/users", headers=a, json={"username": "wb-member", "password": password}
            ),
            201,
        )
        b = login(client, "wb-member", password)
        expect_status(
            client.post(
                "/api/admin/providers",
                headers=a,
                json={
                    "name": "workbench-local-model",
                    "kind": "openai",
                    "base_url": proxy,
                    "api_key": "local-test-only",
                    "models": [{"id": model, "name": model, "visibility": "all"}],
                },
            ),
            201,
        )

        for owner, outsider, own, other in zip(
            (a, b), (b, a), markers, reversed(markers), strict=True
        ):
            path = API + "/" + create_project(client, owner, "Real model test")
            expect_status(client.get(path, headers=outsider), 404)
            expect_status(
                client.put(path + "/experts", headers=owner, json={"expert_id": EXPERT}), 204
            )
            expect_status(
                client.put(path + "/brief", headers=owner, json={"body": f"Project code: {own}"}),
                204,
            )
            if owner is a:
                expect_status(
                    client.put(path + "/members", headers=a, json={"username": "wb-member"}), 204
                )
            letter = "A" if owner is a else "B"
            thread = post(client, b, path + "/threads", f"Synthetic thread {letter}.")
            discussion = path + "/threads/" + thread["id"]
            chosen = expect_status(
                client.post(
                    path + "/files",
                    headers=b,
                    files={"file": ("reference.txt", f"Approved {own}".encode(), "text/plain")},
                ),
                201,
            )
            expect_status(
                client.post(
                    path + f"/files/{chosen['file_id']}/versions",
                    headers=b,
                    files={
                        "file": ("reference.txt", f"Not selected {letter}".encode(), "text/plain")
                    },
                ),
                201,
            )
            sent = expect_status(
                client.post(
                    discussion,
                    headers=b,
                    json={
                        "body": f"@{EXPERT} Give one shell echo command to print the project code. "
                        "Take the code from the selected attachment.",
                        "request_id": "real-model-" + letter,
                        "version_ids": [chosen["id"]],
                    },
                ),
                201,
            )
            answer = wait_for(
                lambda page=discussion: task_status(client, b, page, "succeeded"), timeout=85
            )
            assert answer["task_id"] == sent["task_id"]
            call = calls[-1]
            assert call["status"] == 200
            assert call["input"]["model"] == model
            assert not call["input"].get("tools")
            context = json.loads(call["input"]["messages"][-1]["content"])
            assert context["project_brief"] == f"Project code: {own}"
            assert context["thread"][0]["message"] == f"Synthetic thread {letter}."
            assert context["attachments"] == [
                {
                    "name": "reference.txt",
                    "version": 1,
                    "text": f"Approved {own}",
                    "truncated": False,
                }
            ]
            assert other not in json.dumps(call["input"])
            assert "Not selected" not in json.dumps(call["input"])
            response = call["response"]["choices"][0]["message"]["content"]
            # Verify genuine provider output reached this discussion; scope is proven
            # by the captured provider input, not by trusting a model to follow a prompt.
            assert answer["result"] == response.strip() and other not in answer["result"]
            cases.append((discussion, sent["id"], answer["result"]))
            if owner is b:
                expect_status(client.get(discussion, headers=a), 404)
        assert len(calls) == 2
        assert "expert_session" not in json.loads(calls[1]["input"]["messages"][-1]["content"])
        discussion, previous_message, previous_result = cases[0]
        project_url = discussion.split("/threads/")[0]
        first_run = detail(client, b, discussion)[-1]
        artifact = expect_status(
            client.post(
                project_url + "/tasks/" + first_run["task_id"] + "/artifacts",
                headers=b,
                json={"run_id": first_run["run_id"]},
            ),
            201,
        )
        assert artifact["message_id"] == previous_message
        expect_status(
            client.post(
                project_url + "/artifacts/" + artifact["id"] + "/review",
                headers=a,
                json={"accept": True},
            ),
            200,
        )
        continuation = expect_status(
            client.post(
                discussion,
                headers=b,
                json={
                    "body": f"@{EXPERT} Review the attached approved output. Return one short sentence.",
                    "version_ids": [artifact["version_id"]],
                },
            ),
            201,
        )
        followup = wait_for(lambda: task_status(client, b, discussion, "succeeded"), timeout=85)
        assert followup["task_id"] == continuation["task_id"]
        assert len(calls) == 3
        context = json.loads(calls[-1]["input"]["messages"][-1]["content"])
        assert context["expert_session"][-1]["answer"] == previous_result
        assert context["attachments"][0]["source"] == "accepted_project_artifact"
        assert context["attachments"][0]["text"].strip() == previous_result
        assert markers[1] not in json.dumps(calls[-1]["input"])
        cases.append((discussion, continuation["id"], followup["result"]))

        existing_tasks = len(detail(client, a, project_url + "/tasks")["items"])
        drafted = expect_status(
            client.post(
                project_url + "/chief/suggest",
                headers=a,
                json={
                    "goal": "Propose one task only: ask expert 1 to write a short checklist title in Markdown.",
                    "source_ids": [],
                },
            ),
            201,
        )
        assert drafted["status"] == "draft" and drafted["tasks"] == []
        assert all(step["expert_id"] == EXPERT for step in drafted["assignments"])
        assert len(detail(client, a, project_url + "/tasks")["items"]) == existing_tasks
        chief_call = calls[-1]
        chief_input = json.loads(chief_call["input"]["messages"][-1]["content"])
        assert chief_call["status"] == 200 and not chief_call["input"].get("tools")
        assert chief_input["sources"] == [] and all(
            marker not in str(chief_input) for marker in markers
        )

        plans = [
            expect_status(
                client.post(
                    project_url + "/chief/plans",
                    headers=a,
                    json={
                        "goal": title,
                        "assignments": [
                            {
                                "expert_id": EXPERT,
                                "instruction": "Respond with the word OK only.",
                            }
                        ],
                    },
                ),
                201,
            )
            for title in ("Real Goal 1", "Real Goal 2")
        ]
        goal = expect_status(
            client.post(
                project_url + "/goals",
                headers=a,
                json={
                    "title": "Real staged Goal",
                    "stages": [
                        {
                            "plan_id": plan["id"],
                            "revision": plan["revision"],
                            "criteria": "One text result from this stage",
                            "require_artifacts": index == 0,
                        }
                        for index, plan in enumerate(plans)
                    ],
                },
            ),
            201,
        )
        assert len(calls) == 4 and all(not stage["tasks"] for stage in goal["stages"])
        goal_url = project_url + "/goals/" + goal["id"]
        first = expect_status(client.post(goal_url + "/start", headers=a), 200)["stages"][0]
        first_thread = project_url + "/threads/" + first["thread_id"]
        reply = wait_for(lambda: task_status(client, b, first_thread, "succeeded"), timeout=85)
        assert reply["result"] == calls[-1]["response"]["choices"][0]["message"]["content"].strip()
        expect_status(client.post(goal_url + "/advance", headers=a, json={"position": 1}), 409)
        output = expect_status(
            client.post(
                project_url + "/tasks/" + reply["task_id"] + "/artifacts",
                headers=a,
                json={"run_id": reply["run_id"]},
            ),
            201,
        )
        expect_status(
            client.post(
                project_url + "/artifacts/" + output["id"] + "/review",
                headers=a,
                json={"accept": True},
            ),
            200,
        )
        second = expect_status(
            client.post(goal_url + "/advance", headers=a, json={"position": 1}), 200
        )["stages"][1]
        second_thread = project_url + "/threads/" + second["thread_id"]
        final = wait_for(lambda: task_status(client, b, second_thread, "succeeded"), timeout=85)
        assert final["result"] == calls[-1]["response"]["choices"][0]["message"]["content"].strip()
        assert len(calls) == 6
        complete = expect_status(
            client.post(goal_url + "/advance", headers=a, json={"position": 2}), 200
        )
        assert complete["status"] == "completed"
        assert complete["stages"][0]["evidence"][0]["artifact_id"] == output["id"]

        role_marker = "PROJECT-ONLY-ROLE-77"
        agent = expect_status(
            client.post(
                project_url + "/agents",
                headers=a,
                json={
                    "name": "Real analyst",
                    "instructions": f"{role_marker}: summarize project notes.",
                },
            ),
            201,
        )
        assert len(calls) == 6
        sent = post(client, b, cases[0][0], "@" + agent["id"] + " Give a short answer.")
        answered = wait_for(lambda: task_status(client, b, cases[0][0], "succeeded"), timeout=85)
        assert answered["task_id"] == sent["task_id"]
        assert (
            answered["result"] == calls[-1]["response"]["choices"][0]["message"]["content"].strip()
        )
        request_input = calls[-1]["input"]
        assert role_marker in request_input["messages"][0]["content"]
        assert markers[1] not in json.dumps(request_input) and not request_input.get("tools")
        cases.append((cases[0][0], sent["id"], answered["result"]))

        backup_command = [sys.executable, "-m", "octop.workbench.backup"]
        subprocess.run(backup_command + ["create", "--output", str(snapshot)], env=env, check=True)
        subprocess.run(backup_command + ["check", str(snapshot), "--require-idle"], check=True)
        later = post(client, b, first_thread, "A message committed after the snapshot.")
        assert any(message["id"] == later["id"] for message in detail(client, b, first_thread))

    # Retain the Octop accounts from the stopped synthetic instance. Restore
    # the workbench only from the snapshot into a distinct home.
    restored = tmp_path / "restored-instance"
    shutil.copytree(home, restored, ignore=shutil.ignore_patterns("project-workbench"))
    workbench = restored / "project-workbench"
    workbench.mkdir(mode=0o700)
    shutil.copy2(snapshot, workbench / "projects.sqlite3")
    if cutover:
        base, _ = request.getfixturevalue("postgres_cluster")
        dsn = base + "/workbench_test"
        migrate(workbench / "projects.sqlite3", dsn, dry_run=False)
        env[DATABASE_ENV] = dsn
    with (
        record_real_inference(provider) as (proxy, after_calls),
        octop_process(restored, {**env, "OCTOP_HOME": str(restored)}, port) as client,
    ):
        a = login(client, "wb-owner", password)
        b = login(client, "wb-member", password)
        for discussion, message_id, result in cases:
            assert any(
                message["id"] == message_id and message["result"] == result
                for message in detail(client, b, discussion)
            )
        assert all(message["id"] != later["id"] for message in detail(client, b, first_thread))
        assert detail(client, b, project_url)["project_agents"] == [agent]
        assert detail(client, a, goal_url) == complete
        assert detail(client, b, goal_url) == {**complete, "can_manage": False}
        recovered = detail(client, b, project_url + "/artifacts")
        assert any(
            item["id"] == output["id"] and item["review_state"] == "accepted" for item in recovered
        )
        download = project_url + f"/file-versions/{output['version_id']}/download"
        blob = client.get(download, headers=b)
        assert blob.status_code == 200 and blob.text.strip() == reply["result"]
        expect_status(client.get(cases[1][0], headers=a), 404)

        if cutover:
            # The prior proxy has stopped. Repoint this disposable provider so a newly
            # written PostgreSQL task uses a real model as well as migrated context.
            providers = detail(client, a, "/api/admin/providers")
            selected = next(item for item in providers if item["name"] == "workbench-local-model")
            expect_status(
                client.patch(
                    f"/api/admin/providers/{selected['id']}", headers=a, json={"base_url": proxy}
                ),
                200,
            )
            sent = expect_status(
                client.post(
                    cases[0][0],
                    headers=b,
                    json={"body": f"@{EXPERT} Reply OK.", "request_id": "after-cutover"},
                ),
                201,
            )
            written = wait_for(lambda: task_status(client, b, cases[0][0], "succeeded"), timeout=85)
            assert written["task_id"] == sent["task_id"]
            context = json.loads(after_calls[0]["input"]["messages"][-1]["content"])
            assert context["expert_session"][-1]["answer"] == followup["result"]
            assert markers[1] not in json.dumps(after_calls[0]["input"])
            assert len(after_calls) == 1
            assert (
                expect_status(
                    client.post(goal_url + "/advance", headers=a, json={"position": 2}), 200
                )
                == complete
            )
            assert len(after_calls) == 1
            follow = post(client, b, cases[0][0], "@" + agent["id"] + " Continue in one sentence.")
            written = wait_for(lambda: task_status(client, b, cases[0][0], "succeeded"), timeout=85)
            assert written["task_id"] == follow["task_id"]
            assert len(after_calls) == 2
            assert role_marker in after_calls[-1]["input"]["messages"][0]["content"]
            context = json.loads(after_calls[-1]["input"]["messages"][-1]["content"])
            assert context["expert_session"][-1]["answer"] == answered["result"]
            assert markers[1] not in json.dumps(after_calls[-1]["input"])
