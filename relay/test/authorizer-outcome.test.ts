import assert from "node:assert/strict";
import test from "node:test";
import WebSocket from "ws";

import { encodeJoinFrame, decodeAcceptedFrame } from "../src/protocol.js";
import { RelayServer } from "../src/server.js";

const ROUTE_ID = "route_outcome_test_012345";

test("Relay distinguishes unavailable authorization and recovers on reconnect", async () => {
  let calls = 0;
  const server = new RelayServer({
    host: "127.0.0.1",
    port: 0,
    allowInsecureLoopback: true,
    authorizer: () => {
      calls += 1;
      return calls === 1
        ? { allowed: false, outcome: "unavailable" }
        : { allowed: true };
    },
  });
  const info = await server.start();
  try {
    const failed = await attemptJoin(info.url);
    assert.deepEqual(failed, { closed: { code: 4011, reason: "control_unavailable" } });
    const recovered = await attemptJoin(info.url);
    assert.ok("accepted" in recovered);
    assert.equal(decodeAcceptedFrame(recovered.accepted).role, "gateway");
    assert.equal(calls, 2);
  } finally {
    await server.close();
  }
});

function attemptJoin(
  url: string,
): Promise<
  | { readonly closed: { readonly code: number; readonly reason: string } }
  | { readonly accepted: Buffer }
> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { perMessageDeflate: false });
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error("relay_outcome_timeout"));
    }, 2_000);
    const finish = (result: Parameters<typeof resolve>[0]): void => {
      clearTimeout(timer);
      resolve(result);
    };
    socket.once("open", () => {
      socket.send(encodeJoinFrame("gateway", ROUTE_ID, Buffer.alloc(32, 7)), {
        binary: true,
      });
    });
    socket.on("message", (data, isBinary) => {
      if (!isBinary) return;
      finish({ accepted: Buffer.from(data as Buffer) });
      socket.close();
    });
    socket.once("close", (code, reason) => {
      finish({ closed: { code, reason: reason.toString("utf8") } });
    });
    socket.on("error", () => {});
  });
}
