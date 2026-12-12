"""Project files, immutable dispatch references and reviewable task outputs."""

from __future__ import annotations

import csv
import hashlib
import io
import json
import re
import sqlite3
import time
from pathlib import PurePosixPath
from typing import TYPE_CHECKING
from uuid import uuid4

if TYPE_CHECKING:
    from .store import ProjectStore

MAX_UPLOAD = 2 * 1024 * 1024
MAX_PROJECT_BYTES = 64 * 1024 * 1024
MAX_PROJECT_VERSIONS = 500
MAX_ATTACHMENTS = 3
TEXT_SUFFIXES = {".txt", ".md", ".csv", ".json", ".log"}
CONTEXT_CHARS = 3500

ASSET_SCHEMA = """
CREATE TABLE IF NOT EXISTS project_files (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
    name TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('input', 'output'))
);
CREATE INDEX IF NOT EXISTS project_files_project ON project_files(project_id, kind);

CREATE TABLE IF NOT EXISTS file_versions (
    id TEXT PRIMARY KEY, file_id TEXT NOT NULL REFERENCES project_files(id),
    version INTEGER NOT NULL, author_id TEXT NOT NULL, created_at INTEGER NOT NULL,
    size INTEGER NOT NULL, digest TEXT NOT NULL, is_text INTEGER NOT NULL, body BLOB NOT NULL,
    UNIQUE (file_id, version)
);

CREATE TABLE IF NOT EXISTS task_inputs (
    task_id TEXT NOT NULL REFERENCES tasks(id), position INTEGER NOT NULL,
    version_id TEXT NOT NULL REFERENCES file_versions(id),
    PRIMARY KEY (task_id, position), UNIQUE (task_id, version_id)
);

CREATE TABLE IF NOT EXISTS task_delivery (
    task_id TEXT PRIMARY KEY REFERENCES tasks(id), spec TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS project_artifacts (
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL UNIQUE REFERENCES task_runs(id),
    version_id TEXT NOT NULL UNIQUE REFERENCES file_versions(id), checks TEXT NOT NULL,
    review_state TEXT NOT NULL DEFAULT 'pending'
        CHECK (review_state IN ('pending', 'accepted', 'rejected')),
    reviewer_id TEXT, reviewed_at INTEGER, review_note TEXT
);
"""

INPUTS = """
    SELECT v.id AS version_id, f.name, v.version, v.size, f.kind,
           a.id AS artifact_id, source.id AS source_task_id, r.id AS source_run_id,
           source_message.thread_id AS source_thread_id
      FROM task_inputs i JOIN file_versions v ON v.id = i.version_id
      JOIN project_files f ON f.id = v.file_id
      LEFT JOIN project_artifacts a ON a.version_id = v.id
      LEFT JOIN task_runs r ON r.id = a.run_id
      LEFT JOIN tasks source ON source.id = r.task_id AND source.project_id = f.project_id
      LEFT JOIN messages source_message ON source_message.project_id = source.project_id
                                       AND source_message.id = source.message_id
     WHERE i.task_id = ? AND f.project_id = ? AND (
        f.kind = 'input' OR (a.review_state = 'accepted' AND source.id IS NOT NULL)
     )
     ORDER BY i.position
"""

ARTIFACTS = """
    SELECT a.id, a.run_id, a.version_id, a.checks, a.review_state, a.reviewer_id,
           a.reviewed_at, a.review_note, f.name, v.size, v.created_at, v.author_id,
           t.id AS task_id, t.message_id, m.thread_id, r.attempt
      FROM project_artifacts a JOIN file_versions v ON v.id = a.version_id
      JOIN project_files f ON f.id = v.file_id
      JOIN task_runs r ON r.id = a.run_id JOIN tasks t ON t.id = r.task_id
      JOIN messages m ON m.id = t.message_id AND m.project_id = t.project_id
     WHERE f.project_id = ? AND t.project_id = f.project_id
"""


class AssetError(Exception):
    def __init__(self, code: str, status: int = 422) -> None:
        super().__init__(code)
        self.code = code
        self.status = status


def _safe_name(raw: str) -> str:
    name = raw.strip()
    if (
        not name
        or len(name) > 180
        or name in {".", ".."}
        or any(ord(c) < 32 or ord(c) == 127 or c in "/\\" for c in name)
    ):
        raise AssetError("invalid_filename")
    return name


