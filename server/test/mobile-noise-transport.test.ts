import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  MAX_APPLICATION_PAYLOAD_BYTES,
  MAX_NOISE_MESSAGE_BYTES,
  MAX_NOISE_OUTER_FRAME_BYTES,
} from "@sovrel/p2p-transport";
import {
  RustNoiseResponderEngine,
  type GatewayNoiseBinding,
  type GatewayNoiseRoute,
} from "../src/mobile/gateway/noiseTransport.js";

function outerFrame(noiseMessage: Uint8Array): Uint8Array {
  const output = Buffer.alloc(4 + noiseMessage.byteLength);
  output.writeUInt32BE(noiseMessage.byteLength, 0);
  output.set(noiseMessage, 4);
  return output;
}

function createFakeNoiseSidecar(options: {
  readonly beginGate?: Promise<void>;
  readonly closeFailures?: number;
} = {}) {
  const requests: Array<Record<string, unknown>> = [];
  let resolveBeginSeen!: () => void;
  const beginSeen = new Promise<void>((resolve) => {
    resolveBeginSeen = resolve;
  });
  let closeFailures = options.closeFailures ?? 0;
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    kill(): boolean;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => true;
  const maxFrameHex = Buffer.from(
    outerFrame(new Uint8Array(MAX_NOISE_MESSAGE_BYTES)),
  ).toString("hex");
  let input = "";

  const reply = (id: number, result: Record<string, unknown>): void => {
    child.stdout.write(`${JSON.stringify({ id, ok: true, result })}\n`);
  };
  const reject = (id: number, error: string): void => {
    child.stdout.write(`${JSON.stringify({ id, ok: false, error })}\n`);
  };

  child.stdin.on("data", (chunk: Buffer | string) => {
    input += chunk.toString();
    let newline = input.indexOf("\n");
    while (newline >= 0) {
      const line = input.slice(0, newline);
      input = input.slice(newline + 1);
      newline = input.indexOf("\n");
      if (!line) continue;
      const request = JSON.parse(line) as Record<string, unknown>;
      requests.push(request);
      const id = request.id as number;
      switch (request.op) {
        case "begin":
          resolveBeginSeen();
          if (options.beginGate) {
            void options.beginGate.then(() => reply(id, { handleId: "noise-1" }));
          } else {
            reply(id, { handleId: "noise-1" });
          }
          break;
        case "readHandshake":
          reply(id, { payload: "" });
          break;
        case "writeHandshake":
          reply(id, { frame: Buffer.from(outerFrame(Uint8Array.of(0x42))).toString("hex") });
          break;
        case "finish":
          reply(id, { handshakeHash: "11".repeat(32) });
          break;
        case "seal":
          reply(id, { frame: maxFrameHex });
          break;
        case "open":
          reply(id, { payload: "6869" });
          break;
        case "close":
          if (closeFailures > 0) {
            closeFailures -= 1;
            reject(id, "close_failed");
          } else {
            reply(id, {});
          }
          break;
        default:
          child.stdout.write(
            `${JSON.stringify({ id, ok: false, error: "invalid_operation" })}\n`,
          );
      }
    }
  });

  type EngineOptions = NonNullable<
    ConstructorParameters<typeof RustNoiseResponderEngine>[0]
  >;
  const spawnImpl = (() => child) as unknown as NonNullable<EngineOptions["spawnImpl"]>;
  return { spawnImpl, requests, beginSeen };
}

function bindingFor(route: GatewayNoiseRoute): GatewayNoiseBinding {
  return {
    gatewayId: "gw:v1:11111111-1111-4111-8111-111111111111",
    deviceId: "dev:v1:22222222-2222-4222-8222-222222222222",
    gatewayKeyEpoch: 1,
    deviceKeyEpoch: 1,
    capabilitySetDigest: new Uint8Array(32).fill(1),
    route,
    bootstrapDigest: new Uint8Array(32).fill(2),
    connectionNonce: new Uint8Array(32).fill(3),
  };
}

