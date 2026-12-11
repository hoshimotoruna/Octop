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
"""
