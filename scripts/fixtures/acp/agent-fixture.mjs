#!/usr/bin/env node
// Deterministic ACP v1 agent for the adapter contract tests. It never contacts
// a model, reads a credential, or touches the user's projects.

import fs from "node:fs";

const sessions = new Map();
let nextPermissionId = 9000;
let nextSessionId = 1;
const fixtureArgs = process.argv.slice(2);
const imageInput = fixtureArgs.includes("--image-input");
const loadSession = fixtureArgs.includes("--load-session");
const promptLogIndex = fixtureArgs.indexOf("--prompt-log");
const promptLogPath = promptLogIndex >= 0 ? fixtureArgs[promptLogIndex + 1] ?? "" : "";

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function respond(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function configOptions(session) {
  return [
    {
      id: "thought_level",
      name: "Thought level",
      description: "Fixture reasoning depth",
      category: "thought_level",
      type: "select",
      currentValue: session.thoughtLevel,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: session.model,
      options: [
        { value: "fixture-a", name: "Fixture A" },
        { value: "fixture-b", name: "Fixture B" },
      ],
    },
  ];
}

function finishPrompt(session, stopReason) {
  const prompt = session.prompt;
  if (!prompt) return;
  session.prompt = null;
  respond(prompt.id, { stopReason });
}

function requestPermission(session, prompt) {
  const requestId = nextPermissionId++;
  prompt.permissionId = requestId;
  send({
    jsonrpc: "2.0",
    id: requestId,
    method: "session/request_permission",
    params: {
      sessionId: session.id,
      toolCall: {
        toolCallId: "call-1",
        title: "Run fixture command",
        kind: "execute",
        status: "pending",
      },
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    },
  });
}

function beginPrompt(session, prompt) {
  session.prompt = { id: prompt.id, cancelled: false };
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: session.id,
      update: {
        sessionUpdate: "agent_thought_chunk",
        messageId: "thought-1",
        content: { type: "text", text: "Inspecting the fixture workspace." },
      },
    },
  });
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: session.id,
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId: "agent-1",
        content: { type: "text", text: "Hello from the ACP fixture." },
      },
    },
  });
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: session.id,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call-1",
        title: "Run fixture command",
        kind: "execute",
        status: "pending",
        rawInput: { command: "echo acp-fixture" },
      },
    },
  });
  if (prompt.text.includes("/long")) {
    return;
  }
  requestPermission(session, session.prompt);
}

function handlePermissionResult(session, result) {
  const prompt = session.prompt;
  if (!prompt || prompt.permissionId === undefined) return;
  prompt.permissionId = undefined;
  const outcome = result?.outcome ?? {};
  if (outcome.outcome === "cancelled" || outcome.outcome === "selected" && outcome.optionId === "reject-once") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: session.id,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-1",
          status: "failed",
          content: [
            { type: "content", content: { type: "text", text: "Permission denied." } },
          ],
        },
      },
    });
    finishPrompt(session, "end_turn");
    return;
  }
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: session.id,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-1",
        status: "in_progress",
      },
    },
  });
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: session.id,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-1",
        status: "completed",
        content: [
          { type: "content", content: { type: "text", text: "acp-fixture" } },
        ],
      },
    },
  });
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: session.id,
      update: {
        sessionUpdate: "usage_update",
        used: 53000,
        size: 200000,
        cost: { amount: 0.045, currency: "USD" },
      },
    },
  });
  finishPrompt(session, "end_turn");
}

function handleCancel(session) {
  if (session.prompt) {
    session.prompt.cancelled = true;
    if (session.prompt.permissionId !== undefined) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: session.id,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "call-1",
            status: "failed",
            content: [
              { type: "content", content: { type: "text", text: "Cancelled." } },
            ],
          },
        },
      });
      session.prompt.permissionId = undefined;
    }
    finishPrompt(session, "cancelled");
  }
}

