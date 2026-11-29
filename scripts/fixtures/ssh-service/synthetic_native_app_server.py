#!/usr/bin/env python3
"""Deterministic structured Codex native fixture.

This fixture deliberately avoids models, shells, files, and user state. It is
only a protocol contract test endpoint for codex/native/* methods.
"""

from __future__ import annotations

import json
import os
import sys
from typing import Any


RUNS: dict[str, dict[str, Any]] = {}


def reply(request_id: Any, result: Any = None, error: str | None = None) -> None:
    payload: dict[str, Any] = {"id": request_id}
    if error is None:
        payload["result"] = result
    else:
        payload["error"] = {"code": -32000, "message": error}
    print(json.dumps(payload), flush=True)


def main() -> int:
    for line in sys.stdin:
        try:
            request = json.loads(line)
            method = request.get("method")
            params = request.get("params") or {}
            request_id = request.get("id")
            if method == "initialize":
                reply(request_id, {"userAgent": "synthetic-native-app-server/1.0"})
                continue
            if method == "codex/native/start":
                native_id = f"synthetic-{len(RUNS) + 1}"
                RUNS[native_id] = {
                    "state": "running",
                    "cursor": 0,
                    "summary": params.get("taskPrompt", "synthetic task"),
                }
                reply(request_id, {"accepted": True, "nativeRunId": native_id})
                continue
            native_id = params.get("nativeRunId")
            run = RUNS.get(native_id)
            if not run:
                reply(request_id, error="unknown nativeRunId")
                continue
            if method == "codex/native/events":
                if run["state"] == "running":
                    run["state"] = "succeeded"
                    run["cursor"] = 1
                    reply(request_id, {
                        "cursor": "1",
                        "events": [{
                            "kind": "terminal",
                            "nativeRunId": native_id,
                            "status": "succeeded",
                        }],
                    })
                else:
                    reply(request_id, {"cursor": str(run["cursor"]), "events": []})
                continue
            if method == "codex/native/cancel":
                if run["state"] == "running":
                    run["state"] = "canceled"
                    reply(request_id, {"outcome": "acknowledged"})
                else:
                    reply(request_id, {"outcome": "unknown"})
                continue
            if method == "codex/native/collect":
                reply(request_id, {
                    "summary": run["summary"],
                    "error": None if run["state"] == "succeeded" else run["state"],
                })
                continue
            reply(request_id, error=f"unsupported method: {method}")
        except Exception as exc:
            reply(request.get("id") if isinstance(request, dict) else None, error=str(exc))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
