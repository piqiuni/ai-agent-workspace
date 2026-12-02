#!/usr/bin/env node
// Deterministic adversarial ACP child for transport hardening tests. It never
// contacts a model, reads a credential, or touches the user's projects.

const mode = process.argv[2] ?? "silent";
let nextSessionId = 1;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function respond(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function configOptions() {
  return [
    {
      id: "thought_level",
      name: "Thought level",
      type: "select",
      currentValue: "medium",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
      ],
    },
  ];
}

function sendMalformedUpdates(sessionId) {
  const update = (value) =>
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: value },
    });

  update(null);
  update({});
  update({ sessionUpdate: 17 });
  update({
    sessionUpdate: "usage_update",
    used: "123",
    size: null,
    cost: { amount: "9.5", currency: "" },
  });
  update({ sessionUpdate: "tool_call" });
  update({
    sessionUpdate: "tool_call_update",
    toolCallId: "",
    status: { bad: true },
  });
  update({ sessionUpdate: "config_option_update", configOptions: "not-an-array" });
  update({
    sessionUpdate: "available_commands_update",
    availableCommands: "not-an-array",
  });
  update({
    sessionUpdate: "available_commands_update",
    availableCommands: Array.from({ length: 100 }, (_, index) => ({
      name: `cmd-${index}`,
      description: "fixture command",
    })),
  });
  update({
    sessionUpdate: "agent_message_chunk",
    messageId: "malformed-big",
    content: { type: "text", text: "z".repeat(60_000) },
  });
  update({
    sessionUpdate: "agent_message_chunk",
    messageId: "malformed-ok",
    content: { type: "text", text: "malformed fixture still alive" },
  });
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: "not-an-object",
  });
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update: "not-an-object" },
  });
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: "foreign-session",
      update: {
        sessionUpdate: "usage_update",
        used: 999_999,
        size: 1_000_000,
        cost: { amount: 99, currency: "USD" },
      },
    },
  });
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: "foreign-session",
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: [{ name: "foreign", description: "must be ignored" }],
      },
    },
  });
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: "foreign-session",
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId: "foreign",
        content: { type: "text", text: "FOREIGN SESSION UPDATE" },
      },
    },
  });
}

function handle(message) {
  if (message.method === "initialize") {
    if (mode === "non-json") {
      process.stdout.write("this line is not json\n");
      return;
    }
    if (mode === "oversize") {
      process.stdout.write(`${"x".repeat(3 * 1024 * 1024)}\n`);
      return;
    }
    if (mode === "null-line") {
      process.stdout.write("null\n");
      return;
    }
    respond(message.id, {
      protocolVersion: 1,
      agentCapabilities: { loadSession: false, promptCapabilities: {} },
      agentInfo: { name: "acp-hardening-fixture", title: "Hardening fixture", version: "1.0.0" },
      authMethods: [],
    });
    return;
  }

  if (message.method === "session/new") {
    const sessionId = `hardening-${nextSessionId++}`;
    respond(message.id, { sessionId, configOptions: configOptions() });
    return;
  }

  if (message.method === "session/prompt") {
    if (mode === "late") {
      setTimeout(() => respond(message.id, { stopReason: "end_turn" }), 250);
      return;
    }
    if (mode === "malformed") {
      sendMalformedUpdates(message.params?.sessionId);
      respond(message.id, { stopReason: "end_turn" });
      return;
    }
    return;
  }

  if (message.method === "session/set_config_option") {
    respond(message.id, { configOptions: configOptions() });
    return;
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
