import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { StdioTransport } from "../src/rpc/transport.js";

test("stdin pipe errors reject pending RPCs once and remain handled after close", async () => {
  const transport = new StdioTransport({
    command: process.execPath,
    args: ["-e", "process.stdin.resume()"],
  });
  const child = (transport as unknown as { child: ChildProcessWithoutNullStreams }).child;
  const exited = once(child, "exit");
  let closes = 0;
  transport.setHandlers({ onClose: () => { closes++; } });
  try {
    const result = assert.rejects(transport.request("initialize"), /write EPIPE/);
    const error = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    child.stdin.emit("error", error);
    await result;
    assert.equal(transport.closed, true);
    assert.equal(closes, 1);
    child.stdin.emit("error", error);
    assert.equal(closes, 1);
    await assert.rejects(transport.request("initialize"), /transport closed/);
  } finally {
    transport.close();
    await exited;
  }
});
