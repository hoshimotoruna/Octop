"""Create and check private SQLite snapshots without stopping Octop."""

from __future__ import annotations

import argparse
import os
import sqlite3
import sys
import time
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

REQUIRED_TABLES = {"projects", "members", "messages", "task_runs"}


def _read_only(path: Path) -> sqlite3.Connection:
    if not path.is_file():
        raise FileNotFoundError(f"Database file not found: {path}")
    return sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=5)


def _validate(db: sqlite3.Connection) -> int:
    tables = {row[0] for row in db.execute("SELECT name FROM sqlite_schema WHERE type = 'table'")}
    if not tables.issuperset(REQUIRED_TABLES):
        raise ValueError("Not an initialized Octop Project Workbench database")
    if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
        raise ValueError("SQLite integrity check failed")
    if db.execute("PRAGMA foreign_key_check").fetchone() is not None:
        raise ValueError("SQLite foreign-key check failed")
    return db.execute(
        "SELECT count(*) FROM task_runs WHERE status IN ('queued', 'running')"
    ).fetchone()[0]


def check_snapshot(path: Path) -> int:
    """Validate a snapshot and report the number of runs that were not idle."""
    with closing(_read_only(path)) as db:
        db.execute("BEGIN")
        return _validate(db)


def create_snapshot(source: Path, output: Path) -> int:
    """Capture committed changes, including WAL; never overwrite an existing path."""
    parent = output.parent.resolve(strict=True)
    output = parent / output.name
    if parent == source.parent.resolve():
        raise ValueError("Choose a backup directory outside the live database directory")
    for suffix in ("", "-journal", "-wal", "-shm"):
        existing = output.with_name(output.name + suffix)
        if existing.exists() or existing.is_symlink():
            raise FileExistsError(f"Output path or companion file already exists: {existing}")

    deadline = time.monotonic() + 120

    def progress(status: int, _remaining: int, _total: int) -> None:
        if status != sqlite3.SQLITE_DONE and time.monotonic() >= deadline:
            raise TimeoutError("Backup did not complete in time; try again when traffic is lower")

    # The unpublished SQLite file and its journals are in a private directory.
    with TemporaryDirectory(prefix=".workbench-backup-", dir=parent) as staging:
        snapshot = Path(staging) / "snapshot.sqlite3"
        snapshot.touch(mode=0o600, exist_ok=False)
        with closing(_read_only(source)) as live, closing(sqlite3.connect(snapshot)) as db:
            live.backup(db, pages=128, progress=progress, sleep=0.05)
            # Publish a self-contained file, not a database with a separate WAL.
            if db.execute("PRAGMA journal_mode=DELETE").fetchone()[0] != "delete":
                raise ValueError("Could not finalize SQLite snapshot")
            active_runs = _validate(db)
        with snapshot.open("rb") as handle:
            os.fsync(handle.fileno())
        # An exclusive publication: a simultaneous backup cannot replace this file.
        os.link(snapshot, output)
    return active_runs


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    create = commands.add_parser("create", help="Create a new snapshot")
    create.add_argument("--home", type=Path, help="Octop home (OCTOP_HOME or ~/.octop)")
    create.add_argument(
        "--output", type=Path, required=True, help="New file in a private directory"
    )
    check = commands.add_parser("check", help="Check a snapshot before using it")
    check.add_argument("file", type=Path)
    check.add_argument("--require-idle", action="store_true", help="Fail if runs were active")

    args = parser.parse_args(argv)
    try:
        if args.command == "create":
            home = args.home or Path(os.environ.get("OCTOP_HOME", "").strip() or "~/.octop")
            path = args.output.expanduser()
            active = create_snapshot(
                home.expanduser() / "project-workbench" / "projects.sqlite3", path
            )
        else:
            path = args.file.expanduser()
            active = check_snapshot(path)
            if args.require_idle and active:
                raise ValueError(f"Snapshot has {active} queued or running run(s); do not start it")
    except (OSError, sqlite3.Error, ValueError) as exc:
        print(f"Workbench backup: {exc}", file=sys.stderr)
        return 1

    print(f"Workbench snapshot verified: {path} (queued or running runs: {active})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
