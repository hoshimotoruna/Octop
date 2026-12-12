from __future__ import annotations

import asyncio
from contextlib import suppress
from pathlib import Path
from typing import Annotated
from urllib.parse import quote

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response
from pydantic import BaseModel, Field, StringConstraints

from octop.api.deps import current_user

from .assets import MAX_ATTACHMENTS, MAX_UPLOAD, AssetError, AssetStore
from .chief import ChiefStore, DraftInput, EditInput, RevisionInput, SuggestInput, suggest
from .chief_conversation import ChiefConversation, ConversationInput
from .contacts import ContactConflict, ContactNotFound, Contacts, ContactSelf
from .contracts import DeliveryInput, Key
from .dispatch import catalog_experts, run_queue
from .goals import AdvanceInput, GoalInput, GoalStore
from .postgres import PostgresProjectStore, configured_store
from .presets import PresetLocale, PresetSelectionError, preset_agents, team_presets
from .store import (
    ExpertNotEnabled,
    InstructionRequired,
    OwnerRequired,
    ProjectAgentNameConflict,
    ProjectNotFound,
    ProjectStore,
    RequestConflict,
    TaskOperatorRequired,
    TaskStateConflict,
)

ASSETS = Path(__file__).parent
User = Annotated[object, Depends(current_user)]
ExpertId = Annotated[str, StringConstraints(min_length=1, max_length=128)]
MAX_ROSTER_BATCH = 32
MAX_FRIEND_BATCH = 16


class ProjectAgentInput(BaseModel):
    name: Annotated[
        str,
        StringConstraints(
            strip_whitespace=True, min_length=1, max_length=60, pattern=r"^[^\x00-\x1f\x7f]+$"
        ),
    ]
    instructions: Annotated[
        str,
        StringConstraints(
            strip_whitespace=True, min_length=1, max_length=4000, pattern=r"^[^\x00]+$"
        ),
    ]


class ProjectInput(BaseModel):
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
    expert_ids: list[ExpertId] = Field(default_factory=list, max_length=MAX_ROSTER_BATCH)
    preset_id: ExpertId | None = None
    preset_role_ids: list[ExpertId] | None = Field(default=None, max_length=MAX_ROSTER_BATCH)
    preset_locale: PresetLocale = "zh"
    agents: list[ProjectAgentInput] = Field(default_factory=list, max_length=8)
    friend_ids: list[Key] = Field(default_factory=list, max_length=MAX_FRIEND_BATCH)


class MemberInput(BaseModel):
    username: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=64)]


class InviteInput(BaseModel):
    friend_ids: list[Key] = Field(min_length=1, max_length=MAX_FRIEND_BATCH)


class ContactDecision(BaseModel):
    accept: bool


class ExpertInput(BaseModel):
    expert_id: ExpertId


class ExpertBatchInput(BaseModel):
    expert_ids: list[ExpertId] = Field(min_length=1, max_length=MAX_ROSTER_BATCH)


class ReviewInput(BaseModel):
    accept: bool
    note: Annotated[str, StringConstraints(strip_whitespace=True, max_length=600)] = ""


class MessageInput(BaseModel):
    body: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)]
    # Existing API callers may omit it. The workbench always sends a request ID.
    request_id: Key | None = None
    version_ids: list[Key] = Field(default_factory=list, max_length=MAX_ATTACHMENTS)
    delivery: DeliveryInput | None = None
    dispatch: bool | None = None


class RunInput(BaseModel):
    run_id: Key


class BriefInput(BaseModel):
    body: Annotated[str, StringConstraints(strip_whitespace=True, max_length=8000)]


