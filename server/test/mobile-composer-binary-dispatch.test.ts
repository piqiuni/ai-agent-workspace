import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  LengthPrefixedMessageDecoder,
  encodeBinaryTransferFrame,
  encodeLengthPrefixedMessage,
  parseStrictJson,
  stringifyJson,
} from "@sovrel/mobile-contracts";

import {
  dispatchMobileProtocolBinary,
  dispatchMobileProtocolPlaintext,
  isBinaryTransferPlaintext,
} from "../src/mobile/composer/binaryDispatch.js";
import { GatewayP2pProtocolBridge } from "../src/mobile/p2p/attemptProtocol.js";
import type { MobileAuthContext } from "../src/mobile/protocol/types.js";

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("shared plaintext dispatcher routes binary transfer frames and length-prefixed JSON", async () => {
  const received: unknown[] = [];
  const binary: Uint8Array[] = [];
  const connection = {
    receive: async (message: unknown) => {
      received.push(message);
    },
    receiveBinary: async (frame: Uint8Array) => {
      binary.push(frame);
    },
  };
  const payload = Buffer.from("abc");
  const frame = encodeBinaryTransferFrame({
    transferId: "00000000-0000-4000-8000-000000000001",
    kind: "upload",
    offset: 0,
    sha256: crypto.createHash("sha256").update(payload).digest(),
    payload,
  });
  assert.equal(isBinaryTransferPlaintext(frame), true);
  const decoder = new LengthPrefixedMessageDecoder();
  assert.equal(
    await dispatchMobileProtocolPlaintext({
      connection,
      decoder,
      plaintext: frame,
    }),
    "binary",
  );
  assert.deepEqual(binary, [frame]);
  assert.equal(received.length, 0);

  const json = encodeLengthPrefixedMessage(
    new TextEncoder().encode(
      stringifyJson({ v: 1, type: "hello", clientRequestId: "x" } as never),
    ),
  );
  assert.equal(
    await dispatchMobileProtocolPlaintext({
      connection,
      decoder,
      plaintext: json,
    }),
    "json",
  );
  assert.equal(received.length, 1);
  assert.deepEqual(
    parseStrictJson(
      stringifyJson({ v: 1, type: "hello", clientRequestId: "x" } as never),
    ),
    received[0],
  );
});

test("binary dispatcher rejects generic bytes and missing binary handlers", async () => {
  assert.equal(isBinaryTransferPlaintext(new Uint8Array(63)), false);
  await assert.rejects(
    dispatchMobileProtocolBinary({
      connection: { receive: async () => undefined },
      frame: new Uint8Array(64),
    }),
  );
  const payload = Buffer.from("abc");
  const frame = encodeBinaryTransferFrame({
    transferId: "00000000-0000-4000-8000-000000000001",
    kind: "upload",
    offset: 0,
    sha256: crypto.createHash("sha256").update(payload).digest(),
    payload,
  });
  await assert.rejects(
    dispatchMobileProtocolBinary({
      connection: { receive: async () => undefined },
      frame,
    }),
    /mobile_binary_receive_unavailable/,
  );
});

test("Relay, SSH and P2P plaintext adapters all call the shared binary dispatcher", () => {
  const files = [
    "src/mobile/gateway/relayConnectionManager.ts",
    "src/mobile/ssh/ingress.ts",
    "src/mobile/p2p/attemptProtocol.ts",
  ];
  const sources = files.map((relative) =>
    fs.readFileSync(path.join(serverRoot, relative), "utf8"),
  );
  assert.match(sources[0]!, /dispatchMobileProtocolPlaintext/);
  assert.match(sources[1]!, /dispatchMobileProtocolPlaintext/);
  assert.match(sources[2]!, /dispatchMobileProtocolBinary/);
  for (const source of sources) {
    assert.match(source, /composer\/binaryDispatch\.js/);
  }
});

test("confirmed P2P bridge forwards binary logical messages to the protocol binary handler", async () => {
  const receivedBinary: Uint8Array[] = [];
  const opaqueMessages: Uint8Array[] = [];
  const auth: MobileAuthContext = {
    userId: "user-1",
    deviceId: "dev:v1:test",
    grantRevision: "1",
    grants: ["files.upload"],
  };
  const bridge = new GatewayP2pProtocolBridge({
    deviceId: auth.deviceId,
    p2pSessionId: "p2p-session-1",
    createProtocolConnection: () => ({
      receive: async () => undefined,
      receiveBinary: async (input) => {
        receivedBinary.push(Uint8Array.from(input));
      },
      close: async () => undefined,
      invalidateAuthorization: async () => undefined,
      inFlightCount: () => 0,
      outcomeUnknownCount: () => 0,
    }),
    authorize: async () => ({}) as never,
    sendLogical: async () => undefined,
    isOpen: () => true,
    isConfirmed: () => true,
    onOpaqueLogicalMessage: async (message) => {
      opaqueMessages.push(Uint8Array.from(message.logicalMessage));
    },
  });
  bridge.connect(auth);
  const payload = Buffer.from("abc");
  const frame = encodeBinaryTransferFrame({
    transferId: "00000000-0000-4000-8000-000000000001",
    kind: "upload",
    offset: 0,
    sha256: crypto.createHash("sha256").update(payload).digest(),
    payload,
  });
  await bridge.deliverLogicalMessage({
    kind: "binary",
    logicalMessage: frame,
  } as never);
  assert.deepEqual(receivedBinary, [frame]);
  assert.equal(opaqueMessages.length, 0);

  const opaque = new Uint8Array(70_000).map((_, index) => index & 0xff);
  await bridge.deliverLogicalMessage({
    kind: "binary",
    logicalMessage: opaque,
  } as never);
  assert.deepEqual(opaqueMessages, [opaque]);
  assert.equal(receivedBinary.length, 1);
  await bridge.close(false, "test_complete");
});
