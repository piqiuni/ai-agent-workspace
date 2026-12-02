#!/usr/bin/env python3
"""Deterministic ACP v1 agent for the SSH transport smoke. No model or creds."""

import json
import sys
import traceback

sessions = {}
next_permission_id = 9000
next_session_id = 1


def send(message):
    sys.stdout.write(json.dumps(message, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def respond(id, result):
    send({"jsonrpc": "2.0", "id": id, "result": result})


def config_options(session):
    return [
        {
            "id": "thought_level",
            "name": "Thought level",
            "description": "Fixture reasoning depth",
            "category": "thought_level",
            "type": "select",
            "currentValue": session["thought_level"],
            "options": [
                {"value": "low", "name": "Low"},
                {"value": "medium", "name": "Medium"},
                {"value": "high", "name": "High"},
            ],
        },
        {
            "id": "model",
            "name": "Model",
            "category": "model",
            "type": "select",
            "currentValue": session["model"],
            "options": [
                {"value": "fixture-a", "name": "Fixture A"},
                {"value": "fixture-b", "name": "Fixture B"},
            ],
        },
    ]


def finish_prompt(session, stop_reason):
    prompt = session.get("prompt")
    if not prompt:
        return
    session["prompt"] = None
    respond(prompt["id"], {"stopReason": stop_reason})


def begin_prompt(session, prompt):
    session["prompt"] = {"id": prompt["id"], "permission": None}
    send(
        {
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": session["id"],
                "update": {
                    "sessionUpdate": "agent_thought_chunk",
                    "messageId": "thought-1",
                    "content": {"type": "text", "text": "Inspecting remote fixture."},
                },
            },
        }
    )
    send(
        {
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": session["id"],
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "messageId": "agent-1",
                    "content": {"type": "text", "text": "Hello from the SSH ACP fixture."},
                },
            },
        }
    )
    send(
        {
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": session["id"],
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "call-1",
                    "title": "Run remote fixture command",
                    "kind": "execute",
                    "status": "pending",
                    "rawInput": {"command": "echo ssh-acp-fixture"},
                },
            },
        }
    )
    text = "\n".join(str(entry.get("text", "")) for entry in prompt.get("prompt", []))
    if "/long" in text:
        return
    request_permission(session)


def request_permission(session):
    global next_permission_id
    prompt = session.get("prompt")
    if not prompt:
        return
    request_id = next_permission_id
    next_permission_id += 1
    prompt["permission"] = request_id
    send(
        {
            "jsonrpc": "2.0",
            "id": request_id,
            "method": "session/request_permission",
            "params": {
                "sessionId": session["id"],
                "toolCall": {
                    "toolCallId": "call-1",
                    "title": "Run remote fixture command",
                    "kind": "execute",
                    "status": "pending",
                },
                "options": [
                    {"optionId": "allow-once", "name": "Allow once", "kind": "allow_once"},
                    {"optionId": "reject-once", "name": "Reject", "kind": "reject_once"},
                ],
            },
        }
    )


def handle_permission(session, result):
    prompt = session.get("prompt")
    if not prompt or prompt.get("permission") is None:
        return
    prompt["permission"] = None
    outcome = result.get("outcome", {})
    if outcome.get("outcome") == "cancelled" or outcome.get("optionId") == "reject-once":
        send(
            {
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": session["id"],
                    "update": {
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": "call-1",
                        "status": "failed",
                        "content": [
                            {"type": "content", "content": {"type": "text", "text": "Denied."}}
                        ],
                    },
                },
            }
        )
        finish_prompt(session, "end_turn")
        return
    send(
        {
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": session["id"],
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "call-1",
                    "status": "completed",
                    "content": [
                        {"type": "content", "content": {"type": "text", "text": "ssh-acp-fixture"}}
                    ],
                },
            },
        }
    )
    send(
        {
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": session["id"],
                "update": {
                    "sessionUpdate": "usage_update",
                    "used": 61000,
                    "size": 200000,
                    "cost": {"amount": 0.061, "currency": "USD"},
                },
            },
        }
    )
    finish_prompt(session, "end_turn")


def handle(message):
    global next_session_id
    method = message.get("method")
    if method == "initialize":
        respond(
            message["id"],
            {
                "protocolVersion": 1,
                "agentCapabilities": {"loadSession": False, "promptCapabilities": {}},
                "agentInfo": {"name": "acp-ssh-fixture", "version": "1.0.0"},
                "authMethods": [],
            },
        )
        return
    if method == "session/new":
        session_id = f"ssh-fixture-{next_session_id}"
        next_session_id += 1
        session = {
            "id": session_id,
            "cwd": message.get("params", {}).get("cwd", ""),
            "thought_level": "medium",
            "model": "fixture-a",
            "prompt": None,
        }
        sessions[session_id] = session
        respond(message["id"], {"sessionId": session_id, "configOptions": config_options(session)})
        send(
            {
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": session_id,
                    "update": {
                        "sessionUpdate": "available_commands_update",
                        "availableCommands": [{"name": "test", "description": "Run fixture tests"}],
                    },
                },
            }
        )
        return
    if method == "session/prompt":
        session = sessions.get(message.get("params", {}).get("sessionId"))
        if not session:
            send({"jsonrpc": "2.0", "id": message["id"], "error": {"code": -32002, "message": "unknown session"}})
            return
        begin_prompt(
            session,
            {"id": message["id"], "prompt": message.get("params", {}).get("prompt", [])},
        )
        return
    if method == "session/set_config_option":
        session = sessions.get(message.get("params", {}).get("sessionId"))
        if not session:
            send({"jsonrpc": "2.0", "id": message["id"], "error": {"code": -32002, "message": "unknown session"}})
            return
        config_id = message.get("params", {}).get("configId")
        value = message.get("params", {}).get("value")
        if config_id == "thought_level":
            session["thought_level"] = str(value)
        elif config_id == "model":
            session["model"] = str(value)
        respond(message["id"], {"configOptions": config_options(session)})
        return
    if method == "session/cancel":
        session = sessions.get(message.get("params", {}).get("sessionId"))
        if session and session.get("prompt"):
            session["prompt"]["permission"] = None
            finish_prompt(session, "cancelled")
        return
    if message.get("id") is not None and "result" in message:
        for session in sessions.values():
            prompt = session.get("prompt")
            if prompt and prompt.get("permission") == message.get("id"):
                handle_permission(session, message.get("result", {}))
                return


for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        handle(json.loads(line))
    except Exception:
        traceback.print_exc()
        sys.exit(2)