function handle(message) {
  if (message.method === "initialize") {
    respond(message.id, {
      protocolVersion: 1,
      agentCapabilities: { loadSession, promptCapabilities: { image: imageInput } },
      sessionCapabilities: loadSession ? { fork: {}, close: {}, load: {}, resume: {} } : { fork: {}, close: {} },
      agentInfo: { name: "acp-fixture", title: "ACP fixture", version: "1.0.0" },
      authMethods: [],
    });
    return;
  }
  if (message.method === "session/load" || message.method === "session/resume") {
    if (!loadSession) {
      send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: "session load not supported" },
      });
      return;
    }
    const id = String(message.params?.sessionId ?? "").trim();
    if (!id) {
      send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32602, message: "missing sessionId" },
      });
      return;
    }
    const session = {
      id,
      cwd: message.params?.cwd ?? "",
      thoughtLevel: "medium",
      model: "fixture-a",
      prompt: null,
    };
    sessions.set(id, session);
    respond(message.id, {
      sessionId: id,
      configOptions: configOptions(session),
    });
    return;
  }
  if (message.method === "session/new") {
    const id = `fixture-${nextSessionId++}`;
    const session = {
      id,
      cwd: message.params?.cwd ?? "",
      thoughtLevel: "medium",
      model: "fixture-a",
      prompt: null,
    };
    sessions.set(id, session);
    respond(message.id, {
      sessionId: id,
      configOptions: configOptions(session),
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: id,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [
            { name: "test", description: "Run fixture tests" },
            { name: "long", description: "Keep a prompt open for cancellation" },
          ],
        },
      },
    });
    return;
  }
  if (message.method === "session/fork") {
    const parent = sessions.get(message.params?.sessionId);
    if (!parent) {
      send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32002, message: "unknown session" },
      });
      return;
    }
    const id = `fixture-fork-${nextSessionId++}`;
    const session = {
      id,
      cwd: message.params?.cwd ?? parent.cwd,
      thoughtLevel: parent.thoughtLevel,
      model: parent.model,
      prompt: null,
      forkedFrom: parent.id,
    };
    sessions.set(id, session);
    respond(message.id, {
      sessionId: id,
      configOptions: configOptions(session),
    });
    return;
  }
  if (message.method === "session/close") {
    const id = message.params?.sessionId;
    if (!sessions.has(id)) {
      send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32002, message: "unknown session" },
      });
      return;
    }
    sessions.delete(id);
    respond(message.id, {});
    return;
  }
  if (message.method === "session/prompt") {
    const session = sessions.get(message.params?.sessionId);
    if (!session) {
      send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32002, message: "unknown session" },
      });
      return;
    }
    if (promptLogPath) {
      fs.appendFileSync(promptLogPath, `${JSON.stringify(message.params ?? {})}\n`);
    }
    const text = Array.isArray(message.params?.prompt)
      ? message.params.prompt.map((entry) => entry?.text ?? "").join("\n")
      : "";
    beginPrompt(session, { id: message.id, text });
    return;
  }
  if (message.method === "session/set_config_option") {
    const session = sessions.get(message.params?.sessionId);
    if (!session) {
      send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32002, message: "unknown session" },
      });
      return;
    }
    if (message.params?.configId === "thought_level") {
      session.thoughtLevel = String(message.params.value);
    } else if (message.params?.configId === "model") {
      session.model = String(message.params.value);
    }
    respond(message.id, { configOptions: configOptions(session) });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: session.id,
        update: {
          sessionUpdate: "config_option_update",
          configOptions: configOptions(session),
        },
      },
    });
    return;
  }
  if (message.method === "session/cancel") {
    const session = sessions.get(message.params?.sessionId);
    if (session) handleCancel(session);
    return;
  }
  if (message.id !== undefined && message.result !== undefined) {
    for (const session of sessions.values()) {
      if (!session.prompt || session.prompt.permissionId !== message.id) continue;
      handlePermissionResult(session, message.result);
      return;
    }
  }
}

process.stdin.setEncoding("utf8");
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf("\n");
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line) {
      try {
        handle(JSON.parse(line));
      } catch {
        process.exit(2);
      }
    }
    newline = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => process.exit(0));
