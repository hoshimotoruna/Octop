"""Workbench-scoped friend requests and explicit project invitations."""

from __future__ import annotations

import sqlite3
import time
from typing import TYPE_CHECKING
from uuid import uuid4

if TYPE_CHECKING:
    from .store import ProjectStore

CONTACT_TABLES = frozenset(("friend_requests", "project_invites"))
CONTACTS_SCHEMA = """
CREATE TABLE IF NOT EXISTS friend_requests (
    id TEXT PRIMARY KEY,
    user_a TEXT NOT NULL,
    user_b TEXT NOT NULL,
    sender_id TEXT NOT NULL CHECK (sender_id IN (user_a, user_b)),
    status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'declined')),
    created_at INTEGER NOT NULL,
    CHECK (user_a <> user_b),
    UNIQUE (user_a, user_b)
);
CREATE INDEX IF NOT EXISTS friend_requests_user_b ON friend_requests (user_b);

CREATE TABLE IF NOT EXISTS project_invites (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    inviter_id TEXT NOT NULL,
    invitee_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'declined', 'revoked')),
    created_at INTEGER NOT NULL,
    CHECK (inviter_id <> invitee_id),
    UNIQUE (project_id, invitee_id)
);
CREATE INDEX IF NOT EXISTS project_invites_inbox ON project_invites (invitee_id, status);
"""


class ContactNotFound(Exception):
    """The request, account or invitation is not visible to this actor."""


class ContactConflict(Exception):
    """The request or invitation is closed and cannot change state."""


class ContactSelf(Exception):
    """Users may only request friendship with someone else."""


def _peer(row, actor_id: str) -> str:
    return row["user_b"] if row["user_a"] == actor_id else row["user_a"]


def _friend(db: sqlite3.Connection, actor_id: str, friend_id: str):
    row = db.execute(
        """SELECT * FROM friend_requests WHERE id = ?
           AND (user_a = ? OR user_b = ?)""",
        (friend_id, actor_id, actor_id),
    ).fetchone()
    if row is None:
        raise ContactNotFound
    return row


def _friend_view(row, actor_id: str) -> dict:
    return {
        "id": row["id"],
        "peer_id": _peer(row, actor_id),
        "direction": "sent" if row["sender_id"] == actor_id else "received",
        "status": row["status"],
    }


def _targets(db: sqlite3.Connection, actor_id: str, friend_ids: tuple[str, ...]) -> tuple[str, ...]:
    targets = []
    for friend_id in dict.fromkeys(friend_ids):
        row = _friend(db, actor_id, friend_id)
        if row["status"] != "accepted":
            raise ContactNotFound
        targets.append(_peer(row, actor_id))
    return tuple(targets)


def _invite_view(row) -> dict:
    return {"id": row["id"], "invitee_id": row["invitee_id"], "status": row["status"]}


def invite_friends(
    db: sqlite3.Connection, project_id: str, actor_id: str, friend_ids: tuple[str, ...]
) -> list[dict]:
    records = []
    for invitee in _targets(db, actor_id, friend_ids):
        existing = db.execute(
            "SELECT * FROM project_invites WHERE project_id = ? AND invitee_id = ?",
            (project_id, invitee),
        ).fetchone()
        if existing:
            records.append(_invite_view(existing))
            continue
        if db.execute(
            "SELECT 1 FROM members WHERE project_id = ? AND user_id = ?", (project_id, invitee)
        ).fetchone():
            continue
        record = {"id": uuid4().hex, "invitee_id": invitee, "status": "pending"}
        db.execute(
            """INSERT INTO project_invites (id, project_id, inviter_id, invitee_id, status, created_at)
               VALUES (?, ?, ?, ?, 'pending', ?)""",
            (record["id"], project_id, actor_id, invitee, int(time.time())),
        )
        records.append(record)
    return records


