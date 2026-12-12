"""Workbench state; every discussion query is project-scoped."""

from __future__ import annotations

import re
import sqlite3
import time
from collections.abc import Iterator
from contextlib import closing, contextmanager
from pathlib import Path
from uuid import uuid4

from .assets import (
    ASSET_SCHEMA,
    AssetError,
    bind_inputs,
    delivery_spec,
    model_attachments,
    task_inputs,
)
from .chief_schema import CHIEF_SCHEMA, GOAL_SCHEMA
from .contacts import CONTACTS_SCHEMA, invite_friends

PROJECT_AGENT_PREFIX = "project-agent-"
PROJECT_AGENTS_DDL = """
CREATE TABLE IF NOT EXISTS project_agents (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    name TEXT NOT NULL,
    instructions TEXT NOT NULL,
    UNIQUE (project_id, name),
    FOREIGN KEY (project_id, id) REFERENCES enabled_experts(project_id, expert_id)
);
"""

SCHEMA = (
    """
CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    name TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS projects_owner ON projects(owner_id);

CREATE TABLE IF NOT EXISTS members (
    project_id TEXT NOT NULL REFERENCES projects(id),
    user_id TEXT NOT NULL,
    PRIMARY KEY (project_id, user_id)
);
CREATE INDEX IF NOT EXISTS members_user ON members(user_id, project_id);

CREATE TABLE IF NOT EXISTS project_briefs (
    project_id TEXT PRIMARY KEY REFERENCES projects(id),
    body TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS enabled_experts (
    project_id TEXT NOT NULL REFERENCES projects(id),
    expert_id TEXT NOT NULL,
    PRIMARY KEY (project_id, expert_id)
);
"""
    + PROJECT_AGENTS_DDL
    + """

CREATE TABLE IF NOT EXISTS messages (
    id TEXT NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id),
    thread_id TEXT NOT NULL,
    author_id TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, id),
    FOREIGN KEY (project_id, thread_id) REFERENCES messages(project_id, id)
);
CREATE INDEX IF NOT EXISTS messages_thread ON messages(project_id, thread_id);

CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    expert_id TEXT NOT NULL,
    instruction TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
    result TEXT,
    error TEXT,
    lease_until REAL,
    UNIQUE (project_id, message_id),
    FOREIGN KEY (project_id, message_id) REFERENCES messages(project_id, id),
    FOREIGN KEY (project_id, expert_id) REFERENCES enabled_experts(project_id, expert_id)
);
CREATE INDEX IF NOT EXISTS tasks_project ON tasks(project_id);

CREATE TABLE IF NOT EXISTS message_requests (
    project_id TEXT NOT NULL,
    author_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    PRIMARY KEY (project_id, author_id, request_id),
    FOREIGN KEY (project_id, message_id) REFERENCES messages(project_id, id)
);

CREATE TABLE IF NOT EXISTS task_runs (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    attempt INTEGER NOT NULL CHECK (attempt >= 1),
    actor_id TEXT NOT NULL,
    retry_of TEXT UNIQUE REFERENCES task_runs(id),
    status TEXT NOT NULL CHECK (
        status IN ('queued', 'running', 'succeeded', 'failed', 'interrupted', 'canceled')
    ),
    queued_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER,
    result TEXT,
    error TEXT,
    lease_until REAL,
    UNIQUE (task_id, attempt)
);
CREATE INDEX IF NOT EXISTS task_runs_status ON task_runs(status);
CREATE UNIQUE INDEX IF NOT EXISTS task_one_live_run ON task_runs(task_id)
    WHERE status IN ('queued', 'running');

CREATE TABLE IF NOT EXISTS expert_sessions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    thread_id TEXT NOT NULL,
    expert_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (project_id, thread_id, expert_id),
    FOREIGN KEY (project_id, thread_id) REFERENCES messages(project_id, id),
    FOREIGN KEY (project_id, expert_id) REFERENCES enabled_experts(project_id, expert_id)
);
CREATE TABLE IF NOT EXISTS session_tasks (
    task_id TEXT PRIMARY KEY REFERENCES tasks(id),
    session_id TEXT NOT NULL REFERENCES expert_sessions(id)
);
CREATE INDEX IF NOT EXISTS session_tasks_session ON session_tasks(session_id);
"""
)

