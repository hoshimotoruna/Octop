"""Additive database schema for project-level Chief plans."""

CHIEF_SCHEMA = """
CREATE TABLE IF NOT EXISTS chief_plans (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    author_id TEXT NOT NULL,
    goal TEXT NOT NULL,
    sources TEXT NOT NULL,
    assignments TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision > 0),
    status TEXT NOT NULL CHECK (status IN ('draft', 'dispatched')),
    thread_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    dispatched_at INTEGER,
    confirmed_by TEXT,
    FOREIGN KEY (project_id, thread_id) REFERENCES messages(project_id, id)
);
CREATE INDEX IF NOT EXISTS chief_plans_project ON chief_plans(project_id);

CREATE TABLE IF NOT EXISTS chief_plan_tasks (
    plan_id TEXT NOT NULL REFERENCES chief_plans(id),
    position INTEGER NOT NULL,
    task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id),
    PRIMARY KEY (plan_id, position)
);

CREATE TABLE IF NOT EXISTS chief_conversation_turns (
    project_id TEXT NOT NULL REFERENCES projects(id),
    owner_id TEXT NOT NULL,
    position INTEGER NOT NULL CHECK (position > 0),
    request_id TEXT NOT NULL,
    user_message TEXT NOT NULL,
    source_ids TEXT NOT NULL,
    chief_reply TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, owner_id, position),
    UNIQUE (project_id, owner_id, request_id)
);
"""

GOAL_SCHEMA = """
CREATE TABLE IF NOT EXISTS staged_goals (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    title TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('draft', 'active', 'completed', 'canceled')),
    current_stage INTEGER,
    author_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER
);
CREATE INDEX IF NOT EXISTS staged_goals_project ON staged_goals(project_id);

CREATE TABLE IF NOT EXISTS goal_stages (
    goal_id TEXT NOT NULL REFERENCES staged_goals(id),
    position INTEGER NOT NULL CHECK (position BETWEEN 1 AND 4),
    plan_id TEXT NOT NULL REFERENCES chief_plans(id),
    plan_revision INTEGER NOT NULL,
    title TEXT NOT NULL,
    criteria TEXT NOT NULL,
    require_artifacts INTEGER NOT NULL CHECK (require_artifacts IN (0, 1)),
    reserved INTEGER NOT NULL DEFAULT 1 CHECK (reserved IN (0, 1)),
    started_at INTEGER,
    accepted_at INTEGER,
    accepted_by TEXT,
    evidence TEXT,
    PRIMARY KEY (goal_id, position)
);
CREATE UNIQUE INDEX IF NOT EXISTS goal_stages_reserved_plan
    ON goal_stages(plan_id) WHERE reserved = 1;
"""
