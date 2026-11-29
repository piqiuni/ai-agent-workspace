#!/usr/bin/env python3
"""Minimal proxy-stdio app-server for SSH service smoke tests.

Implements only initialize and a restricted command/exec used by the Hub's
service HTTP proxy. It never loads a model, creates a thread, or writes user
state; command/exec only accepts the loopback proxy command shape.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from typing import Any


def fail(message: str, id: Any) -> None:
    print(
        json.dumps({"id": id, "error": {"code": -32000, "message": message}}),
        flush=True,
    )


def execute(params: dict[str, Any]) -> dict[str, Any]:
    command = params.get("command")
    if not isinstance(command, list) or len(command) < 3:
        raise ValueError("command/exec requires a command array")
    normalized = [str(value) for value in command]
    if normalized[0] not in ("python3", "/usr/bin/python3") or normalized[1] != "-c":
        raise ValueError("only the Hub service proxy command is supported")
    timeout_ms = params.get("timeoutMs")
    timeout = 30.0
    if isinstance(timeout_ms, (int, float)) and timeout_ms > 0:
        timeout = min(float(timeout_ms) / 1000.0, 40.0)
    completed = subprocess.run(
        normalized,
        cwd=params.get("cwd") or None,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )
    return {
        "exitCode": completed.returncode,
        "stdout": completed.stdout,
        "stderr": completed.stderr,
    }


def main() -> int:
    for line in sys.stdin:
        try:
            request = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(request, dict) or request.get("id") is None:
            continue
        try:
            method = request.get("method")
            params = request.get("params") or {}
            if method == "initialize":
                result = {
                    "userAgent": "synthetic-ssh-service-fixture/1.0",
                    "codexHome": os.environ.get("CODEX_HOME", "/tmp"),
                }
            elif method == "command/exec":
                result = execute(params)
            else:
                raise ValueError(f"unsupported method: {method}")
            print(json.dumps({"id": request["id"], "result": result}), flush=True)
        except Exception as error:
            fail(str(error), request.get("id"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
