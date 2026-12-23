import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  MAX_NOISE_OUTER_FRAME_BYTES,
  PRIMARY_TRANSPORT_PROFILE,
} from "@sovrel/p2p-transport";
import test from "node:test";

import {
  probeMobileNoiseBinary,
  resolveMobileNoiseBinary,
} from "../src/mobile/gateway/noiseBinary.js";
import { RustNoiseResponderEngine } from "../src/mobile/gateway/noiseTransport.js";
import {
  createRustP2pNoiseResponderEngine,
  serializeGatewayP2pNoiseBinding,
} from "../src/mobile/p2p/rustNoiseEngine.js";
import type { GatewayP2pNoiseBinding } from "../src/mobile/p2p/types.js";

const DIGEST = "11".repeat(32);
const RFC7748_MOBILE_PRIVATE =
  "77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a";
const RFC7748_MOBILE_PUBLIC =
  "8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a";
const RFC7748_GATEWAY_PRIVATE =
  "5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb";
const RFC7748_GATEWAY_PUBLIC =
  "de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f";
const SIDECAR_PATH = resolveMobileNoiseBinary().path;

function binding(overrides: Partial<GatewayP2pNoiseBinding> = {}): GatewayP2pNoiseBinding {
  return {
    gatewayId: "gw:v1:11111111-1111-4111-8111-111111111111",
    deviceId: "dev:v1:22222222-2222-4222-8222-222222222222",
    gatewayKeyEpoch: 1,
    deviceKeyEpoch: 1,
    grantRevision: 1,
    routeGeneration: 1,
    p2pPolicyRevision: 1,
    killGeneration: 0,
    p2pSessionId: "33333333-3333-4333-8333-333333333333",
    capabilitySetDigest: DIGEST,
    bootstrapDigest: DIGEST,
    connectionNonce: "22".repeat(32),
    sessionScopeDigest: "33".repeat(32),
    offerDigest: "44".repeat(32),
    answerDigest: "55".repeat(32),
    transportProfileDigest: "66".repeat(32),
    p2pBindingDigest: "77".repeat(32),
    ...overrides,
  };
}

function stubDelegate(
  expectedMobilePublicKey: string,
  captured?: { binding?: Record<string, unknown>; finish?: Record<string, unknown> },
): RustNoiseResponderEngine {
  const delegate = new RustNoiseResponderEngine();
  delegate.beginBoundResponder = async (serialized) => {
    if (captured) captured.binding = serialized;
    return "noise-1";
  };
  delegate.requestForHandle = async (_handleId, payload) => {
    if (payload.op === "readHandshake") return { payload: "" };
    if (payload.op === "writeHandshake") return { frame: "0102" };
    if (payload.op === "finish") {
      if (captured) captured.finish = payload;
      assert.equal(payload.expectedMobilePublicKey, expectedMobilePublicKey);
      return { handshakeHash: "aa".repeat(32) };
    }
    if (payload.op === "seal") return { frame: "00000001bb" };
    if (payload.op === "open") return { payload: "7b7d" };
    if (payload.op === "close") return {};
    throw new Error(`unexpected op: ${String(payload.op)}`);
  };
  return delegate;
}

