from __future__ import annotations

import asyncio
from contextlib import suppress
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Query
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, StringConstraints

from octop.api.deps import current_user

from .dispatch import catalog_experts, run_queue
from .store import (
    ExpertNotEnabled,
    InstructionRequired,
    OwnerRequired,
    ProjectNotFound,
    ProjectStore,
    RequestConflict,
    TaskOperatorRequired,
    TaskStateConflict,
)

ASSETS = Path(__file__).parent
User = Annotated[object, Depends(current_user)]


class ProjectInput(BaseModel):
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]


class MemberInput(BaseModel):
    username: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=64)]


class ExpertInput(BaseModel):
    expert_id: Annotated[str, StringConstraints(min_length=1, max_length=128)]


Key = Annotated[str, StringConstraints(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9_-]+$")]


class MessageInput(BaseModel):
    body: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)]
    # Existing API callers may omit it. The workbench always sends a request ID.
    request_id: Key | None = None


class RunInput(BaseModel):
    run_id: Key


class BriefInput(BaseModel):
    body: Annotated[str, StringConstraints(strip_whitespace=True, max_length=8000)]


class WorkbenchExtension:
    @staticmethod
    def store_for(server) -> ProjectStore:
        store = getattr(server, "_project_workbench_store", None)
        if store is None:
            store = ProjectStore(server.paths.root / "project-workbench" / "projects.sqlite3")
            store.initialize()
            server._project_workbench_store = store
        return store

    async def on_startup(self, server) -> None:
        # Octop starts the runtime before building the FastAPI app in foreground mode.
        store = self.store_for(server)
        server._project_workbench_worker = asyncio.create_task(run_queue(server, store))

    async def on_shutdown(self, server) -> None:
        worker = getattr(server, "_project_workbench_worker", None)
        if worker is not None:
            worker.cancel()
            with suppress(asyncio.CancelledError):
                await worker

    def configure_app(self, app: FastAPI, server) -> None:
        store = self.store_for(server)
        router = APIRouter(prefix="/api/project-workbench")

        @app.get("/workspace", include_in_schema=False)
        def workbench():
            return FileResponse(
                ASSETS / "index.html",
                media_type="text/html",
                headers={"Cache-Control": "no-store"},
            )

        @app.get("/workspace/workbench.js", include_in_schema=False)
        def workbench_script():
            return FileResponse(ASSETS / "workbench.js", media_type="text/javascript")

        def project_error(code, status):
            async def handle(_request, _exc):
                return JSONResponse({"detail": code}, status_code=status)

            return handle

        for exception, code, status in (
            (ProjectNotFound, "not_found", 404),
            (OwnerRequired, "owner_required", 403),
            (ExpertNotEnabled, "expert_not_enabled", 422),
            (InstructionRequired, "instruction_required", 422),
            (RequestConflict, "request_conflict", 409),
            (TaskOperatorRequired, "task_operator_required", 403),
            (TaskStateConflict, "task_state_conflict", 409),
        ):
            app.add_exception_handler(exception, project_error(code, status))

        def username(user_id: str) -> str:
            actor = server.user_manager.get_by_id(int(user_id))
            return actor.username if actor else "已停用用户"

        def post_message(project_id, user_id, body: MessageInput, thread_id=None):
            return store.create_message(
                project_id, user_id, body.body, thread_id, request_id=body.request_id
            )

        @router.get("/projects")
        def list_projects(user: User):
            return store.list_for(str(user.id))

        @router.post("/projects", status_code=201)
        def create_project(body: ProjectInput, user: User):
            return store.create(str(user.id), body.name)

        @router.get("/projects/{project_id}")
        def group(project_id: str, user: User):
            data = store.group(project_id, str(user.id))
            owner_id = data.pop("owner_id")
            data["members"] = [
                {
                    "username": username(uid),
                    "role": "owner" if uid == owner_id else "member",
                }
                for uid in [owner_id, *data.pop("member_ids")]
            ]
            return data

        @router.put("/projects/{project_id}/members", status_code=204)
        def add_member(project_id: str, body: MemberInput, user: User):
            store.project(project_id, str(user.id), owner_only=True)
            target = server.user_manager.get(body.username)
            row = server.user_manager.get_row(target.id) if target is not None else None
            if row is None or row.disabled:
                raise HTTPException(status_code=404, detail="user_not_found")
            store.add_member(project_id, str(user.id), str(target.id))

        @router.put("/projects/{project_id}/brief", status_code=204)
        def set_brief(project_id: str, body: BriefInput, user: User):
            store.set_brief(project_id, str(user.id), body.body)

        @router.put("/projects/{project_id}/experts", status_code=204)
        def enable_expert(project_id: str, body: ExpertInput, user: User):
            store.project(project_id, str(user.id), owner_only=True)
            if body.expert_id not in catalog_experts(server):
                raise HTTPException(status_code=404, detail="expert_not_found")
            store.enable_expert(project_id, str(user.id), body.expert_id)

        @router.get("/projects/{project_id}/threads")
        def list_threads(project_id: str, user: User):
            return [
                {**row, "author": username(row["author_id"])}
                for row in store.threads(project_id, str(user.id))
            ]

        @router.post("/projects/{project_id}/threads", status_code=201)
        def create_thread(project_id: str, body: MessageInput, user: User):
            return post_message(project_id, str(user.id), body)

        @router.get("/projects/{project_id}/threads/{thread_id}")
        def discussion(project_id: str, thread_id: str, user: User):
            return [
                {**row, "author": username(row["author_id"])}
                for row in store.discussion(project_id, str(user.id), thread_id)
            ]

        @router.post("/projects/{project_id}/threads/{thread_id}", status_code=201)
        def reply(project_id: str, thread_id: str, body: MessageInput, user: User):
            return post_message(project_id, str(user.id), body, thread_id)

        @router.get("/projects/{project_id}/tasks")
        def list_tasks(
            project_id: str,
            user: User,
            before: Key | None = None,
            limit: Annotated[int, Query(ge=1, le=100)] = 50,
        ):
            return store.tasks(project_id, str(user.id), before, limit)

        @router.get("/projects/{project_id}/tasks/{task_id}")
        def task_detail(project_id: str, task_id: str, user: User):
            data = store.task_detail(project_id, str(user.id), task_id)
            data["author"] = username(data["author_id"])
            for run in data["runs"]:
                run["actor"] = username(run["actor_id"])
            return data

        @router.post("/projects/{project_id}/tasks/{task_id}/retry", status_code=202)
        def retry_task(project_id: str, task_id: str, body: RunInput, user: User):
            return {
                "run_id": store.change_run(
                    project_id, str(user.id), task_id, body.run_id, retry=True
                )
            }

        @router.post("/projects/{project_id}/tasks/{task_id}/cancel")
        def cancel_task(project_id: str, task_id: str, body: RunInput, user: User):
            return {
                "run_id": store.change_run(
                    project_id, str(user.id), task_id, body.run_id, retry=False
                )
            }

        app.include_router(router)


extension = WorkbenchExtension()
