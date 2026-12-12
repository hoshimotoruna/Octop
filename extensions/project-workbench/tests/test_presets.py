from __future__ import annotations

import sqlite3
from dataclasses import replace

import pytest
from octop.workbench.octop_project_workbench import presets
from octop.workbench.octop_project_workbench.store import ProjectStore


def test_preset_copies_role_definitions_without_sharing_agent_ids(tmp_path, monkeypatch):
    store = ProjectStore(tmp_path / "presets" / "sqlite.db")
    store.initialize()
    template = presets.team_presets()[0]["id"]
    selection = presets.preset_agents(template, ["margin", "market", "market"], "zh")
    assert [label for label, _ in selection] == ["市场分析", "利润测算"]

    first = store.create("alice", "First", initial_agents=selection)["id"]
    first_agents = store.project_agents(first, "alice")
    market = presets._SYSTEM_PRESETS[0].roles[0]
    first_market = next(item for item in first_agents if item["name"] == market.label["zh"])
    assert (
        store.project_agent(first, "alice", first_market["id"])["instructions"]
        == market.instructions
    )

    original = presets._SYSTEM_PRESETS[0]
    updated = replace(
        original, roles=(replace(market, instructions="Revised role"), *original.roles[1:])
    )
    monkeypatch.setattr(presets, "_SYSTEM_PRESETS", (updated,))
    second_selection = presets.preset_agents(template, ["market"], "zh")
    second = store.create("alice", "Second", initial_agents=second_selection)["id"]
    (second_market,) = store.project_agents(second, "alice")
    assert second_market["id"] != first_market["id"]
    assert (
        store.project_agent(first, "alice", first_market["id"])["instructions"]
        == market.instructions
    )
    assert (
        store.project_agent(second, "alice", second_market["id"])["instructions"] == "Revised role"
    )
    assert store.tasks(second, "alice", None, 10)["items"] == []


def test_roster_rolls_back_with_group_on_insert_failure(tmp_path):
    store = ProjectStore(tmp_path / "presets" / "sqlite.db")
    store.initialize()
    with pytest.raises(sqlite3.IntegrityError):
        store.create(
            "alice", "Invalid", ("builtin",), initial_agents=(("Name", "A"), ("Name", "B"))
        )
    assert store.list_for("alice") == []
    with store.connection() as db:
        assert db.execute("SELECT count(*) FROM enabled_experts").fetchone()[0] == 0
        assert db.execute("SELECT count(*) FROM project_agents").fetchone()[0] == 0
