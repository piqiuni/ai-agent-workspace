import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { fileURLToPath } from "node:url";

const fixture = fileURLToPath(new URL("./synthetic_native_app_server.py", import.meta.url));

function client() {
  const child = spawn(process.env.PYTHON ?? "python3", [fixture], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let nextId = 1;
  const pending = new Map();
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (const line of buffer.split("\n").slice(0, -1)) {
      if (!line) continue;
      const response = JSON.parse(line);
      const resolve = pending.get(response.id);
      pending.delete(response.id);
      if (response.error) resolve({ error: new Error(response.error.message) });
      else resolve({ result: response.result });
    }
    buffer = buffer.split("\n").at(-1) ?? "";
  });
  return {
    request(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, (value) => {
          if (value.error) reject(value.error);
          else resolve(value.result);
        });
        child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      });
    },
    close() { child.kill(); },
  };
}

test("synthetic native fixture supports isolated lifecycle", async () => {
  const c = client();
  try {
    assert.equal((await c.request("initialize", {})).userAgent, "synthetic-native-app-server/1.0");
    const started = await c.request("codex/native/start", { taskPrompt: "fixture task" });
    assert.equal(started.accepted, true);
    const events = await c.request("codex/native/events", { nativeRunId: started.nativeRunId });
    assert.equal(events.events[0].status, "succeeded");
    const result = await c.request("codex/native/collect", { nativeRunId: started.nativeRunId });
    assert.equal(result.summary, "fixture task");
    assert.equal((await c.request("codex/native/cancel", { nativeRunId: started.nativeRunId })).outcome, "unknown");
  } finally {
    c.close();
  }
});

test("synthetic native fixture rejects unknown runs", async () => {
  const c = client();
  try {
    await assert.rejects(c.request("codex/native/events", { nativeRunId: "missing" }), /unknown nativeRunId/);
  } finally {
    c.close();
  }
});