# Keep the legacy task status/result columns in place for a lossless upgrade.
# All new execution state comes exclusively from task_runs.
LATEST_RUN = """
    LEFT JOIN task_runs r ON r.task_id = t.id AND r.attempt = (
        SELECT MAX(last.attempt) FROM task_runs last WHERE last.task_id = t.id
    )
"""
TASK_VIEW = (
    """
    SELECT t.id, t.expert_id, t.instruction, m.author_id, m.thread_id, m.id AS message_id,
           r.id AS run_id, r.attempt, r.status, r.queued_at, r.started_at, r.finished_at,
           r.result, r.error
    FROM tasks t JOIN messages m ON m.project_id = t.project_id AND m.id = t.message_id
"""
    + LATEST_RUN
)
MENTION = re.compile(r"^@([a-z0-9][a-z0-9_-]{0,127})(?=\s|$)", re.IGNORECASE | re.ASCII)


class ProjectNotFound(Exception):
    """Project or its requested discussion is not visible."""


class OwnerRequired(Exception):
    """Only the project owner may perform this operation."""


class ExpertNotEnabled(Exception):
    """The identifier is not enabled for this project."""


class RequestConflict(Exception):
    """The same request key was submitted with different content or destination."""


class ProjectAgentNameConflict(Exception):
    """The project already has an agent with this name and different instructions."""


class InstructionRequired(Exception):
    """A mention must identify work for the expert."""


class TaskOperatorRequired(Exception):
    """Only the task author or project owner may retry or cancel it."""


class TaskStateConflict(Exception):
    """This attempt does not allow the requested state transition."""