def _text(name: str, body: bytes) -> str | None:
    if PurePosixPath(name.lower()).suffix not in TEXT_SUFFIXES or b"\0" in body:
        return None
    try:
        return body.decode("utf-8-sig")
    except UnicodeDecodeError:
        return None


def delivery_spec(db: sqlite3.Connection, task_id: str | None) -> dict | None:
    row = db.execute("SELECT spec FROM task_delivery WHERE task_id = ?", (task_id,)).fetchone()
    return json.loads(row["spec"]) if row else None


def task_inputs(db: sqlite3.Connection, project_id: str, task_id: str | None) -> list[dict]:
    return [dict(row) for row in db.execute(INPUTS, (task_id, project_id))]


def selected_sources(
    db: sqlite3.Connection, project_id: str, version_ids: tuple[str, ...]
) -> list[dict]:
    if len(version_ids) > MAX_ATTACHMENTS or len(set(version_ids)) != len(version_ids):
        raise AssetError("invalid_attachments")
    selected = []
    for version_id in version_ids:
        row = db.execute(
            """SELECT v.id AS version_id, v.version, v.is_text, v.body, f.name, f.kind,
                      a.review_state, source.id AS source_task_id
                 FROM file_versions v JOIN project_files f ON f.id = v.file_id
                 LEFT JOIN project_artifacts a ON a.version_id = v.id
                 LEFT JOIN task_runs r ON r.id = a.run_id
                 LEFT JOIN tasks source ON source.id = r.task_id AND source.project_id = f.project_id
                WHERE f.project_id = ? AND v.id = ?""",
            (project_id, version_id),
        ).fetchone()
        if row is None:
            raise AssetError("not_found", 404)
        if row["kind"] == "output" and (
            row["review_state"] != "accepted" or row["source_task_id"] is None
        ):
            raise AssetError("artifact_not_accepted", 409)
        if not row["is_text"]:
            raise AssetError("attachment_not_text")
        selected.append(dict(row))
    return selected


def planning_sources(
    db: sqlite3.Connection, project_id: str, version_ids: tuple[str, ...]
) -> list[dict]:
    selected = selected_sources(db, project_id, version_ids)
    output = []
    for index, row in enumerate(selected, 1):
        value = _text(row["name"], row["body"])
        if value is None:
            raise AssetError("attachment_not_text")
        output.append(
            {
                "source": index,
                "name": row["name"],
                "version": row["version"],
                "excerpt": value[:CONTEXT_CHARS],
                "truncated": len(value) > CONTEXT_CHARS,
            }
        )
    return output


def bind_inputs(
    db: sqlite3.Connection,
    project_id: str,
    task_id: str,
    version_ids: tuple[str, ...],
    delivery: dict | None,
) -> None:
    selected_sources(db, project_id, version_ids)
    for position, version_id in enumerate(version_ids):
        db.execute(
            "INSERT INTO task_inputs (task_id, position, version_id) VALUES (?, ?, ?)",
            (task_id, position, version_id),
        )
    if delivery is not None:
        db.execute(
            "INSERT INTO task_delivery (task_id, spec) VALUES (?, ?)",
            (task_id, json.dumps(delivery, ensure_ascii=False)),
        )


def model_attachments(db: sqlite3.Connection, project_id: str, task_id: str) -> list[dict]:
    payload = []
    for ref in task_inputs(db, project_id, task_id):
        row = db.execute(
            "SELECT body FROM file_versions WHERE id = ?", (ref["version_id"],)
        ).fetchone()
        value = _text(ref["name"], row["body"])
        if value is None:
            raise AssetError("attachment_not_text")
        payload.append(
            {
                "name": ref["name"],
                "version": ref["version"],
                "text": value[:CONTEXT_CHARS],
                "truncated": len(value) > CONTEXT_CHARS,
                **({"source": "accepted_project_artifact"} if ref["kind"] == "output" else {}),
            }
        )
    return payload


