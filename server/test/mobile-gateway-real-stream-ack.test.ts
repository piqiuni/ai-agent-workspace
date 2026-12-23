import assert from "node:assert/strict";
import test from "node:test";
import type { ProtocolMessage } from "@sovrel/mobile-contracts";

import { createRealSessionGatewayClient } from "../../mobile/src/features/session/realGatewayClient.js";
import { SessionController } from "../../mobile/src/features/session/sessionController.js";
import { createRealWorkGatewayClient } from "../../mobile/src/features/work/realGatewayClient.js";
import { WorkController } from "../../mobile/src/features/work/workController.js";
import { createMobileProtocolClientFactory } from "../../mobile/src/transport/mobileProtocolClient.js";
import {
  openGatewaySourceStream,
  type ActiveGatewayStreamInvalidation,
} from "../../mobile/src/features/connect/gatewayStreamBoundary.js";
import { MobileProtocolRegistry } from "../src/mobile/protocol/capabilities.js";
import { createMobileProtocolConnection } from "../src/mobile/protocol/connection.js";
import { LocalGatewaySessionFixture } from "../src/mobile/protocol/fixtures/localGatewaySessionSource.js";
import { GatewayMobileSessionReadModel } from "../src/mobile/protocol/gatewaySessionReadModel.js";
import { InMemoryOperationLedger } from "../src/mobile/protocol/operationLedger.js";
import {
  registerMobileSessionReadModel,
  type MobileSessionReadModel,
} from "../src/mobile/protocol/sessionAdapter.js";
import {
  gatewaySessionId,
} from "../src/mobile/protocol/sessionProjection.js";
import type { MobileAuthContext } from "../src/mobile/protocol/types.js";
import type { TranscriptTurn } from "../src/sessions/types.js";

const NOW = 1_800_000_000_000;
const AUTH: MobileAuthContext = {
  userId: "user-real-stream-test",
  deviceId: "dev:v1:44444444-4444-4444-8444-444444444444",
  grantRevision: "1",
  grants: ["sessions.read", "transcripts.read"],
};
const IDENTITY = {
  mode: "real" as const,
  gatewayId: "gw:v1:real-stream-test",
  connectionEpoch: "connection-epoch-1",
  capabilityDigest: "a".repeat(64),
};

function encodeFrame(message: unknown): Uint8Array {
  const payload = new TextEncoder().encode(JSON.stringify(message));
  const output = new Uint8Array(payload.byteLength + 4);
  output[0] = (payload.byteLength >>> 24) & 0xff;
  output[1] = (payload.byteLength >>> 16) & 0xff;
  output[2] = (payload.byteLength >>> 8) & 0xff;
  output[3] = payload.byteLength & 0xff;
  output.set(payload, 4);
  return output;
}

function decodeFrame(payload: Uint8Array): Record<string, unknown> {
  const length =
    payload[0]! * 0x1000000 +
    ((payload[1]! << 16) >>> 0) +
    (payload[2]! << 8) +
    payload[3]!;
  return JSON.parse(
    new TextDecoder().decode(payload.slice(4, 4 + length)),
  ) as Record<string, unknown>;
}

function textTurn(index: number, text: string): TranscriptTurn {
  return {
    id: `turn-${index}`,
    status: "completed",
    startedAt: NOW - (20 - index) * 1_000,
    completedAt: NOW - (20 - index) * 1_000 + 500,
    durationMs: 500,
    items: [{
      id: `item-${index}`,
      type: index % 2 === 0 ? "userMessage" : "agentMessage",
      text,
      media: [],
      raw: null,
    }],
    error: null,
  };
}

async function waitFor(
  predicate: () => boolean,
  message: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(message);
}