class WorkbenchExtension:
    @staticmethod
    def store_for(server) -> ProjectStore:
        store = getattr(server, "_project_workbench_store", None)
        if store is None:
            store = configured_store(server.paths.root / "project-workbench" / "projects.sqlite3")
            store.initialize()
            if isinstance(store, PostgresProjectStore):
                store.open()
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
        store = getattr(server, "_project_workbench_store", None)
        if isinstance(store, PostgresProjectStore):
            await asyncio.to_thread(store.close)
            server._project_workbench_store = None

    def configure_app(self, app: FastAPI, server) -> None:
        store = self.store_for(server)
        assets = AssetStore(store)
        contacts = Contacts(store)
        plans = ChiefStore(store)
        conversation = ChiefConversation(store)
        goals = GoalStore(store, plans)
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

        @app.get("/workspace/workbench-assets.js", include_in_schema=False)
        def asset_script():
            return FileResponse(ASSETS / "workbench-assets.js", media_type="text/javascript")

        @app.get("/workspace/workbench-sessions.js", include_in_schema=False)
        def session_script():
            return FileResponse(ASSETS / "workbench-sessions.js", media_type="text/javascript")

        @app.get("/workspace/workbench-chief.js", include_in_schema=False)
        def chief_script():
            return FileResponse(ASSETS / "workbench-chief.js", media_type="text/javascript")

        @app.get("/workspace/workbench-goals.js", include_in_schema=False)
        def goal_script():
            return FileResponse(ASSETS / "workbench-goals.js", media_type="text/javascript")

        async def asset_error(_request, exc: AssetError):
            return JSONResponse({"detail": exc.code}, status_code=exc.status)

        app.add_exception_handler(AssetError, asset_error)

        def project_error(code, status):
            async def handle(_request, _exc):
                return JSONResponse({"detail": code}, status_code=status)

            return handle

        for exception, code, status in (
            (ProjectNotFound, "not_found", 404),
            (ContactNotFound, "contact_not_found", 404),
            (ContactConflict, "invitation_conflict", 409),
            (ContactSelf, "contact_self", 422),
            (ProjectAgentNameConflict, "agent_name_conflict", 409),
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

        def available_account(user_id: str) -> bool:
            row = server.user_manager.get_row(int(user_id))
            return row is not None and not row.disabled

        def friend_view(record: dict) -> dict:
            peer = record["peer_id"]
            return {
                "id": record["id"],
                "username": username(peer),
                "available": available_account(peer),
                "direction": record["direction"],
                "status": record["status"],
            }

        def invite_view(record: dict) -> dict:
            return {
                "id": record["id"],
                "username": username(record["invitee_id"]),
                "status": record["status"],
            }

        def checked_friends(actor_id: str, friend_ids: list[str]) -> tuple[str, ...]:
            ids = tuple(dict.fromkeys(friend_ids))
            if ids and not all(available_account(uid) for uid in contacts.targets(actor_id, ids)):
                raise ContactNotFound
            return ids

        def post_message(project_id, user_id, body: MessageInput, thread_id=None):
            return store.create_message(
                project_id,
                user_id,
                body.body,
                thread_id,
                request_id=body.request_id,
                version_ids=tuple(body.version_ids),
                delivery=body.delivery.model_dump() if body.delivery else None,
                dispatch=body.dispatch,
            )

        def checked_experts(expert_ids: list[str]) -> tuple[str, ...]:
            ids = tuple(dict.fromkeys(expert_ids))
            if ids:
                catalog = catalog_experts(server)
                if any(expert_id not in catalog for expert_id in ids):
                    raise HTTPException(status_code=404, detail="expert_not_found")
            return ids

        @router.get("/friends")
        def list_friends(user: User):
            return [friend_view(item) for item in contacts.friends(str(user.id))]

        @router.post("/friends", status_code=201)
        def request_friend(body: MemberInput, user: User):
            target = server.user_manager.get(body.username)
            if target is None or not available_account(str(target.id)):
                raise ContactNotFound
            return friend_view(contacts.request(str(user.id), str(target.id)))

        @router.post("/friends/{friend_id}/respond")
        def respond_to_friend(friend_id: Key, body: ContactDecision, user: User):
            return friend_view(contacts.respond(str(user.id), friend_id, body.accept))

        @router.get("/invitations")
        def invitation_inbox(user: User):
            return [
                {
                    "id": item["id"],
                    "project_name": item["project_name"],
                    "inviter": username(item["inviter_id"]),
                }
                for item in contacts.inbox(str(user.id))
            ]

        @router.post("/invitations/{invite_id}/respond")
        def respond_to_invitation(invite_id: Key, body: ContactDecision, user: User):
            return contacts.respond_to_invite(str(user.id), invite_id, body.accept)

        @router.get("/team-presets")
        def list_team_presets(_user: User):
            return team_presets()

        @router.get("/projects")
        def list_projects(user: User, chat_summary: bool = False):
            actor = str(user.id)
            return store.chat_summaries(actor) if chat_summary else store.list_for(actor)

        @router.post("/projects", status_code=201)
        def create_project(body: ProjectInput, user: User):
            try:
                roles = preset_agents(body.preset_id, body.preset_role_ids, body.preset_locale)
            except PresetSelectionError as exc:
                code = str(exc)
                raise HTTPException(
                    status_code=404 if code == "preset_not_found" else 422, detail=code
                ) from None
            agents = roles + tuple((item.name, item.instructions) for item in body.agents)
            if len({name for name, _ in agents}) != len(agents):
                raise ProjectAgentNameConflict
            return store.create(
                str(user.id),
                body.name,
                checked_experts(body.expert_ids),
                initial_agents=agents,
                initial_friends=checked_friends(str(user.id), body.friend_ids),
            )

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

        @router.get("/projects/{project_id}/invitations")
        def project_invites(project_id: Key, user: User):
            return [
                invite_view(item) for item in contacts.project_invites(project_id, str(user.id))
            ]

        @router.post("/projects/{project_id}/invitations", status_code=201)
        def invite_members(project_id: Key, body: InviteInput, user: User):
            actor_id = str(user.id)
            store.project(project_id, actor_id, owner_only=True)
            ids = checked_friends(actor_id, body.friend_ids)
            return [invite_view(item) for item in contacts.invite(project_id, actor_id, ids)]

        @router.delete("/projects/{project_id}/invitations/{invite_id}", status_code=204)
        def revoke_invite(project_id: Key, invite_id: Key, user: User):
            contacts.revoke(project_id, str(user.id), invite_id)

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
            store.enable_experts(project_id, str(user.id), checked_experts([body.expert_id]))

        @router.put("/projects/{project_id}/experts/batch", status_code=204)
        def enable_expert_batch(project_id: str, body: ExpertBatchInput, user: User):
            store.project(project_id, str(user.id), owner_only=True)
            store.enable_experts(project_id, str(user.id), checked_experts(body.expert_ids))

        @router.post("/projects/{project_id}/agents", status_code=201)
        def create_project_agent(project_id: str, body: ProjectAgentInput, user: User):
            return store.create_project_agent(
                project_id, str(user.id), body.name, body.instructions
            )

        def message_view(row: dict, actor: str) -> dict:
            return {
                **row,
                "author": username(row["author_id"]),
                "mine": row["author_id"] == actor,
            }

        @router.get("/projects/{project_id}/feed")
        def project_feed(
            project_id: str,
            user: User,
            before: Key | None = None,
            limit: Annotated[int, Query(ge=1, le=60)] = 30,
            q: Annotated[str, Query(max_length=120)] = "",
        ):
            actor = str(user.id)
            result = store.feed(project_id, actor, before, limit, q.strip())
            return {**result, "items": [message_view(row, actor) for row in result["items"]]}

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
            actor = str(user.id)
            return [
                message_view(row, actor) for row in store.discussion(project_id, actor, thread_id)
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

        @router.get("/projects/{project_id}/files")
        def project_files(project_id: str, user: User):
            return assets.files(project_id, str(user.id))

        @router.post("/projects/{project_id}/files", status_code=201)
        def upload_file(project_id: str, file: UploadFile, user: User):
            store.project(project_id, str(user.id))
            return assets.upload(
                project_id, str(user.id), file.filename or "", file.file.read(MAX_UPLOAD + 1)
            )

        @router.post("/projects/{project_id}/files/{file_id}/versions", status_code=201)
        def upload_version(project_id: str, file_id: str, file: UploadFile, user: User):
            store.project(project_id, str(user.id))
            return assets.upload(
                project_id,
                str(user.id),
                file.filename or "",
                file.file.read(MAX_UPLOAD + 1),
                file_id,
            )

        @router.get("/projects/{project_id}/file-versions/{version_id}/download")
        def download(project_id: str, version_id: str, user: User):
            filename, data = assets.download(project_id, str(user.id), version_id)
            return Response(
                data,
                media_type="application/octet-stream",
                headers={
                    "Content-Disposition": "attachment; filename*=UTF-8''"
                    + quote(filename, safe=""),
                    "X-Content-Type-Options": "nosniff",
                    "Cache-Control": "private, no-store",
                },
            )

        @router.get("/projects/{project_id}/artifacts")
        def project_artifacts(project_id: str, user: User):
            return assets.artifacts(project_id, str(user.id))

        @router.post("/projects/{project_id}/tasks/{task_id}/artifacts", status_code=201)
        def archive_task(project_id: str, task_id: str, body: RunInput, user: User):
            return assets.archive(project_id, str(user.id), task_id, body.run_id)

        @router.post("/projects/{project_id}/artifacts/{artifact_id}/review")
        def review_artifact(project_id: str, artifact_id: str, body: ReviewInput, user: User):
            return assets.review(project_id, str(user.id), artifact_id, body.accept, body.note)

        @router.get("/projects/{project_id}/sessions")
        def expert_sessions(project_id: str, user: User):
            return store.sessions(project_id, str(user.id))

        @router.get("/projects/{project_id}/sessions/{session_id}")
        def expert_session(project_id: str, session_id: str, user: User):
            return store.session(project_id, str(user.id), session_id)

        @router.get("/projects/{project_id}/chief/plans")
        def chief_plans(project_id: str, user: User):
            return plans.list(project_id, str(user.id))

        @router.get("/projects/{project_id}/chief/plans/{plan_id}")
        def chief_plan(project_id: str, plan_id: str, user: User):
            return plans.get(project_id, str(user.id), plan_id)

        def project_expert_ids(project_id: str, user_id: str) -> set[str]:
            return set(catalog_experts(server)) | {
                item["id"] for item in store.project_agents(project_id, user_id)
            }

        @router.post("/projects/{project_id}/chief/plans", status_code=201)
        def create_plan(project_id: str, body: DraftInput, user: User):
            return plans.create(
                project_id, str(user.id), body, project_expert_ids(project_id, str(user.id))
            )

        @router.get("/projects/{project_id}/chief/conversation")
        def chief_conversation(project_id: str, user: User):
            return conversation.history(project_id, str(user.id))

        @router.post("/projects/{project_id}/chief/conversation", status_code=201)
        async def send_chief_message(project_id: str, body: ConversationInput, user: User):
            return await conversation.send(server, project_id, user.id, body)

        @router.post("/projects/{project_id}/chief/suggest", status_code=201)
        async def suggest_plan(project_id: str, body: SuggestInput, user: User):
            context = (
                conversation.context(project_id, str(user.id))
                if body.include_conversation
                else None
            )
            return await suggest(server, plans, project_id, user.id, body, conversation=context)

        @router.put("/projects/{project_id}/chief/plans/{plan_id}")
        def edit_plan(project_id: str, plan_id: str, body: EditInput, user: User):
            return plans.edit(
                project_id,
                str(user.id),
                plan_id,
                body,
                project_expert_ids(project_id, str(user.id)),
            )

        @router.post("/projects/{project_id}/chief/plans/{plan_id}/confirm")
        def confirm_plan(project_id: str, plan_id: str, body: RevisionInput, user: User):
            return plans.confirm(
                project_id,
                str(user.id),
                plan_id,
                body.revision,
                project_expert_ids(project_id, str(user.id)),
            )

        @router.get("/projects/{project_id}/goals")
        def list_goals(project_id: str, user: User):
            return goals.list(project_id, str(user.id))

        @router.post("/projects/{project_id}/goals", status_code=201)
        def create_goal(project_id: str, body: GoalInput, user: User):
            return goals.create(
                project_id, str(user.id), body, project_expert_ids(project_id, str(user.id))
            )

        @router.get("/projects/{project_id}/goals/{goal_id}")
        def get_goal(project_id: str, goal_id: str, user: User):
            return goals.get(project_id, str(user.id), goal_id)

        @router.post("/projects/{project_id}/goals/{goal_id}/start")
        def start_goal(project_id: str, goal_id: str, user: User):
            return goals.start(
                project_id, str(user.id), goal_id, project_expert_ids(project_id, str(user.id))
            )

        @router.post("/projects/{project_id}/goals/{goal_id}/advance")
        def advance_goal(project_id: str, goal_id: str, body: AdvanceInput, user: User):
            return goals.advance(
                project_id,
                str(user.id),
                goal_id,
                body.position,
                project_expert_ids(project_id, str(user.id)),
            )

        @router.post("/projects/{project_id}/goals/{goal_id}/cancel")
        def cancel_goal(project_id: str, goal_id: str, user: User):
            return goals.cancel(project_id, str(user.id), goal_id)

        app.include_router(router)


extension = WorkbenchExtension()