def _check_csv(text: str, headers: list[str]) -> dict:
    try:
        reader = csv.reader(io.StringIO(text), strict=True)
        actual = [column.strip() for column in next(reader, [])]
        if not actual or not all(actual) or len(set(actual)) != len(actual):
            raise ValueError("invalid header")
        if any(row and len(row) != len(actual) for row in reader):
            raise ValueError("inconsistent columns")
    except (ValueError, csv.Error):
        return {"code": "csv_headers", "passed": False, "reason": "invalid_csv"}
    missing = [key for key in headers if key not in actual]
    return {"code": "csv_headers", "passed": not missing, "missing": missing}


def _artifact(row: sqlite3.Row) -> dict:
    data = dict(row)
    data["checks"] = json.loads(data["checks"])
    return data


class AssetStore:
    def __init__(self, store: ProjectStore) -> None:
        self.store = store

    @staticmethod
    def _capacity(db: sqlite3.Connection, project_id: str, size: int) -> None:
        row = db.execute(
            """SELECT COUNT(*) AS versions, COALESCE(SUM(v.size), 0) AS bytes
                 FROM file_versions v JOIN project_files f ON f.id = v.file_id
                WHERE f.project_id = ?""",
            (project_id,),
        ).fetchone()
        if row["versions"] >= MAX_PROJECT_VERSIONS or row["bytes"] + size > MAX_PROJECT_BYTES:
            raise AssetError("storage_limit", 413)

    @staticmethod
    def _version(
        db: sqlite3.Connection, file_id: str, author_id: str, name: str, body: bytes
    ) -> dict:
        number = db.execute(
            "SELECT COALESCE(MAX(version), 0) + 1 FROM file_versions WHERE file_id = ?", (file_id,)
        ).fetchone()[0]
        data = {
            "id": uuid4().hex,
            "file_id": file_id,
            "version": number,
            "author_id": author_id,
            "created_at": int(time.time()),
            "size": len(body),
            "digest": hashlib.sha256(body).hexdigest(),
            "is_text": _text(name, body) is not None,
        }
        db.execute(
            """INSERT INTO file_versions
               (id, file_id, version, author_id, created_at, size, digest, is_text, body)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                data["id"],
                file_id,
                number,
                author_id,
                data["created_at"],
                data["size"],
                data["digest"],
                int(data["is_text"]),
                body,
            ),
        )
        return data

    def upload(
        self, project_id: str, actor_id: str, name: str, body: bytes, file_id: str | None = None
    ) -> dict:
        with self.store.connection(write=True) as db:
            self.store._visible(db, project_id, actor_id)
            if len(body) > MAX_UPLOAD:
                raise AssetError("file_too_large", 413)
            if not body:
                raise AssetError("empty_file")
            if file_id is None:
                name = _safe_name(name)
                file_id = uuid4().hex
                db.execute(
                    "INSERT INTO project_files (id, project_id, name, kind) VALUES (?, ?, ?, 'input')",
                    (file_id, project_id, name),
                )
            else:
                row = db.execute(
                    "SELECT name FROM project_files WHERE project_id = ? AND id = ? AND kind = 'input'",
                    (project_id, file_id),
                ).fetchone()
                if row is None:
                    raise AssetError("not_found", 404)
                name = row["name"]
            self._capacity(db, project_id, len(body))
            return {"name": name, **self._version(db, file_id, actor_id, name, body)}

    def files(self, project_id: str, actor_id: str) -> list[dict]:
        with self.store.connection() as db:
            self.store._visible(db, project_id, actor_id)
            rows = db.execute(
                """SELECT f.id AS file_id, f.name, v.id, v.version, v.author_id, v.created_at,
                          v.size, v.digest, v.is_text
                     FROM project_files f JOIN file_versions v ON v.file_id = f.id
                    WHERE f.project_id = ? AND f.kind = 'input'
                    ORDER BY f.rowid DESC, v.version DESC""",
                (project_id,),
            ).fetchall()
        files: dict[str, dict] = {}
        for row in rows:
            version = dict(row)
            file_id, name = version.pop("file_id"), version.pop("name")
            version["is_text"] = bool(version["is_text"])
            data = files.setdefault(file_id, {"id": file_id, "name": name, "versions": []})
            data["versions"].append(version)
        return list(files.values())

    def download(self, project_id: str, actor_id: str, version_id: str) -> tuple[str, bytes]:
        with self.store.connection() as db:
            self.store._visible(db, project_id, actor_id)
            result = db.execute(
                """SELECT f.name, f.kind, v.version, v.body
                     FROM file_versions v JOIN project_files f ON f.id = v.file_id
                    WHERE f.project_id = ? AND v.id = ?""",
                (project_id, version_id),
            ).fetchone()
            if result is None:
                raise AssetError("not_found", 404)
        original = PurePosixPath(result["name"])
        name = (
            f"{original.stem}-v{result['version']}{original.suffix}"
            if result["kind"] == "input"
            else result["name"]
        )
        return name, result["body"]

    def archive(self, project_id: str, actor_id: str, task_id: str, run_id: str) -> dict:
        with self.store.connection(write=True) as db:
            self.store._visible(db, project_id, actor_id)
            run = db.execute(
                """SELECT r.attempt, r.status, r.result
                     FROM task_runs r JOIN tasks t ON t.id = r.task_id
                    WHERE t.project_id = ? AND t.id = ? AND r.id = ?""",
                (project_id, task_id, run_id),
            ).fetchone()
            if run is None:
                raise AssetError("not_found", 404)
            if run["status"] != "succeeded" or not run["result"]:
                raise AssetError("run_not_archivable", 409)
            existing = db.execute(ARTIFACTS + " AND a.run_id = ?", (project_id, run_id)).fetchone()
            if existing:
                return _artifact(existing)
            spec = delivery_spec(db, task_id) or {"format": "md", "headers": []}
            result = run["result"].strip()
            ext = spec["format"]
            if ext == "csv":
                marker = chr(96) * 3
                fence = re.fullmatch(
                    marker + r"(?:csv)?[ \t]*\r?\n(.*?)\r?\n" + marker,
                    result,
                    re.DOTALL | re.IGNORECASE,
                )
                if fence:
                    result = fence[1].strip()
            body = (result + "\n").encode("utf-8")
            self._capacity(db, project_id, len(body))
            checks = [{"code": "file_exists", "passed": bool(result)}]
            if ext == "csv":
                checks.append(_check_csv(result, spec["headers"]))
            file_id, archive_id = uuid4().hex, uuid4().hex
            name = f"task-{task_id[:12]}-run-{run['attempt']}.{ext}"
            db.execute(
                "INSERT INTO project_files (id, project_id, name, kind) VALUES (?, ?, ?, 'output')",
                (file_id, project_id, name),
            )
            version = self._version(db, file_id, actor_id, name, body)
            db.execute(
                "INSERT INTO project_artifacts (id, run_id, version_id, checks) VALUES (?, ?, ?, ?)",
                (archive_id, run_id, version["id"], json.dumps(checks, ensure_ascii=False)),
            )
            row = db.execute(ARTIFACTS + " AND a.id = ?", (project_id, archive_id)).fetchone()
        return _artifact(row)

    def artifacts(self, project_id: str, actor_id: str) -> list[dict]:
        with self.store.connection() as db:
            self.store._visible(db, project_id, actor_id)
            rows = db.execute(ARTIFACTS + " ORDER BY a.rowid DESC", (project_id,)).fetchall()
        return [_artifact(row) for row in rows]

    def review(
        self, project_id: str, actor_id: str, artifact_id: str, accept: bool, note: str
    ) -> dict:
        with self.store.connection(write=True) as db:
            self.store._owner(db, project_id, actor_id)
            row = db.execute(ARTIFACTS + " AND a.id = ?", (project_id, artifact_id)).fetchone()
            if row is None:
                raise AssetError("not_found", 404)
            data = _artifact(row)
            state = "accepted" if accept else "rejected"
            if data["review_state"] != "pending":
                if state == data["review_state"] and note == data["review_note"]:
                    return data
                raise AssetError("already_reviewed", 409)
            if accept and not all(check["passed"] for check in data["checks"]):
                raise AssetError("checks_failed", 409)
            now = int(time.time())
            db.execute(
                """UPDATE project_artifacts SET review_state = ?, reviewer_id = ?,
                          reviewed_at = ?, review_note = ? WHERE id = ?""",
                (state, actor_id, now, note, artifact_id),
            )
            return {
                **data,
                "review_state": state,
                "reviewer_id": actor_id,
                "reviewed_at": now,
                "review_note": note,
            }
