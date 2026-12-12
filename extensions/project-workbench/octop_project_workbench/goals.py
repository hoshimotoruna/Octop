"""Owner-confirmed staged work over saved Chief plans and per-run evidence."""

from __future__ import annotations

import json
import sqlite3
import time
from typing import Annotated
from uuid import uuid4

from pydantic import BaseModel, Field, StringConstraints

from .assets import AssetError
from .chief import Assignment, ChiefStore
from .contracts import Key
from .store import ProjectNotFound, ProjectStore

MAX_STAGES = 4
Position = Annotated[int, Field(ge=1, le=MAX_STAGES)]


class StageInput(BaseModel):
    plan_id: Key
    revision: Annotated[int, Field(ge=1)]
    criteria: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=600)]
    require_artifacts: bool = True


class GoalInput(BaseModel):
    title: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=180)]
    stages: list[StageInput] = Field(min_length=1, max_length=MAX_STAGES)


class AdvanceInput(BaseModel):
    position: Position


class GoalStore:
    def __init__(self, store: ProjectStore, chief: ChiefStore) -> None:
        self.store = store
        self.chief = chief

    @staticmethod
    def _row(db: sqlite3.Connection, project: str, goal: str) -> sqlite3.Row:
        row = db.execute(
            """SELECT id, project_id, title, status, current_stage, author_id,
                      created_at, updated_at, completed_at
                 FROM staged_goals WHERE project_id = ? AND id = ?""",
            (project, goal),
        ).fetchone()
        if row is None:
            raise ProjectNotFound
        return row

    @staticmethod
    def _stages(db: sqlite3.Connection, row: sqlite3.Row) -> list[sqlite3.Row]:
        return db.execute(
            """SELECT s.goal_id, s.position, s.plan_id, s.plan_revision, s.title, s.criteria,
                      s.require_artifacts, s.reserved, s.started_at, s.accepted_at,
                      s.accepted_by, s.evidence, p.thread_id, p.assignments,
                      p.revision AS current_revision
                 FROM goal_stages s JOIN chief_plans p ON p.id = s.plan_id
                WHERE s.goal_id = ? AND p.project_id = ? ORDER BY s.position""",
            (row["id"], row["project_id"]),
        ).fetchall()

    @staticmethod
    def _tasks(db: sqlite3.Connection, project: str, plan: str) -> list[dict]:
        rows = db.execute(
            """SELECT t.id AS task_id, t.expert_id, t.instruction, t.message_id,
                      r.id AS run_id, r.attempt, r.status,
                      CASE WHEN f.id IS NOT NULL THEN a.id END AS artifact_id,
                      CASE WHEN f.id IS NOT NULL THEN a.version_id END AS artifact_version_id,
                      CASE WHEN f.id IS NOT NULL THEN a.review_state END AS review_state
                 FROM chief_plan_tasks link JOIN tasks t ON t.id = link.task_id
                 JOIN task_runs r ON r.task_id = t.id AND r.attempt = (
                     SELECT MAX(other.attempt) FROM task_runs other WHERE other.task_id = t.id
                 )
                 LEFT JOIN project_artifacts a ON a.run_id = r.id
                 LEFT JOIN file_versions v ON v.id = a.version_id
                 LEFT JOIN project_files f ON f.id = v.file_id AND f.project_id = t.project_id
                WHERE link.plan_id = ? AND t.project_id = ? ORDER BY link.position""",
            (plan, project),
        ).fetchall()
        return [dict(row) for row in rows]

    def _detail(self, db: sqlite3.Connection, row: sqlite3.Row, can_manage: bool) -> dict:
        stages = []
        for stage in self._stages(db, row):
            data = dict(stage)
            data.pop("reserved")
            data.pop("assignments")
            data.pop("current_revision")
            data["require_artifacts"] = bool(stage["require_artifacts"])
            data["evidence"] = json.loads(stage["evidence"]) if stage["evidence"] else []
            data["task_plan"] = (
                json.loads(stage["assignments"])
                if stage["plan_revision"] == stage["current_revision"]
                else []
            )
            data["tasks"] = (
                self._tasks(db, row["project_id"], stage["plan_id"]) if stage["started_at"] else []
            )
            data["thread_id"] = stage["thread_id"] if stage["started_at"] else None
            data["status"] = (
                "passed"
                if stage["accepted_at"]
                else "canceled"
                if row["status"] == "canceled"
                else "active"
                if stage["started_at"]
                else "pending"
            )
            data["can_accept"] = (
                data["status"] == "active"
                and self._blocker(data["tasks"], data["require_artifacts"]) is None
            )
            stages.append(data)
        return {**dict(row), "can_manage": can_manage, "stages": stages}

    @staticmethod
    def _blocker(tasks: list[dict], require_artifacts: bool) -> str | None:
        if not tasks or any(t["status"] != "succeeded" for t in tasks):
            return "goal_tasks_incomplete"
        if require_artifacts and any(t["review_state"] != "accepted" for t in tasks):
            return "goal_artifacts_unapproved"
        return None

    def list(self, project: str, user_id: str) -> list[dict]:
        with self.store.connection() as db:
            self.store._visible(db, project, user_id)
            rows = db.execute(
                """SELECT id, title, status, current_stage, updated_at
                     FROM staged_goals WHERE project_id = ? ORDER BY rowid DESC LIMIT 30""",
                (project,),
            ).fetchall()
        return [dict(row) for row in rows]

    def get(self, project: str, user_id: str, goal: str) -> dict:
        with self.store.connection(snapshot=True) as db:
            owner = self.store._visible(db, project, user_id)["role"] == "owner"
            return self._detail(db, self._row(db, project, goal), owner)

    def create(self, project: str, user_id: str, body: GoalInput, available: set[str]) -> dict:
        goal_id = uuid4().hex
        now = int(time.time())
        with self.store.connection(write=True) as db:
            self.store._owner(db, project, user_id)
            if len({stage.plan_id for stage in body.stages}) != len(body.stages):
                raise AssetError("goal_duplicate_plan", 409)
            db.execute(
                """INSERT INTO staged_goals (id, project_id, title, status, author_id, created_at, updated_at)
                   VALUES (?, ?, ?, 'draft', ?, ?, ?)""",
                (goal_id, project, body.title, user_id, now, now),
            )
            for position, stage in enumerate(body.stages, 1):
                plan = self.chief._row(db, project, stage.plan_id)
                self.chief._draft(plan, stage.revision)
                if self.chief.reserved_goal(db, stage.plan_id):
                    raise AssetError("goal_plan_reserved", 409)
                assignments = [
                    Assignment.model_validate(t) for t in json.loads(plan["assignments"])
                ]
                self.chief._validate(
                    db, project, json.loads(plan["sources"]), assignments, available
                )
                db.execute(
                    """INSERT INTO goal_stages
                       (goal_id, position, plan_id, plan_revision, title, criteria, require_artifacts)
                       VALUES (?, ?, ?, ?, ?, ?, ?)""",
                    (
                        goal_id,
                        position,
                        stage.plan_id,
                        stage.revision,
                        plan["goal"],
                        stage.criteria,
                        int(stage.require_artifacts),
                    ),
                )
            return self._detail(db, self._row(db, project, goal_id), True)

    def _start_stage(
        self,
        db: sqlite3.Connection,
        row: sqlite3.Row,
        stage: sqlite3.Row,
        user_id: str,
        available: set[str],
        now: int,
    ) -> None:
        plan = self.chief._row(db, row["project_id"], stage["plan_id"])
        self.chief._draft(plan, stage["plan_revision"])
        self.chief._dispatch(db, row["project_id"], user_id, plan, available)
        db.execute(
            "UPDATE goal_stages SET started_at = ? WHERE goal_id = ? AND position = ?",
            (now, row["id"], stage["position"]),
        )
        db.execute(
            """UPDATE staged_goals SET status = 'active', current_stage = ?, updated_at = ?
                WHERE id = ?""",
            (stage["position"], now, row["id"]),
        )

    def start(self, project: str, user_id: str, goal: str, available: set[str]) -> dict:
        with self.store.connection(write=True) as db:
            self.store._owner(db, project, user_id)
            row = self._row(db, project, goal)
            if row["status"] == "canceled":
                raise AssetError("goal_inactive", 409)
            if row["status"] == "draft":
                self._start_stage(
                    db, row, self._stages(db, row)[0], user_id, available, int(time.time())
                )
            return self._detail(db, self._row(db, project, goal), True)

    def advance(
        self, project: str, user_id: str, goal: str, position: int, available: set[str]
    ) -> dict:
        with self.store.connection(write=True) as db:
            self.store._owner(db, project, user_id)
            row = self._row(db, project, goal)
            stages = self._stages(db, row)
            if not 1 <= position <= len(stages):
                raise AssetError("goal_wrong_stage", 409)
            current = stages[position - 1]
            if current["accepted_at"] is not None:
                return self._detail(db, row, True)
            if row["status"] != "active":
                raise AssetError("goal_inactive", 409)
            if row["current_stage"] != position:
                raise AssetError("goal_wrong_stage", 409)
            tasks = self._tasks(db, project, current["plan_id"])
            if blocker := self._blocker(tasks, bool(current["require_artifacts"])):
                raise AssetError(blocker, 409)
            evidence = [
                {
                    "task_id": task["task_id"],
                    "run_id": task["run_id"],
                    "artifact_id": task["artifact_id"]
                    if task["review_state"] == "accepted"
                    else None,
                }
                for task in tasks
            ]
            now = int(time.time())
            db.execute(
                """UPDATE goal_stages SET accepted_at = ?, accepted_by = ?, evidence = ?
                    WHERE goal_id = ? AND position = ?""",
                (now, user_id, json.dumps(evidence), goal, position),
            )
            if position < len(stages):
                self._start_stage(db, row, stages[position], user_id, available, now)
            else:
                db.execute(
                    "UPDATE staged_goals SET status = 'completed', completed_at = ?, updated_at = ? WHERE id = ?",
                    (now, now, goal),
                )
            return self._detail(db, self._row(db, project, goal), True)

    def cancel(self, project: str, user_id: str, goal: str) -> dict:
        with self.store.connection(write=True) as db:
            self.store._owner(db, project, user_id)
            row = self._row(db, project, goal)
            if row["status"] == "completed":
                raise AssetError("goal_inactive", 409)
            if row["status"] != "canceled":
                db.execute(
                    "UPDATE staged_goals SET status = 'canceled', updated_at = ? WHERE id = ?",
                    (int(time.time()), goal),
                )
                db.execute(
                    "UPDATE goal_stages SET reserved = 0 WHERE goal_id = ? AND started_at IS NULL",
                    (goal,),
                )
            return self._detail(db, self._row(db, project, goal), True)
