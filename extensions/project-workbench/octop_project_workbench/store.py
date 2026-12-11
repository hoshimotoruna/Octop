"""SQLite state for the workbench; every discussion query is project-scoped."""

from __future__ import annotations

import sqlite3
import time
from collections.abc import Iterator
from contextlib import closing, contextmanager
from pathlib import Path
from uuid import uuid4

SCHEMA = """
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
CREATE INDEX IF NOT EXISTS tasks_status ON tasks(status);
"""


class ProjectNotFound(Exception):
    """Project or its requested discussion is not visible."""


class OwnerRequired(Exception):
    """Only the project owner may perform this operation."""


class ExpertNotEnabled(Exception):
    """The identifier is not enabled for this project."""


class ProjectStore:
    def __init__(self, path: Path) -> None:
        self.path = path

    @contextmanager
    def connection(self, *, write: bool = False) -> Iterator[sqlite3.Connection]:
        with closing(sqlite3.connect(self.path, timeout=5)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA foreign_keys = ON")
            if write:
                db.execute("BEGIN IMMEDIATE")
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
            # Additive schema: preserve projects and owner IDs from 0.1.0.
            db.executescript(SCHEMA)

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

    def create(self, owner_id: str, name: str) -> dict:
        project_id = uuid4().hex
        with self.connection(write=True) as db:
            db.execute(
                "INSERT INTO projects (id, owner_id, name) VALUES (?, ?, ?)",
                (project_id, owner_id, name),
            )
        return {"id": project_id, "name": name, "role": "owner"}

    def group(self, project_id: str, user_id: str) -> dict:
        with self.connection() as db:
            project = self._visible(db, project_id, user_id)
            members = db.execute(
                "SELECT user_id FROM members WHERE project_id = ? ORDER BY user_id",
                (project_id,),
            ).fetchall()
            experts = db.execute(
                "SELECT expert_id FROM enabled_experts WHERE project_id = ? ORDER BY expert_id",
                (project_id,),
            ).fetchall()
            brief = db.execute(
                "SELECT body FROM project_briefs WHERE project_id = ?", (project_id,)
            ).fetchone()
        return {
            **project,
            "member_ids": [row["user_id"] for row in members],
            "expert_ids": [row["expert_id"] for row in experts],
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
                    "INSERT OR IGNORE INTO members (project_id, user_id) VALUES (?, ?)",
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

    def enable_expert(self, project_id: str, user_id: str, expert_id: str) -> None:
        with self.connection(write=True) as db:
            self._owner(db, project_id, user_id)
            db.execute(
                "INSERT OR IGNORE INTO enabled_experts (project_id, expert_id) VALUES (?, ?)",
                (project_id, expert_id),
            )

    def create_message(
        self,
        project_id: str,
        user_id: str,
        body: str,
        thread_id: str | None,
        mention: tuple[str, str] | None,
    ) -> dict:
        message_id = uuid4().hex
        now = int(time.time())
        with self.connection(write=True) as db:
            self._visible(db, project_id, user_id)
            if thread_id is not None:
                self._require_thread(db, project_id, thread_id)
            root = thread_id or message_id
            db.execute(
                """INSERT INTO messages (id, project_id, thread_id, author_id, body, created_at)
                   VALUES (?, ?, ?, ?, ?, ?)""",
                (message_id, project_id, root, user_id, body, now),
            )
            task_id = None
            if mention:
                expert_id, instruction = mention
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

    def discussion(self, project_id: str, user_id: str, thread_id: str) -> list[dict]:
        with self.connection() as db:
            self._visible(db, project_id, user_id)
            self._require_thread(db, project_id, thread_id)
            rows = db.execute(
                """SELECT m.id, m.body, m.author_id, m.created_at, t.id AS task_id,
                          t.expert_id, t.status, t.result, t.error
                     FROM messages m LEFT JOIN tasks t
                       ON t.project_id = m.project_id AND t.message_id = m.id
                    WHERE m.project_id = ? AND m.thread_id = ?
                    ORDER BY m.rowid""",
                (project_id, thread_id),
            ).fetchall()
        return [dict(row) for row in rows]

    def claim_task(self, *, lease_seconds: int = 120) -> dict | None:
        now = time.time()
        with self.connection(write=True) as db:
            db.execute(
                """UPDATE tasks SET status = 'failed', error = 'interrupted', lease_until = NULL
                    WHERE status = 'running' AND lease_until <= ?""",
                (now,),
            )
            row = db.execute(
                """SELECT t.*, m.author_id, m.thread_id
                     FROM tasks t JOIN messages m
                       ON m.project_id = t.project_id AND m.id = t.message_id
                    WHERE t.status = 'queued' ORDER BY t.rowid LIMIT 1"""
            ).fetchone()
            if row is None:
                return None
            db.execute(
                "UPDATE tasks SET status = 'running', lease_until = ? WHERE id = ?",
                (now + lease_seconds, row["id"]),
            )
        return dict(row)

    def context(self, task: dict) -> dict:
        project_id, thread_id = task["project_id"], task["thread_id"]
        with self.connection() as db:
            brief = db.execute(
                "SELECT body FROM project_briefs WHERE project_id = ?", (project_id,)
            ).fetchone()
            preceding = db.execute(
                """SELECT m.body, t.expert_id, t.result
                     FROM messages m LEFT JOIN tasks t
                       ON t.project_id = m.project_id AND t.message_id = m.id
                    WHERE m.project_id = ? AND m.thread_id = ? AND m.rowid < (
                        SELECT rowid FROM messages WHERE project_id = ? AND id = ?
                    )
                    ORDER BY m.rowid DESC LIMIT 12""",
                (project_id, thread_id, project_id, task["message_id"]),
            ).fetchall()
        return {
            "project_brief": brief["body"] if brief else "",
            "thread": [
                {
                    "message": row["body"][:1500],
                    **(
                        {"expert": row["expert_id"], "answer": row["result"][:1500]}
                        if row["result"]
                        else {}
                    ),
                }
                for row in reversed(preceding)
            ],
            "instruction": task["instruction"],
        }

    def finish_task(self, task: dict, *, result: str | None = None, error: str | None = None):
        with self.connection(write=True) as db:
            db.execute(
                """UPDATE tasks SET status = ?, result = ?, error = ?, lease_until = NULL
                    WHERE project_id = ? AND id = ? AND status = 'running'""",
                (
                    "failed" if error else "succeeded",
                    result,
                    error,
                    task["project_id"],
                    task["id"],
                ),
            )
