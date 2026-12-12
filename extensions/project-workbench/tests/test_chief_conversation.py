from __future__ import annotations

import asyncio
import json
import os
import secrets
import socket
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import urlparse

import pytest
from octop.workbench.octop_project_workbench import chief_conversation
from octop.workbench.octop_project_workbench.chief_conversation import (
    ChiefConversation,
    ConversationInput,
)
from octop.workbench.octop_project_workbench.store import ProjectStore
from test_live_workbench import (
    API,
    EXPERT,
    create_project,
    detail,
    expect_status,
    login,
    octop_process,
    record_real_inference,
)


@contextmanager
def chief_model_fixture():
    calls = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            context = json.loads(payload["messages"][-1]["content"])
            calls.append({**context, "tools": payload.get("tools")})
            if context.get("mode") == "chief_conversation":
                answer = "Chief 回复：" + context["message"]
            elif "goal" in context:
                answer = json.dumps(
                    {
                        "assignments": [
                            {
                                "expert": 1,
                                "instruction": "根据明确需求整理清单",
                                "sources": [1] if context["sources"] else [],
                                "format": "md",
                            }
                        ]
                    },
                    ensure_ascii=False,
                )
            else:
                answer = "专家已回写：" + context["instruction"]
            data = json.dumps(
                {
                    "id": "chief-local-fixture",
                    "object": "chat.completion",
                    "model": payload["model"],
                    "choices": [
                        {
                            "index": 0,
                            "message": {"role": "assistant", "content": answer},
                            "finish_reason": "stop",
                        }
                    ],
                    "usage": {"prompt_tokens": 10, "completion_tokens": 4, "total_tokens": 14},
                },
                ensure_ascii=False,
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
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


def test_chief_conversation_bounds_and_serialization(tmp_path, monkeypatch):
    store = ProjectStore(tmp_path / "chief-chat.sqlite3")
    store.initialize()
    project = store.create("1", "Test")["id"]
    chat = ChiefConversation(store)
    contexts = []

    async def invoke(_server, _owner, _system, context, *, structured):
        assert not structured
        contexts.append(context)
        await asyncio.sleep(0.01)
        return "r" * 5000

    monkeypatch.setattr(chief_conversation, "invoke_chief", invoke)

    async def scenario():
        starter = ConversationInput(message="s" * 1500, request_id="initial")
        a, b = await asyncio.gather(
            chat.send(None, project, 1, starter), chat.send(None, project, 1, starter)
        )
        assert a == b and len(contexts) == 1 and len(a["messages"][1]["content"]) == 4000
        second = ConversationInput(message="second", request_id="second")
        third = ConversationInput(message="third", request_id="third")
        await asyncio.gather(
            chat.send(None, project, 1, second), chat.send(None, project, 1, third)
        )
        assert contexts[1]["conversation"] == [
            {"role": "user", "content": "s" * 750},
            {"role": "assistant", "content": "r" * 750},
        ]
        assert [row["role"] for row in chat.history(project, "1")["messages"]] == (
            ["user", "assistant"] * 3
        )
        for position in range(3, 32):
            body = ConversationInput(message=str(position), request_id=f"turn-{position}")
            await chat.send(None, project, 1, body)
        assert len(chat.history(project, "1")["messages"]) == 60
        assert len(contexts[-1]["conversation"]) == 8

    asyncio.run(scenario())


@pytest.fixture
def chief_instance(tmp_path):
    with closing(socket.socket()) as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    home = tmp_path / "chief-chat-instance"
    home.mkdir()
    password = "Workbench9" + secrets.token_hex(12)
    env = {
        **{key: val for key, val in os.environ.items() if not key.startswith("OCTOP_DATABASE_")},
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
    return home, env, port, password


def configure_model(client, owner, url, model_id):
    expect_status(
        client.post(
            "/api/admin/providers",
            headers=owner,
            json={
                "name": "chief-conversation-local-fixture",
                "kind": "openai",
                "api_key": "local-only",
                "base_url": url,
                "models": [{"id": model_id, "name": "fixture", "visibility": "all"}],
            },
        ),
        201,
    )


def test_chief_conversation_live(chief_instance):
    home, env, port, password = chief_instance
    with chief_model_fixture() as (model_port, calls), octop_process(home, env, port) as client:
        owner = login(client, "wb-owner", password)
        for username in ("wb-member", "wb-outsider"):
            expect_status(
                client.post(
                    "/api/users", headers=owner, json={"username": username, "password": password}
                ),
                201,
            )
        member = login(client, "wb-member", password)
        outsider = login(client, "wb-outsider", password)
        group = API + "/" + create_project(client, owner, "Chief conversation project")
        other = API + "/" + create_project(client, outsider, "Other project")
        chat = group + "/chief/conversation"
        suggest = group + "/chief/suggest"
        expect_status(
            client.put(group + "/members", headers=owner, json={"username": "wb-member"}), 204
        )
        expect_status(
            client.put(group + "/experts", headers=owner, json={"expert_id": EXPERT}), 204
        )
        configure_model(client, owner, f"http://127.0.0.1:{model_port}/v1", "gpt-4o-mini")

        def upload(path, actor, name, data):
            return expect_status(
                client.post(
                    path + "/files", headers=actor, files={"file": (name, data, "text/plain")}
                ),
                201,
            )["id"]

        selected = upload(group, owner, "selected.txt", b"SELECTED-SOURCE")
        upload(group, owner, "unselected.txt", b"UNSELECTED-SOURCE")
        foreign = upload(other, outsider, "other.txt", b"OTHER-PROJECT-SOURCE")
        expect_status(
            client.post(group + "/threads", headers=owner, json={"body": "PRIVATE-GROUP-THREAD"}),
            201,
        )
        initial = {"message": "目标是整理项目资料", "request_id": "first", "source_ids": [selected]}
        for actor, code in ((member, 403), (outsider, 404)):
            expect_status(client.get(chat, headers=actor), code)
            expect_status(client.post(chat, headers=actor, json=initial), code)
        expect_status(client.get(chat), 401)
        expect_status(
            client.post(chat, headers=owner, json={**initial, "source_ids": [foreign]}), 404
        )
        assert calls == []
        assert detail(client, owner, chat) == {"messages": []}

        def send_retry(_):
            return expect_status(client.post(chat, headers=owner, json=initial), 201)

        with ThreadPoolExecutor(max_workers=3) as pool:
            responses = list(pool.map(send_retry, range(3)))
        assert responses == [responses[0]] * 3
        assert len(calls) == 1 and calls[0]["sources"][0]["excerpt"] == "SELECTED-SOURCE"
        expect_status(
            client.post(chat, headers=owner, json={**initial, "message": "不同的重复请求"}), 409
        )
        continuation = {"message": "增加一份验收清单", "request_id": "second"}
        history = expect_status(client.post(chat, headers=owner, json=continuation), 201)
        assert [x["role"] for x in history["messages"]] == ["user", "assistant"] * 2
        assert history["messages"][3]["content"] == "Chief 回复：增加一份验收清单"
        assert calls[1]["sources"] == []
        assert calls[1]["conversation"] == [
            {"role": message["role"], "content": message["content"]}
            for message in history["messages"][:2]
        ]
        expect_status(
            client.post(
                other + "/chief/conversation", headers=outsider, json=initial | {"source_ids": []}
            ),
            201,
        )
        assert calls[-1]["conversation"] == []
        assert detail(client, owner, group + "/chief/plans") == []
        assert detail(client, owner, group + "/tasks")["items"] == []

        draft = expect_status(
            client.post(
                suggest,
                headers=owner,
                json={
                    "goal": "整理资料和清单",
                    "include_conversation": True,
                    "source_ids": [selected],
                },
            ),
            201,
        )
        assert draft["status"] == "draft" and draft["tasks"] == []
        assert calls[-1]["conversation"][-2]["content"] == continuation["message"]
        assert calls[-1]["sources"][0]["excerpt"] == "SELECTED-SOURCE"
        assert detail(client, owner, group + "/tasks")["items"] == []
        plain = {"goal": "不使用历史的分工"}
        expect_status(client.post(suggest, headers=owner, json=plain), 201)
        assert "conversation" not in calls[-1]
        assert "UNSELECTED-SOURCE" not in str(calls) and "OTHER-PROJECT-SOURCE" not in str(calls)
        assert "PRIVATE-GROUP-THREAD" not in str(calls)
        assert all(call["tools"] is None for call in calls)
        confirm = group + "/chief/plans/" + draft["id"] + "/confirm"
        expect_status(
            client.post(confirm, headers=member, json={"revision": draft["revision"]}), 403
        )
        sent = expect_status(
            client.post(confirm, headers=owner, json={"revision": draft["revision"]}), 200
        )
        again = expect_status(
            client.post(confirm, headers=owner, json={"revision": draft["revision"]}), 200
        )
        assert len(sent["tasks"]) == 1 and again["tasks"] == sent["tasks"]

    with octop_process(home, env, port) as client:
        owner = login(client, "wb-owner", password)
        assert detail(client, owner, chat) == history
        # Replayed submission requires no provider, even after process restart.
        assert expect_status(client.post(chat, headers=owner, json=continuation), 201) == history
        assert len(detail(client, owner, group + "/tasks")["items"]) == 1


@pytest.mark.skipif(
    not os.environ.get("WORKBENCH_REAL_MODEL_URL"), reason="optional loopback model server"
)
def test_chief_conversation_live_model(chief_instance):
    provider = os.environ["WORKBENCH_REAL_MODEL_URL"]
    assert urlparse(provider).hostname in {"127.0.0.1", "::1", "localhost"}
    model_id = os.environ["WORKBENCH_REAL_MODEL_ID"]
    home, env, port, password = chief_instance
    with (
        record_real_inference(provider) as (url, calls),
        octop_process(home, env, port) as client,
    ):
        owner = login(client, "wb-owner", password)
        configure_model(client, owner, url, model_id)
        group = API + "/" + create_project(client, owner, "Genuine two-turn Chief chat")
        chat = group + "/chief/conversation"
        messages = [
            "记下虚构的项目代号 CHIEF-SIROCCO，不要执行任何操作。请简短回答。",
            "回忆上一条消息里的虚构代号。请简短回答。",
        ]
        for i, message in enumerate(messages):
            history = expect_status(
                client.post(
                    chat,
                    headers=owner,
                    json={"message": message, "request_id": f"genuine-{i}"},
                    timeout=80,
                ),
                201,
            )["messages"]
            assert history[-1]["role"] == "assistant" and history[-1]["content"]
        assert len(calls) == 2 and all(call["status"] == 200 for call in calls)
        assert all(not call["input"].get("tools") for call in calls)
        second = json.loads(calls[1]["input"]["messages"][-1]["content"])
        assert second["conversation"] == [
            {"role": row["role"], "content": row["content"]} for row in history[:2]
        ]
        assert detail(client, owner, group + "/tasks")["items"] == []