test("Rust P2P responder serializes the P2P domain binding and preserves 65,539-byte frames", async () => {
  const value = binding();
  const captured: { binding?: Record<string, unknown>; finish?: Record<string, unknown> } = {};
  const engine = createRustP2pNoiseResponderEngine(
    stubDelegate("02".repeat(32), captured),
  );
  const handshake = await engine.startResponder({
    binding: value,
    gatewayX25519PrivateKey: Uint8Array.from(Buffer.alloc(32, 0x01)),
  });
  assert.equal(
    (captured.binding?.route as Record<string, unknown>).kind,
    "p2p",
  );
  assert.equal(
    (captured.binding?.route as Record<string, unknown>).p2pBindingDigest,
    value.p2pBindingDigest,
  );
  assert.deepEqual(captured.binding?.route, {
    kind: "p2p",
    p2pBindingDigest: value.p2pBindingDigest,
  });
  assert.deepEqual(await handshake.readInitiatorMessage(Uint8Array.of(9)), new Uint8Array());
  assert.deepEqual(await handshake.createResponderMessage(), Uint8Array.of(1, 2));
  const finished = await handshake.finish(Uint8Array.from(Buffer.alloc(32, 0x02)));
  assert.equal(finished.p2pBindingDigest, value.p2pBindingDigest);
  assert.equal(finished.handshakeHash.byteLength, 32);
  assert.equal(
    captured.finish?.expectedMobilePublicKey,
    "02".repeat(32),
  );
  assert.equal(captured.finish?.expectedP2pBindingDigest, undefined);
  const frame = await finished.session.seal(new Uint8Array(65_507));
  assert.equal(frame.byteLength, 5);
  const opened = await finished.session.open(new Uint8Array(MAX_NOISE_OUTER_FRAME_BYTES));
  assert.deepEqual(opened, Uint8Array.of(0x7b, 0x7d));
  await finished.session.close();
  assert.equal(PRIMARY_TRANSPORT_PROFILE.maxNoiseOuterFrameBytes, MAX_NOISE_OUTER_FRAME_BYTES);
});

test("Rust P2P responder fails closed when the sidecar returns an invalid handshake hash", async () => {
  const value = binding();
  const delegate = stubDelegate(value.p2pBindingDigest);
  delegate.requestForHandle = async (_handleId, payload) => {
    if (payload.op === "finish") return { handshakeHash: "00" };
    return {};
  };
  const engine = createRustP2pNoiseResponderEngine(delegate);
  const handshake = await engine.startResponder({
    binding: value,
    gatewayX25519PrivateKey: Uint8Array.from(Buffer.alloc(32, 0x01)),
  });
  await assert.rejects(
    handshake.finish(Uint8Array.from(Buffer.alloc(32, 0x02))),
    /gateway_p2p_noise_response_invalid/u,
  );
});

test("Rust P2P responder rejects malformed binding input before starting the sidecar", async () => {
  const engine = createRustP2pNoiseResponderEngine(new RustNoiseResponderEngine());
  await assert.rejects(
    engine.startResponder({
      binding: binding({ p2pBindingDigest: "not-a-digest" }),
      gatewayX25519PrivateKey: Uint8Array.from(Buffer.alloc(32, 0x01)),
    }),
    /gateway_p2p_noise_binding_invalid/u,
  );
});

test(
  "host V2/V3 sidecar probe validates the #519 P2P binding contract",
  { skip: SIDECAR_PATH === null, timeout: 10_000 },
  async () => {
    const probed = await probeMobileNoiseBinary(SIDECAR_PATH!, {
      requireP2pBinding: true,
    });
    assert.equal(probed.p2pBinding, true);
  },
);

