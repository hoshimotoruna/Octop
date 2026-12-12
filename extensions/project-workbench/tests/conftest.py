"""Disposable PostgreSQL test fixture; never accepts a DSN from the environment."""

from __future__ import annotations

import os
import socket
import subprocess
from contextlib import closing
from pathlib import Path

import psycopg
import pytest


def free_port():
    with closing(socket.socket()) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


@pytest.fixture
def postgres_cluster(tmp_path):
    configured = os.environ.get("WORKBENCH_POSTGRES_BIN")
    if not configured:
        pytest.skip("Set WORKBENCH_POSTGRES_BIN to a local PostgreSQL binary directory")
    binaries = Path(configured).resolve()
    data = tmp_path / "postgres"
    port = free_port()
    local_env = {k: v for k, v in os.environ.items() if not k.startswith("PG")}
    base = f"postgresql://workbench_pg@127.0.0.1:{port}"

    def run(command, *args):
        subprocess.run([binaries / command, *args], env=local_env, check=True, timeout=60)

    run(
        "initdb", "-D", data, "-U", "workbench_pg", "--auth=trust", "--encoding=UTF8", "--no-locale"
    )
    run(
        "pg_ctl",
        "-D",
        data,
        "-l",
        tmp_path / "postgres.log",
        "-w",
        "start",
        "-o",
        f"-h 127.0.0.1 -p {port} -k ''",
    )
    try:
        with psycopg.connect(base + "/postgres", autocommit=True) as connection:
            connection.execute("CREATE DATABASE workbench_test")
            connection.execute("CREATE DATABASE workbench_restore")
        yield base, run
    finally:
        run("pg_ctl", "-D", data, "-w", "stop", "-m", "fast")
