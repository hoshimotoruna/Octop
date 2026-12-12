from __future__ import annotations

import sqlite3
from contextlib import closing
from pathlib import Path

import pytest
from octop.workbench.octop_project_workbench.backup import check_snapshot, create_snapshot, main
from octop.workbench.octop_project_workbench.store import ProjectStore


@pytest.fixture
def store(tmp_path):
    database = ProjectStore(tmp_path / "instance" / "project-workbench" / "projects.sqlite3")
    database.initialize()
    return database


def test_online_backup_includes_uncheckpointed_rows(store, tmp_path):
    output = tmp_path / "workbench #1?.sqlite3"
    with closing(sqlite3.connect(store.path)) as reader:
        reader.execute("BEGIN")
        assert reader.execute("SELECT count(*) FROM projects").fetchone() == (0,)
        project = store.create("user-1", "Before backup")
        assert Path(str(store.path) + "-wal").stat().st_size > 0
        assert create_snapshot(store.path, output) == 0
        assert reader.execute("SELECT count(*) FROM projects").fetchone() == (0,)
        store.create("user-1", "After backup")

    with closing(sqlite3.connect(output)) as copied:
        assert copied.execute("SELECT id, name FROM projects").fetchall() == [
            (project["id"], "Before backup")
        ]
        assert copied.execute("PRAGMA journal_mode").fetchone() == ("delete",)
    assert check_snapshot(output) == 0
    assert output.stat().st_mode & 0o777 == 0o600
    assert list(tmp_path.glob(".workbench-backup-*")) == []
    assert not any(path.name.startswith(output.name + "-") for path in tmp_path.iterdir())


def test_rejects_existing_output_and_live_directory(store, tmp_path):
    output = tmp_path / "existing.sqlite3"
    output.write_bytes(b"existing backup")
    with pytest.raises(FileExistsError):
        create_snapshot(store.path, output)
    assert output.read_bytes() == b"existing backup"
    dangling = tmp_path / "dangling.sqlite3"
    dangling.symlink_to(tmp_path / "missing")
    with pytest.raises(FileExistsError):
        create_snapshot(store.path, dangling)
    stale_wal = tmp_path / "stale.sqlite3-wal"
    stale_wal.touch()
    with pytest.raises(FileExistsError):
        create_snapshot(store.path, tmp_path / "stale.sqlite3")
    assert stale_wal.exists()
    with pytest.raises(ValueError, match="live database directory"):
        create_snapshot(store.path, store.path.with_suffix(".bak"))


def test_rejects_missing_unrelated_or_corrupt_database(tmp_path):
    output = tmp_path / "output.sqlite3"
    source = tmp_path / "source"
    source.mkdir()
    for file, error in [
        (source / "missing.sqlite3", FileNotFoundError),
        (source / "unrelated.sqlite3", ValueError),
        (source / "corrupt.sqlite3", sqlite3.DatabaseError),
    ]:
        if error is ValueError:
            with closing(sqlite3.connect(file)) as unrelated:
                unrelated.execute("CREATE TABLE other (id TEXT)")
        elif error is sqlite3.DatabaseError:
            file.write_bytes(b"not a SQLite database")
        with pytest.raises(error):
            create_snapshot(file, output)
        assert not output.exists()
        assert not (source / "missing.sqlite3").exists()
        assert list(tmp_path.glob(".workbench-backup-*")) == []


def test_idle_check_reports_queued_runs(store, tmp_path, monkeypatch, capsys):
    project = store.create("user-1", "Trial")
    store.enable_expert(project["id"], "user-1", "ops-engineer")
    store.create_message(project["id"], "user-1", "@ops-engineer draft")
    monkeypatch.setenv("OCTOP_HOME", str(store.path.parent.parent))
    output = tmp_path / "snapshot.sqlite3"
    assert main(["create", "--output", str(output)]) == 0
    assert "queued or running runs: 1" in capsys.readouterr().out
    assert main(["check", str(output), "--require-idle"]) == 1
    assert "do not start it" in capsys.readouterr().err
    assert check_snapshot(output) == 1