class Contacts:
    def __init__(self, store: ProjectStore) -> None:
        self.store = store

    def friends(self, actor_id: str) -> list[dict]:
        with self.store.connection() as db:
            rows = db.execute(
                """SELECT * FROM friend_requests WHERE user_a = ? OR user_b = ?
                   ORDER BY created_at DESC, id""",
                (actor_id, actor_id),
            ).fetchall()
            return [_friend_view(row, actor_id) for row in rows]

    def request(self, actor_id: str, peer_id: str) -> dict:
        if actor_id == peer_id:
            raise ContactSelf
        user_a, user_b = sorted((actor_id, peer_id))
        with self.store.connection(write=True) as db:
            db.execute(
                """INSERT INTO friend_requests (id, user_a, user_b, sender_id, status, created_at)
                   VALUES (?, ?, ?, ?, 'pending', ?) ON CONFLICT (user_a, user_b) DO NOTHING""",
                (uuid4().hex, user_a, user_b, actor_id, int(time.time())),
            )
            row = db.execute(
                "SELECT * FROM friend_requests WHERE user_a = ? AND user_b = ?", (user_a, user_b)
            ).fetchone()
            return _friend_view(row, actor_id)

    def respond(self, actor_id: str, friend_id: str, accept: bool) -> dict:
        wanted = "accepted" if accept else "declined"
        with self.store.connection(write=True) as db:
            row = _friend(db, actor_id, friend_id)
            if row["sender_id"] == actor_id:
                raise ContactNotFound
            if row["status"] not in (wanted, "pending"):
                raise ContactConflict
            if row["status"] == "pending":
                db.execute(
                    "UPDATE friend_requests SET status = ? WHERE id = ?", (wanted, friend_id)
                )
            return {**_friend_view(row, actor_id), "status": wanted}

    def targets(self, actor_id: str, friend_ids: tuple[str, ...]) -> tuple[str, ...]:
        with self.store.connection(snapshot=True) as db:
            return _targets(db, actor_id, friend_ids)

    def project_invites(self, project_id: str, actor_id: str) -> list[dict]:
        with self.store.connection(snapshot=True) as db:
            self.store._owner(db, project_id, actor_id)
            return [
                _invite_view(row)
                for row in db.execute(
                    """SELECT id, invitee_id, status FROM project_invites WHERE project_id = ?
                       ORDER BY created_at DESC, id""",
                    (project_id,),
                )
            ]

    def invite(self, project_id: str, actor_id: str, friend_ids: tuple[str, ...]) -> list[dict]:
        with self.store.connection(write=True) as db:
            self.store._owner(db, project_id, actor_id)
            return invite_friends(db, project_id, actor_id, friend_ids)

    def inbox(self, actor_id: str) -> list[dict]:
        with self.store.connection() as db:
            return [
                dict(row)
                for row in db.execute(
                    """SELECT i.id, i.inviter_id, p.name AS project_name
                       FROM project_invites i JOIN projects p ON p.id = i.project_id
                       WHERE i.invitee_id = ? AND i.status = 'pending'
                       ORDER BY i.created_at DESC, i.id""",
                    (actor_id,),
                )
            ]

    def respond_to_invite(self, actor_id: str, invite_id: str, accept: bool) -> dict:
        wanted = "accepted" if accept else "declined"
        with self.store.connection(write=True) as db:
            row = db.execute(
                "SELECT project_id, status FROM project_invites WHERE id = ? AND invitee_id = ?",
                (invite_id, actor_id),
            ).fetchone()
            if row is None:
                raise ContactNotFound
            if row["status"] not in (wanted, "pending"):
                raise ContactConflict
            if row["status"] == "pending":
                if accept:
                    db.execute(
                        """INSERT INTO members (project_id, user_id) VALUES (?, ?)
                           ON CONFLICT (project_id, user_id) DO NOTHING""",
                        (row["project_id"], actor_id),
                    )
                db.execute(
                    "UPDATE project_invites SET status = ? WHERE id = ?", (wanted, invite_id)
                )
            return {
                "id": invite_id,
                "status": wanted,
                **({"project_id": row["project_id"]} if accept else {}),
            }

    def revoke(self, project_id: str, actor_id: str, invite_id: str) -> None:
        with self.store.connection(write=True) as db:
            self.store._owner(db, project_id, actor_id)
            row = db.execute(
                "SELECT status FROM project_invites WHERE project_id = ? AND id = ?",
                (project_id, invite_id),
            ).fetchone()
            if row is None:
                raise ContactNotFound
            if row["status"] not in ("pending", "revoked"):
                raise ContactConflict
            if row["status"] == "pending":
                db.execute(
                    "UPDATE project_invites SET status = 'revoked' WHERE id = ?", (invite_id,)
                )
