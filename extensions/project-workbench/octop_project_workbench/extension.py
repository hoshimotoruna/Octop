from __future__ import annotations

import os
import sqlite3
from contextlib import closing, contextmanager
from pathlib import Path
from typing import Annotated
from uuid import uuid4

from fastapi import APIRouter, Depends, FastAPI
from fastapi.responses import FileResponse
from octop.api.deps import current_user
from pydantic import BaseModel, StringConstraints

ASSETS = Path(__file__).parent


class ProjectInput(BaseModel):
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]


class Project(ProjectInput):
    id: str


class ProjectStore:
    def __init__(self, path: Path) -> None:
        self.path = path

    @contextmanager
    def connection(self):
        with closing(sqlite3.connect(self.path)) as database, database:
            yield database

    def initialize(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.connection() as database:
            database.execute(
                """CREATE TABLE IF NOT EXISTS projects (
                    id TEXT PRIMARY KEY,
                    owner_id TEXT NOT NULL,
                    name TEXT NOT NULL
                )"""
            )
            database.execute("CREATE INDEX IF NOT EXISTS projects_owner ON projects(owner_id)")

    def list_for(self, owner_id: str) -> list[Project]:
        with self.connection() as database:
            rows = database.execute(
                "SELECT id, name FROM projects WHERE owner_id = ? ORDER BY name, id",
                (owner_id,),
            ).fetchall()
        return [Project(id=project_id, name=name) for project_id, name in rows]

    def create(self, owner_id: str, name: str) -> Project:
        project = Project(id=uuid4().hex, name=name)
        with self.connection() as database:
            database.execute(
                "INSERT INTO projects (id, owner_id, name) VALUES (?, ?, ?)",
                (project.id, owner_id, project.name),
            )
        return project


class WorkbenchExtension:
    def configure_app(self, app: FastAPI, server) -> None:
        octop_home = Path(os.environ.get("OCTOP_HOME", "~/.octop")).expanduser()
        store = ProjectStore(octop_home / "project-workbench" / "projects.sqlite3")
        store.initialize()
        router = APIRouter()

        @router.get("/workspace", include_in_schema=False)
        def workbench():
            return FileResponse(ASSETS / "index.html", media_type="text/html")

        @router.get("/workspace/workbench.js", include_in_schema=False)
        def workbench_script():
            return FileResponse(ASSETS / "workbench.js", media_type="text/javascript")

        @router.get("/api/project-workbench/projects")
        def list_projects(user=Depends(current_user)) -> list[Project]:
            return store.list_for(str(user.id))

        @router.post("/api/project-workbench/projects", status_code=201)
        def create_project(body: ProjectInput, user=Depends(current_user)) -> Project:
            return store.create(str(user.id), body.name)

        app.include_router(router)


extension = WorkbenchExtension()