class ProjectStore:
    def __init__(self, path: Path) -> None:
        self.path = path

    @contextmanager
    def connection(
        self, *, write: bool = False, snapshot: bool = False
    ) -> Iterator[sqlite3.Connection]:
        with closing(sqlite3.connect(self.path, timeout=5)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA foreign_keys = ON")
            if write:
                db.execute("BEGIN IMMEDIATE")
            elif snapshot:
                db.execute("BEGIN")
            yield db

    def initialize(self) -> None:
        self.path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
        # 0.1.0 may have created the directory/database with a permissive umask.
        # Collaboration adds potentially private data to that same database.
        self.path.parent.chmod(0o700)
        self.path.touch(mode=0o600, exist_ok=True)
        self.path.chmod(0o600)
        with self.connection() as db:
            db.execute("PRAGMA journal_mode = WAL")
            db.executescript(SCHEMA + ASSET_SCHEMA + CHIEF_SCHEMA + GOAL_SCHEMA + CONTACTS_SCHEMA)
        with self.connection(write=True) as db:
            if db.execute("PRAGMA user_version").fetchone()[0] < 1:
                # Legacy rows have no trustworthy start/end times. Never replay a prior run
                # that may already have reached its model provider.
                db.execute(
                    """INSERT INTO task_runs
                       (id, task_id, attempt, actor_id, status, queued_at, result, error)
                       SELECT t.id, t.id, 1, m.author_id,
                              CASE WHEN t.status = 'running' OR t.error = 'interrupted'
                                   THEN 'interrupted' ELSE t.status END,
                              m.created_at, t.result,
                              CASE WHEN t.status = 'running' THEN 'interrupted' ELSE t.error END
                         FROM tasks t JOIN messages m
                           ON m.project_id = t.project_id AND m.id = t.message_id"""
                )
                db.execute("PRAGMA user_version = 1")
            if db.execute("PRAGMA user_version").fetchone()[0] < 2:
                db.execute(
                    """INSERT OR IGNORE INTO expert_sessions
                       (id, project_id, thread_id, expert_id, created_at)
                       SELECT lower(hex(randomblob(16))), t.project_id, m.thread_id, t.expert_id,
                              MIN(m.created_at)
                         FROM tasks t JOIN messages m ON m.project_id = t.project_id AND m.id = t.message_id
                        GROUP BY t.project_id, m.thread_id, t.expert_id"""
                )
                db.execute(
                    """INSERT OR IGNORE INTO session_tasks (task_id, session_id)
                       SELECT t.id, s.id
                         FROM tasks t JOIN messages m ON m.project_id = t.project_id AND m.id = t.message_id
                         JOIN expert_sessions s ON s.project_id = t.project_id
                              AND s.thread_id = m.thread_id AND s.expert_id = t.expert_id"""
                )
                db.execute("PRAGMA user_version = 2")
            if db.execute("PRAGMA user_version").fetchone()[0] < 3:
                db.execute("PRAGMA user_version = 3")
            if db.execute("PRAGMA user_version").fetchone()[0] < 4:
                db.execute("PRAGMA user_version = 4")

    @staticmethod
    def _visible(db: sqlite3.Connection, project_id: str, user_id: str) -> dict:
        row = db.execute(
            """SELECT p.id, p.name, p.owner_id,
                      CASE WHEN p.owner_id = ? THEN 'owner' ELSE 'member' END AS role
                 FROM projects p
                WHERE p.id = ? AND (p.owner_id = ? OR EXISTS (
                    SELECT 1 FROM members m WHERE m.project_id = p.id AND m.user_id = ?
                ))""",
            (user_id, project_id, user_id, user_id),
        ).fetchone()
        if row is None:
            raise ProjectNotFound
        return dict(row)

    def project(self, project_id: str, user_id: str, *, owner_only: bool = False) -> dict:
        with self.connection() as db:
            row = self._visible(db, project_id, user_id)
        if owner_only and row["role"] != "owner":
            raise OwnerRequired
        return row

    def list_for(self, user_id: str) -> list[dict]:
        with self.connection() as db:
            rows = db.execute(
                """SELECT p.id, p.name,
                          CASE WHEN p.owner_id = ? THEN 'owner' ELSE 'member' END AS role
                     FROM projects p
                    WHERE p.owner_id = ? OR EXISTS (
                        SELECT 1 FROM members m WHERE m.project_id = p.id AND m.user_id = ?
                    )
                    ORDER BY p.name, p.id""",
                (user_id, user_id, user_id),
            ).fetchall()
        return [dict(row) for row in rows]

    def chat_summaries(self, user_id: str) -> list[dict]:
        with self.connection() as db:
            rows = db.execute(
                """SELECT p.id, p.name,
                          CASE WHEN p.owner_id = ? THEN 'owner' ELSE 'member' END AS role,
                          SUBSTR(m.body, 1, 120) AS preview, m.created_at AS activity_at
                     FROM projects p LEFT JOIN messages m ON m.project_id = p.id AND m.id = (
                       SELECT recent.id FROM messages recent WHERE recent.project_id = p.id
                        ORDER BY recent.rowid DESC LIMIT 1
                     )
                    WHERE p.owner_id = ? OR EXISTS (
                        SELECT 1 FROM members member WHERE member.project_id = p.id
                          AND member.user_id = ?
                    )
                    ORDER BY CASE WHEN m.created_at IS NULL THEN 1 ELSE 0 END,
                             m.rowid DESC, p.name, p.id""",
                (user_id, user_id, user_id),
            ).fetchall()
        return [dict(row) for row in rows]

    def create(
        self,
        owner_id: str,
        name: str,
        expert_ids: tuple[str, ...] = (),
        *,
        initial_agents: tuple[tuple[str, str], ...] = (),
        initial_friends: tuple[str, ...] = (),
    ) -> dict:
        project_id = uuid4().hex
        with self.connection(write=True) as db:
            db.execute(
                "INSERT INTO projects (id, owner_id, name) VALUES (?, ?, ?)",
                (project_id, owner_id, name),
            )
            self._insert_experts(db, project_id, expert_ids)
            for agent_name, instructions in initial_agents:
                self._insert_project_agent(db, project_id, agent_name, instructions)
            invite_friends(db, project_id, owner_id, initial_friends)
        return {"id": project_id, "name": name, "role": "owner"}

    def group(self, project_id: str, user_id: str) -> dict:
        with self.connection(snapshot=True) as db:
            project = self._visible(db, project_id, user_id)
            members = db.execute(
                "SELECT user_id FROM members WHERE project_id = ? ORDER BY user_id",
                (project_id,),
            ).fetchall()
            experts = db.execute(
                "SELECT expert_id FROM enabled_experts WHERE project_id = ? ORDER BY expert_id",
                (project_id,),
            ).fetchall()
            agents = self._project_agent_names(db, project_id)
            brief = db.execute(
                "SELECT body FROM project_briefs WHERE project_id = ?", (project_id,)
            ).fetchone()
        return {
            **project,
            "member_ids": [row["user_id"] for row in members],
            "expert_ids": [row["expert_id"] for row in experts],
            "project_agents": agents,
            "brief": brief["body"] if brief else "",
        }

    @staticmethod
    def _owner(db: sqlite3.Connection, project_id: str, user_id: str) -> None:
        if ProjectStore._visible(db, project_id, user_id)["role"] != "owner":
            raise OwnerRequired

    def add_member(self, project_id: str, user_id: str, member_id: str) -> None:
        with self.connection(write=True) as db:
            self._owner(db, project_id, user_id)
            if member_id != user_id:
                db.execute(
                    "INSERT INTO members (project_id, user_id) VALUES (?, ?) ON CONFLICT (project_id, user_id) DO NOTHING",
                    (project_id, member_id),
                )

    def set_brief(self, project_id: str, user_id: str, body: str) -> None:
        with self.connection(write=True) as db:
            self._owner(db, project_id, user_id)
            db.execute(
                """INSERT INTO project_briefs (project_id, body) VALUES (?, ?)
                   ON CONFLICT (project_id) DO UPDATE SET body = excluded.body""",
                (project_id, body),
            )

    @staticmethod
    def _insert_experts(
        db: sqlite3.Connection, project_id: str, expert_ids: tuple[str, ...]
    ) -> None:
        for expert_id in expert_ids:
            db.execute(
                "INSERT INTO enabled_experts (project_id, expert_id) VALUES (?, ?) ON CONFLICT (project_id, expert_id) DO NOTHING",
                (project_id, expert_id),
            )

    def enable_experts(self, project_id: str, user_id: str, expert_ids: tuple[str, ...]) -> None:
        with self.connection(write=True) as db:
            self._owner(db, project_id, user_id)
            self._insert_experts(db, project_id, expert_ids)

    def enable_expert(self, project_id: str, user_id: str, expert_id: str) -> None:
        self.enable_experts(project_id, user_id, (expert_id,))

    @staticmethod
    def _project_agent_names(db: sqlite3.Connection, project_id: str) -> list[dict]:
        return [
            dict(row)
            for row in db.execute(
                "SELECT id, name FROM project_agents WHERE project_id = ? ORDER BY name, id",
                (project_id,),
            )
        ]

    def project_agents(self, project_id: str, user_id: str) -> list[dict]:
        with self.connection(snapshot=True) as db:
            self._visible(db, project_id, user_id)
            return self._project_agent_names(db, project_id)

    def create_project_agent(
        self, project_id: str, user_id: str, name: str, instructions: str
    ) -> dict:
        with self.connection(write=True) as db:
            self._owner(db, project_id, user_id)
            previous = db.execute(
                "SELECT id, instructions FROM project_agents WHERE project_id = ? AND name = ?",
                (project_id, name),
            ).fetchone()
            if previous:
                if previous["instructions"] != instructions:
                    raise ProjectAgentNameConflict
                return {"id": previous["id"], "name": name}
            return self._insert_project_agent(db, project_id, name, instructions)

    @staticmethod
    def _insert_project_agent(
        db: sqlite3.Connection, project_id: str, name: str, instructions: str
    ) -> dict:
        agent_id = PROJECT_AGENT_PREFIX + uuid4().hex
        ProjectStore._insert_experts(db, project_id, (agent_id,))
        db.execute(
            "INSERT INTO project_agents (id, project_id, name, instructions) VALUES (?, ?, ?, ?)",
            (agent_id, project_id, name, instructions),
        )
        return {"id": agent_id, "name": name}

    def project_agent(self, project_id: str, user_id: str, agent_id: str) -> dict | None:
        with self.connection(snapshot=True) as db:
            self._visible(db, project_id, user_id)
            row = db.execute(
                "SELECT id, name, instructions FROM project_agents WHERE project_id = ? AND id = ?",
                (project_id, agent_id),
            ).fetchone()
            return dict(row) if row is not None else None

    @staticmethod
    def _new_run(
        db: sqlite3.Connection,
        task_id: str,
        actor_id: str,
        attempt: int,
        retry_of: str | None = None,
    ) -> str:
        run_id = uuid4().hex
        db.execute(
            """INSERT INTO task_runs (id, task_id, attempt, actor_id, retry_of, status, queued_at)
               VALUES (?, ?, ?, ?, ?, 'queued', ?)""",
            (run_id, task_id, attempt, actor_id, retry_of, int(time.time())),
        )
        return run_id

    def create_message(
        self,
        project_id: str,
        user_id: str,
        body: str,
        thread_id: str | None = None,
        *,
        request_id: str | None = None,
        version_ids: tuple[str, ...] = (),
        delivery: dict | None = None,
        dispatch: bool | None = None,
    ) -> dict:
        with self.connection(write=True) as db:
            return self._create_message(
                db,
                project_id,
                user_id,
                body,
                thread_id,
                request_id=request_id,
                version_ids=version_ids,
                delivery=delivery,
                dispatch=dispatch,
            )

    def _create_message(
        self,
        db: sqlite3.Connection,
        project_id: str,
        user_id: str,
        body: str,
        thread_id: str | None = None,
        *,
        request_id: str | None = None,
        version_ids: tuple[str, ...] = (),
        delivery: dict | None = None,
        dispatch: bool | None = None,
    ) -> dict:
        """Insert one message and optional task in the caller's transaction."""
        message_id = uuid4().hex
        now = int(time.time())
        self._visible(db, project_id, user_id)
        if request_id is not None:
            existing = db.execute(
                """SELECT m.id, m.thread_id, m.body, t.id AS task_id
                     FROM message_requests k JOIN messages m
                       ON m.project_id = k.project_id AND m.id = k.message_id
                     LEFT JOIN tasks t ON t.project_id = m.project_id AND t.message_id = m.id
                    WHERE k.project_id = ? AND k.author_id = ? AND k.request_id = ?""",
                (project_id, user_id, request_id),
            ).fetchone()
            if existing is not None:
                original_thread = (
                    None if existing["id"] == existing["thread_id"] else existing["thread_id"]
                )
                attached = tuple(
                    ref["version_id"] for ref in task_inputs(db, project_id, existing["task_id"])
                )
                if (
                    original_thread != thread_id
                    or existing["body"] != body
                    or (dispatch is not None and dispatch != (existing["task_id"] is not None))
                    or attached != version_ids
                    or delivery_spec(db, existing["task_id"]) != delivery
                ):
                    raise RequestConflict
                return {k: existing[k] for k in ("id", "thread_id", "task_id")}
        if thread_id is not None:
            self._require_thread(db, project_id, thread_id)
        mention = MENTION.match(body) if dispatch is not False else None
        if dispatch and mention is None:
            raise InstructionRequired
        if mention is None and (version_ids or delivery is not None):
            raise AssetError("attachments_require_dispatch")
        root = thread_id or message_id
        db.execute(
            """INSERT INTO messages (id, project_id, thread_id, author_id, body, created_at)
               VALUES (?, ?, ?, ?, ?, ?)""",
            (message_id, project_id, root, user_id, body, now),
        )
        task_id = None
        if mention is not None:
            expert_id = mention[1]
            instruction = body[mention.end() :].strip()
            if not instruction:
                raise InstructionRequired
            if not db.execute(
                "SELECT 1 FROM enabled_experts WHERE project_id = ? AND expert_id = ?",
                (project_id, expert_id),
            ).fetchone():
                raise ExpertNotEnabled
            task_id = uuid4().hex
            db.execute(
                """INSERT INTO tasks (id, project_id, message_id, expert_id, instruction, status)
                   VALUES (?, ?, ?, ?, ?, 'queued')""",
                (task_id, project_id, message_id, expert_id, instruction),
            )
            bind_inputs(db, project_id, task_id, version_ids, delivery)
            db.execute(
                """INSERT INTO expert_sessions
                   (id, project_id, thread_id, expert_id, created_at) VALUES (?, ?, ?, ?, ?)
                   ON CONFLICT (project_id, thread_id, expert_id) DO NOTHING""",
                (uuid4().hex, project_id, root, expert_id, now),
            )
            db.execute(
                """INSERT INTO session_tasks (task_id, session_id)
                   SELECT ?, id FROM expert_sessions
                    WHERE project_id = ? AND thread_id = ? AND expert_id = ?""",
                (task_id, project_id, root, expert_id),
            )
            self._new_run(db, task_id, user_id, 1)
        if request_id is not None:
            db.execute(
                """INSERT INTO message_requests (project_id, author_id, request_id, message_id)
                   VALUES (?, ?, ?, ?)""",
                (project_id, user_id, request_id, message_id),
            )
        return {"id": message_id, "thread_id": root, "task_id": task_id}

    @staticmethod
    def _require_thread(db: sqlite3.Connection, project_id: str, thread_id: str) -> None:
        if not db.execute(
            "SELECT 1 FROM messages WHERE project_id = ? AND id = ? AND id = thread_id",
            (project_id, thread_id),
        ).fetchone():
            raise ProjectNotFound

    def threads(self, project_id: str, user_id: str) -> list[dict]:
        with self.connection() as db:
            self._visible(db, project_id, user_id)
            rows = db.execute(
                """SELECT id, body, author_id, created_at
                     FROM messages WHERE project_id = ? AND id = thread_id
                     ORDER BY rowid DESC""",
                (project_id,),
            ).fetchall()
        return [dict(row) for row in rows]

    def feed(
        self, project_id: str, user_id: str, before: str | None, limit: int, search: str = ""
    ) -> dict:
        with self.connection(snapshot=True) as db:
            self._visible(db, project_id, user_id)
            cursor = None
            if before is not None:
                self._require_thread(db, project_id, before)
                cursor = db.execute(
                    "SELECT rowid FROM messages WHERE project_id = ? AND id = ?",
                    (project_id, before),
                ).fetchone()[0]
            rows = db.execute(
                """SELECT m.id, m.body, m.author_id, m.created_at, t.id AS task_id, t.expert_id,
                          r.status, r.result,
                          (SELECT COUNT(*) FROM messages reply WHERE reply.project_id = m.project_id
                            AND reply.thread_id = m.id AND reply.id <> m.id) AS reply_count
                     FROM messages m LEFT JOIN tasks t
                       ON t.project_id = m.project_id AND t.message_id = m.id"""
                + LATEST_RUN
                + """ WHERE m.project_id = ? AND m.id = m.thread_id
                        AND (CAST(? AS BIGINT) IS NULL OR m.rowid < ?)
                        AND (? = '' OR LOWER(m.body) LIKE LOWER(?) ESCAPE '!')
                       ORDER BY m.rowid DESC LIMIT ?""",
                (
                    project_id,
                    cursor,
                    cursor,
                    search,
                    "%" + search.replace("!", "!!").replace("%", "!%").replace("_", "!_") + "%",
                    limit + 1,
                ),
            ).fetchall()
        items = [dict(row) for row in rows[:limit]]
        return {"items": items, "next_before": items[-1]["id"] if len(rows) > limit else None}

    def discussion(self, project_id: str, user_id: str, thread_id: str) -> list[dict]:
        with self.connection() as db:
            self._visible(db, project_id, user_id)
            self._require_thread(db, project_id, thread_id)
            rows = db.execute(
                """SELECT m.id, m.body, m.author_id, m.created_at, t.id AS task_id, t.expert_id,
                          r.id AS run_id, r.attempt, r.status, r.result, r.error
                     FROM messages m LEFT JOIN tasks t
                       ON t.project_id = m.project_id AND t.message_id = m.id"""
                + LATEST_RUN
                + """ WHERE m.project_id = ? AND m.thread_id = ? ORDER BY m.rowid""",
                (project_id, thread_id),
            ).fetchall()
        return [dict(row) for row in rows]

    @staticmethod
    def _task(db: sqlite3.Connection, project_id: str, task_id: str) -> dict:
        row = db.execute(
            TASK_VIEW + " WHERE t.project_id = ? AND t.id = ?", (project_id, task_id)
        ).fetchone()
        if not row:
            raise ProjectNotFound
        return dict(row)

    def tasks(self, project_id: str, user_id: str, before: str | None, limit: int) -> dict:
        with self.connection() as db:
            self._visible(db, project_id, user_id)
            cursor = None
            if before is not None:
                row = db.execute(
                    "SELECT rowid FROM tasks WHERE project_id = ? AND id = ?",
                    (project_id, before),
                ).fetchone()
                if row is None:
                    raise ProjectNotFound
                cursor = row[0]
            rows = db.execute(
                TASK_VIEW
                + """ WHERE t.project_id = ? AND (CAST(? AS BIGINT) IS NULL OR t.rowid < ?)
                      ORDER BY t.rowid DESC LIMIT ?""",
                (project_id, cursor, cursor, limit + 1),
            ).fetchall()
        # Results are fetched on demand in the discussion or in task detail.
        items = [
            {k: value for k, value in dict(row).items() if k not in {"result", "error"}}
            for row in rows[:limit]
        ]
        return {
            "items": items,
            "next_before": items[-1]["id"] if len(rows) > limit else None,
        }

    def task_detail(self, project_id: str, user_id: str, task_id: str) -> dict:
        with self.connection(snapshot=True) as db:
            project = self._visible(db, project_id, user_id)
            task = self._task(db, project_id, task_id)
            runs = db.execute(
                """SELECT id, attempt, actor_id, retry_of, status, queued_at, started_at,
                          finished_at, result, error
                     FROM task_runs WHERE task_id = ? ORDER BY attempt DESC""",
                (task_id,),
            ).fetchall()
            attachments = task_inputs(db, project_id, task_id)
            delivery = delivery_spec(db, task_id)
            session_id = db.execute(
                "SELECT session_id FROM session_tasks WHERE task_id = ?", (task_id,)
            ).fetchone()[0]
        return {
            **task,
            "session_id": session_id,
            "attachments": attachments,
            "delivery": delivery,
            "can_operate": task["author_id"] == user_id or project["role"] == "owner",
            "runs": [dict(row) for row in runs],
        }

    def sessions(self, project_id: str, user_id: str) -> list[dict]:
        with self.connection() as db:
            self._visible(db, project_id, user_id)
            rows = db.execute(
                """SELECT s.id, s.thread_id, s.expert_id, m.body AS topic,
                          COUNT(st.task_id) AS task_count, MAX(t.rowid) AS latest
                     FROM expert_sessions s
                     JOIN messages m ON m.project_id = s.project_id AND m.id = s.thread_id
                     JOIN session_tasks st ON st.session_id = s.id
                     JOIN tasks t ON t.id = st.task_id AND t.project_id = s.project_id
                    WHERE s.project_id = ?
                    GROUP BY s.id, m.body ORDER BY latest DESC LIMIT 50""",
                (project_id,),
            ).fetchall()
        return [dict(row) for row in rows]

    def session(self, project_id: str, user_id: str, session_id: str) -> dict:
        with self.connection(snapshot=True) as db:
            self._visible(db, project_id, user_id)
            row = db.execute(
                """SELECT s.id, s.thread_id, s.expert_id, m.body AS topic
                     FROM expert_sessions s JOIN messages m
                       ON m.project_id = s.project_id AND m.id = s.thread_id
                    WHERE s.project_id = ? AND s.id = ?""",
                (project_id, session_id),
            ).fetchone()
            if row is None:
                raise ProjectNotFound
            entries = db.execute(
                TASK_VIEW
                + """ JOIN session_tasks st ON st.task_id = t.id
                      WHERE t.project_id = ? AND st.session_id = ?
                      ORDER BY m.rowid DESC LIMIT 30""",
                (project_id, session_id),
            ).fetchall()
        return {**dict(row), "entries": [dict(entry) for entry in reversed(entries)]}

    def change_run(
        self, project_id: str, user_id: str, task_id: str, run_id: str, *, retry: bool
    ) -> str:
        with self.connection(write=True) as db:
            project = self._visible(db, project_id, user_id)
            task = self._task(db, project_id, task_id)
            if task["author_id"] != user_id and project["role"] != "owner":
                raise TaskOperatorRequired
            if retry:
                existing = db.execute(
                    "SELECT id FROM task_runs WHERE task_id = ? AND retry_of = ?",
                    (task_id, run_id),
                ).fetchone()
                if existing is not None:
                    return existing["id"]
            if task["run_id"] != run_id:
                raise TaskStateConflict
            if retry:
                if task["status"] not in {"failed", "interrupted"}:
                    raise TaskStateConflict
                return self._new_run(db, task_id, user_id, task["attempt"] + 1, run_id)
            if task["status"] not in {"queued", "canceled"}:
                raise TaskStateConflict
            if task["status"] == "queued":
                db.execute(
                    "UPDATE task_runs SET status = 'canceled', finished_at = ? WHERE id = ?",
                    (int(time.time()), run_id),
                )
            return run_id

    def claim_task(self, *, lease_seconds: int = 120) -> dict | None:
        now = time.time()
        with self.connection(write=True) as db:
            db.execute(
                """UPDATE task_runs SET status = 'interrupted', error = 'interrupted',
                          finished_at = ?, lease_until = NULL
                    WHERE status = 'running' AND lease_until <= ?""",
                (int(now), now),
            )
            row = db.execute(
                """SELECT t.id, t.project_id, t.expert_id, t.message_id, t.instruction,
                          m.author_id, m.thread_id, r.id AS run_id, st.session_id
                     FROM task_runs r JOIN tasks t ON t.id = r.task_id
                     JOIN messages m ON m.project_id = t.project_id AND m.id = t.message_id
                     JOIN session_tasks st ON st.task_id = t.id
                    WHERE r.status = 'queued' AND NOT EXISTS (
                        SELECT 1 FROM session_tasks busy
                        JOIN task_runs active ON active.task_id = busy.task_id
                        WHERE busy.session_id = st.session_id AND active.status = 'running'
                    )
                    ORDER BY r.rowid LIMIT 1"""
            ).fetchone()
            if row is None:
                return None
            db.execute(
                """UPDATE task_runs SET status = 'running', started_at = ?, lease_until = ?
                    WHERE id = ?""",
                (int(now), now + lease_seconds, row["run_id"]),
            )
        return dict(row)

    def context(self, task: dict) -> dict:
        project_id, thread_id = task["project_id"], task["thread_id"]
        with self.connection() as db:
            brief = db.execute(
                "SELECT body FROM project_briefs WHERE project_id = ?", (project_id,)
            ).fetchone()
            preceding = db.execute(
                """SELECT m.body FROM messages m
                    WHERE m.project_id = ? AND m.thread_id = ? AND m.rowid < (
                        SELECT rowid FROM messages WHERE project_id = ? AND id = ?
                    )
                    ORDER BY m.rowid DESC LIMIT 8""",
                (project_id, thread_id, project_id, task["message_id"]),
            ).fetchall()
            history = db.execute(
                TASK_VIEW
                + """ JOIN session_tasks st ON st.task_id = t.id
                      WHERE t.project_id = ? AND m.thread_id = ?
                        AND st.session_id = (SELECT session_id FROM session_tasks WHERE task_id = ?)
                        AND r.status = 'succeeded' AND m.rowid < (
                            SELECT rowid FROM messages WHERE project_id = ? AND id = ?
                        )
                      ORDER BY m.rowid DESC LIMIT 4""",
                (project_id, thread_id, task["id"], project_id, task["message_id"]),
            ).fetchall()
            attachments = model_attachments(db, project_id, task["id"])
            delivery = delivery_spec(db, task["id"])
        return {
            **({"attachments": attachments} if attachments else {}),
            **({"delivery": delivery} if delivery else {}),
            "project_brief": brief["body"] if brief else "",
            "thread": [{"message": row["body"][:900]} for row in reversed(preceding)],
            **(
                {
                    "expert_session": [
                        {"instruction": row["instruction"][:600], "answer": row["result"][:1000]}
                        for row in reversed(history)
                    ]
                }
                if history
                else {}
            ),
            "instruction": task["instruction"],
        }

    def finish_task(
        self, task: dict, *, result: str | None = None, error: str | None = None
    ) -> None:
        status = "interrupted" if error == "interrupted" else "failed" if error else "succeeded"
        with self.connection(write=True) as db:
            db.execute(
                """UPDATE task_runs SET status = ?, result = ?, error = ?, finished_at = ?,
                          lease_until = NULL
                    WHERE task_id = ? AND id = ? AND status = 'running'""",
                (status, result, error, int(time.time()), task["id"], task["run_id"]),
            )