async function realProtocolHarness(model: MobileSessionReadModel) {
  const registry = new MobileProtocolRegistry();
  registerMobileSessionReadModel(registry, model);
  const clientSent: Array<Record<string, unknown>> = [];
  const serverSent: ProtocolMessage[] = [];
  const frameListeners = new Set<(frame: Uint8Array) => void>();
  const closeListeners = new Set<(event: { readonly code: string }) => void>();
  let serverConnection!: ReturnType<typeof createMobileProtocolConnection>;
  let uuid = 0;
  const nextUuid = (): string => {
    uuid += 1;
    return `00000000-0000-4000-8000-${uuid.toString(16).padStart(12, "0")}`;
  };
  const transport = {
    async send(payload: Uint8Array): Promise<void> {
      const message = decodeFrame(payload);
      clientSent.push(message);
      await serverConnection.receive(message);
    },
    onFrame(listener: (frame: Uint8Array) => void): () => void {
      frameListeners.add(listener);
      return () => frameListeners.delete(listener);
    },
    onClose(listener: (event: { readonly code: string }) => void): () => void {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    async close(): Promise<void> {
      for (const listener of closeListeners) listener({ code: "closed" });
    },
  };
  serverConnection = createMobileProtocolConnection({
    enabled: true,
    send: (message: ProtocolMessage) => {
      serverSent.push(message);
      const frame = encodeFrame(message);
      queueMicrotask(() => {
        for (const listener of frameListeners) listener(frame);
      });
    },
    auth: AUTH,
    gatewayVersion: "0.1.73-test",
    registry,
    operationLedger: new InMemoryOperationLedger({ now: () => NOW }),
    now: () => NOW,
    randomUUID: nextUuid,
  });
  const client = createMobileProtocolClientFactory().create({
    gatewayId: IDENTITY.gatewayId,
    deviceId: AUTH.deviceId,
    transport,
    approvedGrants: AUTH.grants,
    platform: "android",
    appVersion: "0.1.73-test",
  });
  await client.handshake();
  return {
    client,
    clientSent,
    serverSent,
    transport,
    close: async () => {
      await client.close("test_complete");
      await serverConnection.close("test_complete");
    },
  };
}

function providerSource(harness: Awaited<ReturnType<typeof realProtocolHarness>>) {
  const invalidations = new Set<ActiveGatewayStreamInvalidation>();
  const connection = {
    state: { connectionId: "connection-provider-test" },
    openGatewayStream: (input: Parameters<typeof openGatewaySourceStream>[2]) =>
      harness.client.openStream({
        method: input.method,
        params: input.params,
        onEvent: input.onEvent,
        onInvalidated: input.onInvalidated as never,
      }),
  };
  return {
    mode: "real-ready",
    request: (method: string, params: Record<string, unknown>) =>
      harness.client.request(method, params),
    openStream: (input: Parameters<typeof openGatewaySourceStream>[2]) =>
      openGatewaySourceStream(connection, invalidations, input),
  };
}

test("real SessionController ACKs live deltas through ProtocolStreamRegistry after callback acceptance", async () => {
  const sessionId = gatewaySessionId("host-real", "codex", "native-real-1");
  const source = new LocalGatewaySessionFixture({
    work: {
      hosts: [{ id: "host-real", name: "Real Host", status: "online" }],
      workspaces: [{
        id: "workspace-real",
        hostId: "host-real",
        name: "real",
        kind: "checkout",
      }],
      sessions: [{
        hostId: "host-real",
        workspaceId: "workspace-real",
        provider: "codex",
        nativeId: "native-real-1",
        title: "Real session",
        model: "gpt-test",
        status: "running",
        updatedAt: NOW,
      }],
    },
    transcripts: { [sessionId]: [textTurn(1, "Initial")] },
  });
  const model = new GatewayMobileSessionReadModel({
    source,
    now: () => NOW,
    transcriptRefreshMs: 0,
  });
  const harness = await realProtocolHarness(model);
  try {
    const sessionClient = createRealSessionGatewayClient(providerSource(harness));
    const controller = new SessionController(sessionClient, sessionId, IDENTITY);
    await controller.start();
    await waitFor(
      () => controller.getState().phase === "ready",
      "SessionController did not become ready",
    );

    source.replaceTranscript(sessionId, [
      textTurn(1, "Initial"),
      textTurn(2, "Live delta"),
    ]);
    await model.readTranscriptSnapshot(
      { sessionId },
      AUTH,
      new AbortController().signal,
    );
    // The real client releases events queued before subscription handoff on a
    // timer task; wait for the observed state instead of counting loop turns.
    await waitFor(
      () =>
        controller.getState().items.some(
          (item) =>
            item.kind === "message" &&
            item.blocks[0]?.kind === "text" &&
            item.blocks[0].text === "Live delta",
        ),
      "SessionController did not receive the live delta",
    );
    await waitFor(
      () =>
        harness.clientSent.some(
          (message) =>
            message.type === "stream.ack" &&
            (message.cursor as { seq?: number } | undefined)?.seq === 2,
        ),
      "SessionController ACK did not reach the Gateway",
    );
    assert.equal(
      controller.getState().items.map((item) =>
        item.kind === "message" && item.blocks[0]?.kind === "text"
          ? item.blocks[0].text
          : "",
      ).includes("Live delta"),
      true,
    );
    const ack = harness.clientSent.find(
      (message) =>
        message.type === "stream.ack" &&
        (message.cursor as { seq?: number } | undefined)?.seq === 2,
    );
    assert.ok(ack, "real SessionController ACK must reach the Gateway");
    assert.equal(controller.getState().phase, "ready");
    await controller.dispose();
  } finally {
    await harness.close();
  }
});

test("real WorkController ACKs live deltas through ProtocolStreamRegistry after callback acceptance", async () => {
  const sessionId = gatewaySessionId("host-real", "codex", "native-real-1");
  const data = {
    hosts: [{ id: "host-real", name: "Real Host", status: "online" as const }],
    workspaces: [{
      id: "workspace-real",
      hostId: "host-real",
      name: "real",
      kind: "checkout" as const,
    }],
    sessions: [{
      hostId: "host-real",
      workspaceId: "workspace-real",
      provider: "codex" as const,
      nativeId: "native-real-1",
      title: "Real session",
      model: "gpt-test",
      status: "running",
      updatedAt: NOW,
    }],
  };
  const source = new LocalGatewaySessionFixture({ work: data });
  const model = new GatewayMobileSessionReadModel({
    source,
    now: () => NOW,
    workRefreshMs: 0,
  });
  const harness = await realProtocolHarness(model);
  try {
    const workClient = createRealWorkGatewayClient(providerSource(harness));
    const controller = new WorkController(workClient, IDENTITY);
    await controller.start();
    await waitFor(
      () => controller.getState().phase === "ready",
      "WorkController did not become ready",
    );

    source.replaceWork({
      ...data,
      sessions: [{ ...data.sessions[0]!, title: "Updated live" }],
    });
    await model.readWorkSnapshot(AUTH, new AbortController().signal);
    await waitFor(
      () =>
        controller.getState().hosts[0]?.workspaces[0]?.sessions[0]?.title ===
        "Updated live",
      "WorkController did not receive the live delta",
    );
    await waitFor(
      () =>
        harness.clientSent.some(
          (message) =>
            message.type === "stream.ack" &&
            (message.cursor as { seq?: number } | undefined)?.seq === 2,
        ),
      "WorkController ACK did not reach the Gateway",
    );
    assert.equal(
      controller.getState().hosts[0]?.workspaces[0]?.sessions[0]?.title,
      "Updated live",
    );
    const ack = harness.clientSent.find(
      (message) =>
        message.type === "stream.ack" &&
        (message.cursor as { seq?: number } | undefined)?.seq === 2,
    );
    assert.ok(ack, "real WorkController ACK must reach the Gateway");
    assert.equal(controller.getState().phase, "ready");
    await controller.dispose();
  } finally {
    await harness.close();
  }
});