test(
  "host V2/V3 Rust Noise sidecar completes the P2P IK domain handshake and encrypted records",
  { skip: SIDECAR_PATH === null, timeout: 20_000 },
  async () => {
    const sidecarPath = SIDECAR_PATH!;
    const value = binding();
    const responderDelegate = new RustNoiseResponderEngine({
      executablePath: sidecarPath,
    });
    const responder = createRustP2pNoiseResponderEngine(
      responderDelegate,
    );
    const responderHandshake = await responder.startResponder({
      binding: value,
      gatewayX25519PrivateKey: hex(RFC7748_GATEWAY_PRIVATE),
    });
    const initiator = new RawNoiseSidecar(sidecarPath);
    try {
      const started = await initiator.request({
        op: "beginInitiator",
        mobilePrivateKey: RFC7748_MOBILE_PRIVATE,
        gatewayPublicKey: RFC7748_GATEWAY_PUBLIC,
        binding: serializeGatewayP2pNoiseBinding(value),
      });
      const initiatorHandle = requireString(started, "handleId");
      const first = await initiator.request({
        op: "writeHandshake",
        handleId: initiatorHandle,
      });
      const firstPayload = await responderHandshake.readInitiatorMessage(
        hex(requireString(first, "frame")),
      );
      assert.equal(firstPayload.byteLength, 0);
      const second = await responderHandshake.createResponderMessage();
      const secondResult = await initiator.request({
        op: "readHandshake",
        handleId: initiatorHandle,
        frame: toHex(second),
      });
      assert.equal(requireString(secondResult, "payload"), "");
      const initiatorFinished = await initiator.request({
        op: "finishInitiator",
        handleId: initiatorHandle,
      });
      const responderFinished = await responderHandshake.finish(
        hex(RFC7748_MOBILE_PUBLIC),
      );
      assert.equal(
        requireString(initiatorFinished, "handshakeHash"),
        toHex(responderFinished.handshakeHash),
      );
      assert.equal(responderFinished.p2pBindingDigest, value.p2pBindingDigest);

      const responderFrame = await responderFinished.session.seal(
        Uint8Array.of(1, 2, 3),
      );
      const initiatorOpened = await initiator.request({
        op: "open",
        handleId: initiatorHandle,
        frame: toHex(responderFrame),
      });
      assert.deepEqual(hex(requireString(initiatorOpened, "payload")), Uint8Array.of(1, 2, 3));

      const initiatorSealed = await initiator.request({
        op: "seal",
        handleId: initiatorHandle,
        payload: "0405",
      });
      const responderOpened = await responderFinished.session.open(
        hex(requireString(initiatorSealed, "frame")),
      );
      assert.deepEqual(responderOpened, Uint8Array.of(4, 5));
      await responderFinished.session.close();
    } finally {
      await initiator.close();
      await responderDelegate.close();
    }
  },
);

class RawNoiseSidecar {
  readonly #process: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<
    number,
    {
      readonly resolve: (result: Record<string, unknown>) => void;
      readonly reject: (error: Error) => void;
    }
  >();
  #nextId = 0;
  #buffer = "";

  constructor(executablePath: string) {
    this.#process = spawn(executablePath, [], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.#process.stdout.setEncoding("utf8");
    this.#process.stdout.on("data", (chunk: string) => this.#consume(chunk));
    this.#process.stderr.resume();
    this.#process.on("exit", () => this.#rejectAll());
  }

  request(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#process.stdin.write(`${JSON.stringify({ ...payload, id })}\n`, (error) => {
        if (!error) return;
        const pending = this.#pending.get(id);
        this.#pending.delete(id);
        pending?.reject(error);
      });
    });
  }

  async close(): Promise<void> {
    this.#rejectAll();
    this.#process.stdin.end();
    this.#process.stdout.destroy();
    this.#process.stderr.destroy();
    if (this.#process.exitCode !== null || this.#process.killed) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1_000);
      timer.unref?.();
      this.#process.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      this.#process.kill();
    });
  }

  #consume(chunk: string): void {
    this.#buffer += chunk;
    let newline = this.#buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.#buffer.slice(0, newline).trim();
      this.#buffer = this.#buffer.slice(newline + 1);
      if (line) this.#consumeLine(line);
      newline = this.#buffer.indexOf("\n");
    }
  }

  #consumeLine(line: string): void {
    const response = JSON.parse(line) as {
      readonly id: number;
      readonly ok: boolean;
      readonly result?: Record<string, unknown>;
      readonly error?: string;
    };
    const pending = this.#pending.get(response.id);
    if (!pending) return;
    this.#pending.delete(response.id);
    if (response.ok && response.result) pending.resolve(response.result);
    else pending.reject(new Error(response.error ?? "noise_sidecar_failed"));
  }

  #rejectAll(): void {
    for (const pending of this.#pending.values()) {
      pending.reject(new Error("noise_sidecar_exited"));
    }
    this.#pending.clear();
  }
}

function requireString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string") throw new Error(`missing ${key}`);
  return value;
}

function hex(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value, "hex"));
}

function toHex(value: Uint8Array): string {
  return Buffer.from(value).toString("hex");
}
