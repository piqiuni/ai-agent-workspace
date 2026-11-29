#!/usr/bin/env python3
"""Deterministic JSON-lines fixture for the structured HostExecutor seam.

The fixture deliberately has no shell, PTY, HTTP or model implementation. It
accepts only the four fixed Codex native methods used by the adapter and keeps
all execution state in memory so a killed process produces an unknown outcome.
"""

from __future__ import annotations

import json
import re
import sys
from dataclasses import dataclass
from typing import Any


ID_RE = re.compile(r"^[^\x00-\x1f\x7f]{1,512}$")
ALLOWED_START = {"executionId", "delegationId", "providerId", "permission", "taskPrompt"}
ALLOWED_EVENTS = {"nativeRunId", "cursor"}
ALLOWED_CANCEL = {"nativeRunId"}
ALLOWED_COLLECT = {"nativeRunId"}


class FixtureError(Exception):
    def __init__(self, message: str, code: str = "invalid_request") -> None:
        super().__init__(message)
        self.code = code


@dataclass
class Run:
    native_id: str
    task_prompt: str
    state: str = "running"
    emitted: bool = False


RUNS: dict[str, Run] = {}


def bounded_id(value: Any, name: str) -> str:
    if not isinstance(value, str) or not ID_RE.fullmatch(value):
        raise FixtureError(f"{name} is invalid")
    return value


def params_object(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise FixtureError("params must be an object")
    return value


def exact_keys(params: dict[str, Any], allowed: set[str]) -> None:
    extras = sorted(set(params) - allowed)
    if extras:
        raise FixtureError(f"unsupported fields: {', '.join(extras)}")


def start(params: Any) -> dict[str, Any]:
    value = params_object(params)
    exact_keys(value, ALLOWED_START)
    execution_id = bounded_id(value.get("executionId"), "executionId")
    bounded_id(value.get("delegationId"), "delegationId")
    if value.get("providerId") != "codex":
        return {
            "accepted": False,
            "code": "provider_unsupported",
            "message": "fixture only supports codex",
        }
    if value.get("permission") not in ("readonly", "workspace", "full"):
        raise FixtureError("permission is invalid")
    prompt = value.get("taskPrompt")
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 32_000:
        raise FixtureError("taskPrompt is empty or too long")
    native_id = f"fixture-run-{execution_id}"
    if native_id in RUNS:
        raise FixtureError("execution already exists", "already_exists")
    RUNS[native_id] = Run(native_id=native_id, task_prompt=prompt)
    return {"accepted": True, "nativeRunId": native_id}


def events(params: Any) -> dict[str, Any]:
    value = params_object(params)
    exact_keys(value, ALLOWED_EVENTS)
    native_id = bounded_id(value.get("nativeRunId"), "nativeRunId")
    run = RUNS.get(native_id)
    if run is None:
        raise FixtureError("native run not found", "not_found")
    cursor = value.get("cursor")
    if cursor is not None:
        bounded_id(cursor, "cursor")
    if cursor == "1" or run.emitted:
        return {"cursor": "1", "events": []}
    if run.state == "running":
        if run.task_prompt == "fixture:succeed":
            run.state = "succeeded"
            event = {"kind": "terminal", "nativeRunId": native_id, "status": "succeeded"}
        elif run.task_prompt == "fixture:cancel":
            event = {"kind": "progress", "nativeRunId": native_id}
        else:
            event = {"kind": "progress", "nativeRunId": native_id}
    else:
        event = {"kind": "terminal", "nativeRunId": native_id, "status": run.state}
    run.emitted = True
    return {"cursor": "1", "events": [event]}


def cancel(params: Any) -> dict[str, Any]:
    value = params_object(params)
    exact_keys(value, ALLOWED_CANCEL)
    native_id = bounded_id(value.get("nativeRunId"), "nativeRunId")
    run = RUNS.get(native_id)
    if run is None:
        raise FixtureError("native run not found", "not_found")
    if run.state in ("succeeded", "failed", "canceled"):
        return {"outcome": "acknowledged"}
    run.state = "canceled"
    run.emitted = False
    return {"outcome": "acknowledged"}


def collect(params: Any) -> dict[str, Any]:
    value = params_object(params)
    exact_keys(value, ALLOWED_COLLECT)
    native_id = bounded_id(value.get("nativeRunId"), "nativeRunId")
    run = RUNS.get(native_id)
    if run is None:
        raise FixtureError("native run not found", "not_found")
    if run.state == "succeeded":
        return {"summary": "fixture completed", "changedFiles": ["fixture/result.txt"]}
    if run.state == "canceled":
        return {"summary": "fixture canceled", "errorCode": "canceled"}
    return {"summary": "fixture not terminal", "errorCode": "not_terminal"}


def dispatch(method: Any, params: Any) -> dict[str, Any]:
    if method == "codex/native/start":
        return start(params)
    if method == "codex/native/events":
        return events(params)
    if method == "codex/native/cancel":
        return cancel(params)
    if method == "codex/native/collect":
        return collect(params)
    raise FixtureError(f"method not found: {method}", "method_not_found")


def emit(message: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(message, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def main() -> int:
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        if line.lower() in ("shutdown", "quit", "exit"):
            return 0
        try:
            request = json.loads(line)
            if not isinstance(request, dict):
                raise FixtureError("request must be an object")
            request_id = request.get("id")
            method = request.get("method")
            result = dispatch(method, request.get("params"))
            emit({"id": request_id, "result": result})
        except FixtureError as error:
            emit({
                "id": request.get("id") if isinstance(locals().get("request"), dict) else None,
                "error": {"code": error.code, "message": str(error)},
            })
        except (json.JSONDecodeError, TypeError) as error:
            emit({"id": None, "error": {"code": "invalid_json", "message": str(error)}})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
