"""Offline SQLite-to-PostgreSQL workbench migration; never changes the source data."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

import psycopg
from psycopg import sql

from .backup import _read_only, _validate
from .contacts import CONTACT_TABLES
from .postgres import (
    DATABASE_ENV,
    TABLES,
    WorkbenchDatabaseError,
    configure,
    conninfo,
    prepare_schema,
)

_WORKBENCH_SQLITE_VERSION = 4
_BATCH = 16


def _check_source(db: sqlite3.Connection, *, allow_prior_snapshot: bool = False) -> tuple[str, ...]:
    if _validate(db):
        raise WorkbenchDatabaseError("Finish or cancel all queued/running workbench runs first")
    version = db.execute("PRAGMA user_version").fetchone()[0]
    expected = TABLES
    if version in (2, 3) and allow_prior_snapshot:
        # Already-migrated instances may keep their exact old source snapshot.
        prior_missing = CONTACT_TABLES | ({"project_agents"} if version == 2 else set())
        expected = tuple(table for table in TABLES if table not in prior_missing)
    elif version != _WORKBENCH_SQLITE_VERSION:
        raise WorkbenchDatabaseError("Start the current SQLite workbench once before migrating")
    tables = {
        row[0]
        for row in db.execute(
            "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*'"
        )
    }
    if tables != set(expected):
        raise WorkbenchDatabaseError("SQLite schema is not the current workbench table layout")
    return expected


def _ordered_sqlite(db: sqlite3.Connection, table: str):
    return db.execute(f'SELECT rowid, * FROM "{table}" ORDER BY rowid')


def _manifest(cursor) -> dict:
    fingerprint = hashlib.sha256()
    count = 0
    is_file = tuple(d[0] for d in cursor.description) == (
        "rowid",
        "id",
        "file_id",
        "version",
        "author_id",
        "created_at",
        "size",
        "digest",
        "is_text",
        "body",
    )
    for row in cursor:
        values = []
        for value in row:
            if isinstance(value, (bytes, memoryview)):
                digest = hashlib.sha256(value).hexdigest()
                if is_file and (row[6] != len(value) or row[7] != digest):
                    raise WorkbenchDatabaseError(
                        "A stored file version failed its size/digest check"
                    )
                value = {"blob_sha256": digest, "bytes": len(value)}
            values.append(value)
        fingerprint.update(json.dumps(values, ensure_ascii=True, allow_nan=False).encode("ascii"))
        fingerprint.update(b"\n")
        count += 1
    return {"rows": count, "sha256": fingerprint.hexdigest()}


def _digest(manifest: dict) -> str:
    return hashlib.sha256(json.dumps(manifest, sort_keys=True).encode("ascii")).hexdigest()


def sqlite_manifest(path: Path, *, allow_prior_snapshot: bool = False) -> tuple[dict, str]:
    with closing(_read_only(path)) as db:
        db.execute("BEGIN")
        tables = _check_source(db, allow_prior_snapshot=allow_prior_snapshot)
        manifest = {table: _manifest(_ordered_sqlite(db, table)) for table in tables}
    return manifest, _digest(manifest)


def _copy_table(source: sqlite3.Connection, target, table: str) -> None:
    rows = _ordered_sqlite(source, table)
    columns = tuple(d[0] for d in rows.description)
    stmt = sql.SQL("INSERT INTO {} ({}) VALUES ({})").format(
        sql.Identifier(table),
        sql.SQL(", ").join(map(sql.Identifier, columns)),
        sql.SQL(", ").join(sql.Placeholder() for _ in columns),
    )
    with target.cursor() as cur:
        while batch := rows.fetchmany(_BATCH):
            cur.executemany(stmt, batch)
    # An identity RESTART via ALTER TABLE, unlike setval(), rolls back on dry-run.
    last = source.execute(f'SELECT MAX(rowid) FROM "{table}"').fetchone()[0]
    next_rowid = max(1, (last or 0) + 1)
    target.execute(
        sql.SQL("ALTER TABLE {} ALTER COLUMN rowid RESTART WITH {}").format(
            sql.Identifier(table), sql.Literal(next_rowid)
        )
    )


def migrate(path: Path, dsn: str, *, dry_run: bool) -> dict:
    if not path.is_file():
        raise WorkbenchDatabaseError("SQLite source file does not exist")
    # The operator must stop ALL Octop writers. Take a reserved lock as an
    # additional guard against concurrent commits while reading the live database.
    uri = path.resolve().as_uri() + "?mode=rw"
    with closing(sqlite3.connect(uri, uri=True, timeout=5)) as source:
        source.execute("BEGIN IMMEDIATE")
        _check_source(source)
        expected = {table: _manifest(_ordered_sqlite(source, table)) for table in TABLES}
        digest = _digest(expected)
        with psycopg.connect(conninfo(dsn)) as target:
            target.execute("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
            configure(target, write=True)
            already_migrated = prepare_schema(target, allow_create=True)
            if already_migrated is not None or any(
                target.execute(
                    sql.SQL("SELECT 1 FROM {} LIMIT 1").format(sql.Identifier(table))
                ).fetchone()
                for table in TABLES
            ):
                raise WorkbenchDatabaseError("Destination workbench schema must be empty")
            for table in TABLES:
                _copy_table(source, target, table)
            actual = {}
            for table in TABLES:
                with target.cursor(name=f"verify_{table}") as cur:
                    cur.itersize = _BATCH
                    cur.execute(
                        sql.SQL("SELECT * FROM {} ORDER BY rowid").format(sql.Identifier(table))
                    )
                    actual[table] = _manifest(cur)
                if actual[table] != expected[table]:
                    raise WorkbenchDatabaseError(f"Verification failed for table {table}")
            target.execute("UPDATE workbench_schema SET source_digest = %s", (digest,))
            if dry_run:
                target.rollback()
    return {"dry_run": dry_run, "tables": actual, "source_sha256": digest}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sqlite", type=Path, required=True, help="Path to projects.sqlite3")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--dry-run", action="store_true", help="Copy, verify, then roll back")
    mode.add_argument("--apply", action="store_true", help="Commit only after full verification")
    parser.add_argument(
        "--offline",
        action="store_true",
        required=True,
        help="Confirm all Octop writers are stopped",
    )
    args = parser.parse_args(argv)
    try:
        report = migrate(
            args.sqlite.expanduser(), os.environ.get(DATABASE_ENV, ""), dry_run=args.dry_run
        )
    except WorkbenchDatabaseError as exc:
        print(f"Workbench migration: {exc}", file=sys.stderr)
        return 1
    except (OSError, ValueError, sqlite3.Error, psycopg.Error) as exc:
        # A driver error may include a secret, SQL argument or private file content.
        print(
            f"Workbench migration stopped ({type(exc).__name__}); no cutover performed",
            file=sys.stderr,
        )
        return 1
    print(json.dumps(report, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