test("Gateway Rust Noise sessions accept 65,539 outer frames and reject 65,540 for Relay and SSH", async () => {
  const routes: readonly GatewayNoiseRoute[] = [
    { kind: "relay", routeId: "route_1234567890abcdef" },
    {
      kind: "ssh",
      host: "win-gw.example.test",
      port: 22_222,
      username: "sovrel-mobile",
      hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
      mobileProtocolPort: 19_443,
    },
  ];

  for (const route of routes) {
    const sidecar = createFakeNoiseSidecar();
    const engine = new RustNoiseResponderEngine({
      executablePath: process.execPath,
      requestTimeoutMs: 5_000,
      spawnImpl: sidecar.spawnImpl,
    });
    try {
      const binding = bindingFor(route);
      const handshake = await engine.startResponder({
        binding,
        gatewayX25519PrivateKey: new Uint8Array(32).fill(7),
      });
      const begin = sidecar.requests.find((request) => request.op === "begin") as
        | { readonly binding: { readonly route: GatewayNoiseRoute } }
        | undefined;
      assert.deepEqual(begin?.binding.route, route);
      await assert.rejects(
        handshake.readInitiatorMessage(new Uint8Array(MAX_NOISE_OUTER_FRAME_BYTES + 1)),
        /gateway_noise_handshake_frame_invalid/u,
      );
      assert.deepEqual(
        await handshake.readInitiatorMessage(outerFrame(Uint8Array.of(1))),
        new Uint8Array(),
      );
      assert.equal((await handshake.createResponderMessage()).byteLength, 5);
      const finished = await handshake.finish(new Uint8Array(32).fill(8));
      const session = finished.session;

      const sealed = await session.seal(new Uint8Array(MAX_APPLICATION_PAYLOAD_BYTES));
      assert.equal(sealed.byteLength, MAX_NOISE_OUTER_FRAME_BYTES);
      const seal = sidecar.requests.find((request) => request.op === "seal");
      assert.equal(String(seal?.payload).length, MAX_APPLICATION_PAYLOAD_BYTES * 2);
      await assert.rejects(
        session.seal(new Uint8Array(MAX_APPLICATION_PAYLOAD_BYTES + 1)),
        /gateway_noise_session_closed/u,
      );
      assert.equal(sidecar.requests.filter((request) => request.op === "seal").length, 1);

      const maxOuter = outerFrame(new Uint8Array(MAX_NOISE_MESSAGE_BYTES));
      assert.equal(maxOuter.byteLength, MAX_NOISE_OUTER_FRAME_BYTES);
      assert.deepEqual(await session.open(maxOuter), Uint8Array.of(0x68, 0x69));
      const open = sidecar.requests.find((request) => request.op === "open");
      assert.equal(String(open?.frame).length, MAX_NOISE_OUTER_FRAME_BYTES * 2);

      await assert.rejects(
        session.open(new Uint8Array(MAX_NOISE_OUTER_FRAME_BYTES + 1)),
        /gateway_noise_record_invalid/u,
      );
      assert.equal(sidecar.requests.filter((request) => request.op === "open").length, 1);
      await assert.rejects(
        session.seal(new Uint8Array(1)),
        /gateway_noise_session_closed/u,
      );
    } finally {
      await engine.close();
    }
  }
});

test("Rust Noise begin retains a late handle when abort races and close fails first", async () => {
  let releaseBegin!: () => void;
  const beginGate = new Promise<void>((resolve) => {
    releaseBegin = resolve;
  });
  const sidecar = createFakeNoiseSidecar({
    beginGate,
    closeFailures: 1,
  });
  const engine = new RustNoiseResponderEngine({
    executablePath: process.execPath,
    requestTimeoutMs: 1_000,
    spawnImpl: sidecar.spawnImpl,
  });
  try {
    const controller = new AbortController();
    const pending = engine.beginBoundResponder(
      {
        route: { kind: "relay", routeId: "route_1234567890abcdef" },
      },
      new Uint8Array(32).fill(7),
      controller.signal,
    );
    await sidecar.beginSeen;
    controller.abort();
    releaseBegin();
    const handleId = await pending;
    assert.equal(handleId, "noise-1");
    await assert.rejects(
      () => engine.requestForHandle(handleId, { op: "close" }),
      /close_failed/u,
    );
    await engine.requestForHandle(handleId, { op: "close" });
    assert.equal(sidecar.requests.filter((request) => request.op === "close").length, 2);
  } finally {
    await engine.close();
  }
});
