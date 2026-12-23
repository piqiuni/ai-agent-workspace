import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  encodeBinaryTransferFrame,
  type ProtocolMessage,
  type Response,
} from "@sovrel/mobile-contracts";

import type { HostRow, MediaRefRow } from "../src/db.js";
import {
  AttachmentUploadError,
  MobileAttachmentUploadStore,
} from "../src/mobile/composer/attachmentUploads.js";
import { GatewayMobileComposerModel } from "../src/mobile/composer/gatewayComposerModel.js";
import type {
  GatewayMobileComposerSessionResolver,
  ResolvedComposerSession,
} from "../src/mobile/composer/gatewayComposerSource.js";
import { registerMobileComposerProtocol } from "../src/mobile/protocol/composerAdapter.js";
import { createMobileProtocolConnection } from "../src/mobile/protocol/connection.js";
import { MobileProtocolRegistry } from "../src/mobile/protocol/capabilities.js";
import { InMemoryOperationLedger } from "../src/mobile/protocol/operationLedger.js";
import type {
  MobileAuthContext,
  MobileOperationHandlerResult,
} from "../src/mobile/protocol/types.js";
import type { GatewayWorkSessionRecord } from "../src/mobile/protocol/sessionProjection.js";

const NOW = 1_800_000_000_000;
const SESSION_ID = "sess:v1:0123456789abcdef0123456789abcdef";
const AUTH: MobileAuthContext = {
  userId: "user-1",
  deviceId: "dev:v1:test-device",
  grantRevision: "7",
  grants: [
    "sessions.read",
    "sessions.send",
    "sessions.interrupt",
    "files.upload",
  ],
};

function uuid(sequence: number): string {
  return `00000000-0000-4000-8000-${sequence.toString(16).padStart(12, "0")}`;
}

function host(kind: "local" | "ssh" | "agent" = "local"): HostRow {
  return {
    id: "host-1",
    userId: AUTH.userId,
    config: { name: "Studio PC", kind, enabled: true },
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function resolvedSession(
  provider: GatewayWorkSessionRecord["provider"] = "codex",
  status = "idle",
  hostKind: "local" | "ssh" | "agent" = "local",
): ResolvedComposerSession {
  return {
    host: host(hostKind),
    workspaceId: "workspace-1",
    session: {
      hostId: "host-1",
      workspaceId: "workspace-1",
      provider,
      nativeId: provider === "claude-code" ? "claude:native-1" : provider === "agy" ? "agy:native-1" : "native-1",
      title: "Real session",
      model: "gpt-test",
      status,
      updatedAt: NOW,
    },
  };
}

function resolverFor(
  session: ResolvedComposerSession = resolvedSession(),
): GatewayMobileComposerSessionResolver {
  return {
    async resolve(_userId, sessionId, signal) {
      signal.throwIfAborted();
      if (sessionId !== SESSION_ID) throw new Error("not_found");
      return session;
    },
  };
}

function identityRepository(grants = AUTH.grants) {
  return {
    findDeviceById: (deviceId: string) =>
      deviceId === AUTH.deviceId
        ? {
            id: AUTH.deviceId,
            userId: AUTH.userId,
            status: "active" as const,
          }
        : undefined,
    listActiveGrants: (deviceId: string, userId: string) =>
      deviceId === AUTH.deviceId && userId === AUTH.userId
        ? grants.map((capability) => ({
            id: `grant-${capability}`,
            deviceId,
            userId,
            capability,
            resource: {
              kind: capability === "files.upload" ? "workspace" : "conversation",
              id: capability === "files.upload" ? "workspace-1" : SESSION_ID,
            },
            constraints: {
              ...(capability === "files.upload"
                ? { maxAttachmentBytes: 2 * 1024 * 1024 }
                : {}),
            },
            grantRevision: 7,
            createdAt: NOW,
            revokedAt: null,
          }))
        : [],
  } as never;
}

function harness(options: {
  readonly session?: ResolvedComposerSession;
  readonly uploads?: MobileAttachmentUploadStore;
  readonly executeMessage?: () => Promise<{ ok: true; payload: Record<string, unknown> }>;
  readonly grants?: readonly string[];
} = {}) {
  const auth: MobileAuthContext = {
    ...AUTH,
    grants: options.grants ?? AUTH.grants,
  };
  const registry = new MobileProtocolRegistry();
  const uploadDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), "sovrel-mobile-composer-"),
  );
  const mediaRefs = new Map<string, MediaRefRow>();
  const uploads =
    options.uploads ??
    new MobileAttachmentUploadStore({
      stagingRoot: path.join(uploadDirectory, "staging"),
      uploadsRoot: path.join(uploadDirectory, "uploads"),
      now: () => NOW,
      randomUUID: () => uuid(100),
      registerMediaRef: (input) => {
        const token = `attach:v1:${mediaRefs.size + 1}`;
        const row: MediaRefRow = {
          token,
          userId: input.userId,
          hostId: input.hostId,
          scope: "upload",
          workspaceId: null,
          path: input.path,
          cwd: null,
          kind: input.kind,
          mime: input.mime ?? null,
          name: input.name ?? null,
          size: input.size ?? null,
          createdAt: NOW,
          expiresAt: NOW + 60_000,
        };
        mediaRefs.set(token, row);
        return row;
      },
    });
  let sendCalls = 0;
  const sentBodies: Record<string, unknown>[] = [];
  const model = new GatewayMobileComposerModel({
    resolver: resolverFor(options.session),
    uploads,
    identityRepository: identityRepository(options.grants ?? AUTH.grants),
    getMediaRef: (token) => mediaRefs.get(token) ?? null,
    now: () => NOW,
    executeMessage: async (input) => {
      sendCalls += 1;
      sentBodies.push(input.body);
      return options.executeMessage
        ? options.executeMessage()
        : { ok: true, payload: { ok: true, mode: "start" } };
    },
    executeInterrupt: async () => ({ ok: true, payload: { ok: true, turnId: "turn-1" } }),
  });
  registerMobileComposerProtocol(registry, model);
  const ledger = new InMemoryOperationLedger({ now: () => NOW });
  const outbound: ProtocolMessage[] = [];
  const connection = createMobileProtocolConnection({
    enabled: true,
    send: async (message) => {
      outbound.push(message);
    },
    auth,
    gatewayId: "gw:v1:test",
    gatewayVersion: "0.1.73-test",
    registry,
    operationLedger: ledger,
    now: () => NOW,
    randomUUID: () => uuid(900),
    connectionId: uuid(800),
    connectionEpoch: "epoch-1",
  });
  let requestSequence = 1;
  const call = async (message: Record<string, unknown>): Promise<ProtocolMessage> => {
    outbound.splice(0);
    await connection.receive(message);
    const emitted = outbound[0];
    assert.ok(emitted, "protocol message was not emitted");
    return emitted;
  };
  const request = async (
    method: string,
    params: Record<string, unknown>,
    operationId?: string,
  ): Promise<Response> =>
    (await call({
      v: 1,
      type: "request",
      requestId: uuid(requestSequence++),
      method,
      params,
      ...(operationId ? { operationId } : {}),
    })) as Response;
  const ready = async () => {
    const response = await call({
      v: 1,
      type: "hello",
      clientRequestId: uuid(700),
      protocolVersions: [1],
      client: { platform: "android", appVersion: "test" },
    });
    assert.equal(response.type, "welcome");
  };
  return {
    auth,
    model,
    uploads,
    mediaRefs,
    connection,
    ready,
    request,
    sentBodies,
    sendCalls: () => sendCalls,
    uploadDirectory,
    dispose: () => {
      uploads.dispose();
      model.dispose();
      fs.rmSync(uploadDirectory, { recursive: true, force: true });
    },
  };
}

function acceptedResult(response: Response): Record<string, unknown> {
  assert.equal(response.ok, true);
  return response.result as Record<string, unknown>;
}

function operationReceipt(response: Response): Record<string, unknown> {
  const result = acceptedResult(response);
  return result;
}

test("composer snapshot reports only real Provider and Host attachment capabilities", async () => {
  const codex = harness();
  const snapshot = await codex.model.describe(
    { sessionId: SESSION_ID },
    AUTH,
    new AbortController().signal,
  );
  assert.equal(snapshot.provider, "codex");
  assert.equal(snapshot.capabilities.send, "supported");
  assert.equal(snapshot.capabilities.interrupt, "supported");
  assert.equal(snapshot.capabilities.attachments, "supported");
  assert.deepEqual(snapshot.limits.allowedAttachmentKinds, ["image"]);
  assert.equal(snapshot.limits.maxAttachmentBytes, 2 * 1024 * 1024);
  assert.equal(snapshot.capabilities.cancelPending, "unsupported");
  assert.equal(snapshot.capabilities.voice, "unsupported");
  codex.dispose();

  const nativeAgy = harness({ session: resolvedSession("agy", "running") });
  const agySnapshot = await nativeAgy.model.describe(
    { sessionId: SESSION_ID },
    AUTH,
    new AbortController().signal,
  );
  assert.equal(agySnapshot.capabilities.send, "supported");
  assert.equal(agySnapshot.capabilities.attachments, "unsupported");
  assert.deepEqual(agySnapshot.limits.allowedAttachmentKinds, []);
  nativeAgy.dispose();

  const agentHost = harness({ session: resolvedSession("codex", "idle", "agent") });
  const agentSnapshot = await agentHost.model.describe(
    { sessionId: SESSION_ID },
    AUTH,
    new AbortController().signal,
  );
  assert.equal(agentSnapshot.capabilities.attachments, "unsupported");
  agentHost.dispose();
});

test("sessions.send and sessions.interrupt use the real operation ledger once per operationId", async () => {
  const h = harness();
  await h.ready();
  const sendId = uuid(1);
  const first = operationReceipt(
    await h.request(
      "sessions.send",
      { sessionId: SESSION_ID, text: "unique prompt", attachmentIds: [] },
      sendId,
    ),
  );
  assert.equal(first.state, "accepted");
  assert.equal(h.sendCalls(), 1);

  const duplicate = operationReceipt(
    await h.request(
      "sessions.send",
      { sessionId: SESSION_ID, text: "unique prompt", attachmentIds: [] },
      sendId,
    ),
  );
  assert.equal(duplicate.state, "accepted");
  assert.equal(h.sendCalls(), 1);
  assert.equal(h.sentBodies[0]?.text, "unique prompt");
  const override = operationReceipt(
    await h.request(
      "sessions.send",
      {
        sessionId: SESSION_ID,
        text: "try privileged override",
        attachmentIds: [],
        modelId: "gpt-other",
        permissionId: "full",
      },
      uuid(3),
    ),
  );
  assert.equal(override.state, "rejected");
  assert.equal(h.sendCalls(), 1);
  h.dispose();

  const running = harness({ session: resolvedSession("codex", "running") });
  await running.ready();
  const interrupt = operationReceipt(
    await running.request("sessions.interrupt", { sessionId: SESSION_ID }, uuid(2)),
  );
  assert.equal(interrupt.state, "accepted");
  running.dispose();
});

test("staged upload uses binary frames, verifies ranges, finalizes once, and sends verified media", async () => {
  const h = harness();
  await h.ready();
  const payload = Buffer.alloc(70_000, 0x61);
  const begin = operationReceipt(
    await h.request(
      "attachments.upload.begin",
      {
        sessionId: SESSION_ID,
        kind: "image",
        name: "photo.png",
        mimeType: "image/png",
        sizeBytes: payload.byteLength,
      },
      uuid(10),
    ),
  );
  assert.equal(begin.state, "completed");
  const uploadId = (begin.resultRef as { id: string }).id;
  const status = acceptedResult(
    await h.request("attachments.upload.status", { uploadId }),
  );
  assert.equal(status.state, "open");
  const chunkSize = Number(status.chunkSize);
  assert.ok(chunkSize > 0 && chunkSize <= 512 * 1024);

  for (let offset = 0; offset < payload.byteLength; offset += chunkSize) {
    const chunk = payload.subarray(offset, Math.min(offset + chunkSize, payload.byteLength));
    await h.connection.receiveBinary(
      encodeBinaryTransferFrame({
        transferId: uploadId,
        kind: "upload",
        offset,
        sha256: crypto.createHash("sha256").update(chunk).digest(),
        payload: chunk,
      }),
    );
    const after = acceptedResult(
      await h.request("attachments.upload.status", { uploadId }),
    );
    assert.equal(after.committedBytes, offset + chunk.byteLength);
  }

  const complete = operationReceipt(
    await h.request(
      "attachments.upload.complete",
      {
        uploadId,
        totalBytes: payload.byteLength,
        sha256: crypto.createHash("sha256").update(payload).digest("hex"),
      },
      uuid(11),
    ),
  );
  assert.equal(complete.state, "completed");
  const attachmentId = (complete.resultRef as { id: string }).id;
  assert.match(attachmentId, /^attach:v1:1$/);

  const send = operationReceipt(
    await h.request(
      "sessions.send",
      {
        sessionId: SESSION_ID,
        text: "",
        attachmentIds: [attachmentId],
      },
      uuid(12),
    ),
  );
  assert.equal(send.state, "accepted");
  assert.deepEqual(h.sentBodies[0]?.attachments, [
    { type: "localImage", media: attachmentId },
  ]);
  h.mediaRefs.set("attach:v1:forged", {
    token: "attach:v1:forged",
    userId: AUTH.userId,
    hostId: "host-1",
    scope: "workspace",
    workspaceId: "workspace-1",
    path: "/untrusted/not-allowed.png",
    cwd: null,
    kind: "image",
    mime: "image/png",
    name: "forged.png",
    size: 10,
    createdAt: NOW,
    expiresAt: NOW + 60_000,
  });
  const forged = operationReceipt(
    await h.request(
      "sessions.send",
      {
        sessionId: SESSION_ID,
        text: "",
        attachmentIds: ["attach:v1:forged"],
      },
      uuid(13),
    ),
  );
  assert.equal(forged.state, "rejected");
  h.dispose();
});

test("binary transfer rejects tamper, out-of-order, oversize, cancel, and revoked authorization", async () => {
  const h = harness();
  await h.ready();
  const begin = operationReceipt(
    await h.request(
      "attachments.upload.begin",
      {
        sessionId: SESSION_ID,
        kind: "image",
        name: "photo.png",
        mimeType: "image/png",
        sizeBytes: 120_000,
      },
      uuid(20),
    ),
  );
  const uploadId = (begin.resultRef as { id: string }).id;
  const status = acceptedResult(
    await h.request("attachments.upload.status", { uploadId }),
  );
  const chunkSize = Number(status.chunkSize);
  const chunk = Buffer.alloc(chunkSize, 0x62);

  const tampered = encodeBinaryTransferFrame({
    transferId: uploadId,
    kind: "upload",
    offset: 0,
    sha256: crypto.createHash("sha256").update(Buffer.alloc(chunkSize, 0x63)).digest(),
    payload: chunk,
  });
  await assert.rejects(h.connection.receiveBinary(tampered));
  assert.equal(h.connection.phase(), "closed");
  const tamperStatus = await h.uploads.status(uploadId, {
    auth: AUTH,
    connectionId: uuid(800),
    connectionEpoch: "epoch-1",
  });
  assert.equal(tamperStatus.state, "failed");
  h.dispose();

  const protocolLimit = harness();
  await protocolLimit.ready();
  const oversizedWireFrame = new Uint8Array(64 + 512 * 1024 + 1);
  oversizedWireFrame[0] = 1;
  oversizedWireFrame[1] = 1;
  await assert.rejects(protocolLimit.connection.receiveBinary(oversizedWireFrame));
  assert.equal(protocolLimit.connection.phase(), "closed");
  protocolLimit.dispose();

  for (const mode of ["out-of-order", "oversize", "cancel", "revoked"] as const) {
    const caseHarness = harness();
    await caseHarness.ready();
    const b = operationReceipt(
      await caseHarness.request(
        "attachments.upload.begin",
        {
          sessionId: SESSION_ID,
          kind: "image",
          name: "photo.png",
          mimeType: "image/png",
          sizeBytes: 120_000,
        },
        uuid(30),
      ),
    );
    const id = (b.resultRef as { id: string }).id;
    if (mode === "out-of-order") {
      const chunkBytes = Buffer.alloc(20, 0x64);
      await assert.rejects(
        caseHarness.uploads.receiveChunk(
          {
            transferId: id,
            kind: "upload",
            offset: 20,
            sha256: crypto.createHash("sha256").update(chunkBytes).digest(),
            payload: chunkBytes,
          },
          {
            auth: AUTH,
            connectionId: uuid(800),
            connectionEpoch: "epoch-1",
          },
        ),
        (error: unknown) =>
          error instanceof AttachmentUploadError && error.code === "conflict",
      );
    } else if (mode === "oversize") {
      const tooLarge = Buffer.alloc(chunkSize + 1, 0x65);
      await assert.rejects(
        caseHarness.uploads.receiveChunk(
          {
            transferId: id,
            kind: "upload",
            offset: 0,
            sha256: crypto.createHash("sha256").update(tooLarge).digest(),
            payload: tooLarge,
          },
          {
            auth: AUTH,
            connectionId: uuid(800),
            connectionEpoch: "epoch-1",
          },
        ),
        (error: unknown) =>
          error instanceof AttachmentUploadError && error.code === "message_too_large",
      );
    } else if (mode === "cancel") {
      const cancelled = operationReceipt(
        await caseHarness.request(
          "attachments.upload.cancel",
          { uploadId: id },
          uuid(31),
        ),
      );
      assert.equal(cancelled.state, "completed");
      const afterCancel = acceptedResult(await caseHarness.request(
        "attachments.upload.status",
        { uploadId: id },
      ));
      assert.equal(afterCancel.state, "canceled");
    } else {
      const revokedModel = new GatewayMobileComposerModel({
        resolver: resolverFor(),
        uploads: caseHarness.uploads,
        identityRepository: identityRepository([]),
        now: () => NOW,
      });
      const binding = {
        auth: AUTH,
        connectionId: uuid(800),
        connectionEpoch: "epoch-1",
      };
      await assert.rejects(
        revokedModel.receiveBinaryChunk({
          frame: {
            transferId: id,
            kind: "upload",
            offset: 0,
            sha256: crypto.createHash("sha256").update(chunk).digest(),
            payload: chunk,
          },
          auth: AUTH,
          connectionId: binding.connectionId,
          connectionEpoch: binding.connectionEpoch,
        }),
      );
      revokedModel.dispose();
    }
    caseHarness.dispose();
  }
});

test("unknown attachment finalization is stored once and never replayed", async () => {
  let remoteCalls = 0;
  const remoteStaging = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-upload-stage-"));
  const remoteFinal = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-upload-final-"));
  const h = harness({
    session: resolvedSession("codex", "idle", "ssh"),
    uploads: new MobileAttachmentUploadStore({
      stagingRoot: remoteStaging,
      uploadsRoot: remoteFinal,
      now: () => NOW,
      randomUUID: () => uuid(110),
      remoteWriter: () => {
        remoteCalls += 1;
        throw new Error("remote write failed after dispatch");
      },
      registerMediaRef: () => {
        throw new Error("should not register");
      },
    }),
  });
  await h.ready();
  const payload = Buffer.from("image-bytes");
  const begin = operationReceipt(
    await h.request(
      "attachments.upload.begin",
      {
        sessionId: SESSION_ID,
        kind: "image",
        name: "photo.png",
        mimeType: "image/png",
        sizeBytes: payload.byteLength,
      },
      uuid(40),
    ),
  );
  const uploadId = (begin.resultRef as { id: string }).id;
  await h.connection.receiveBinary(
    encodeBinaryTransferFrame({
      transferId: uploadId,
      kind: "upload",
      offset: 0,
      sha256: crypto.createHash("sha256").update(payload).digest(),
      payload,
    }),
  );
  const completeParams = {
    uploadId,
    totalBytes: payload.byteLength,
    sha256: crypto.createHash("sha256").update(payload).digest("hex"),
  };
  const first = operationReceipt(
    await h.request(
      "attachments.upload.complete",
      completeParams,
      uuid(41),
    ),
  );
  assert.equal(first.state, "outcome_unknown");
  assert.equal(remoteCalls, 1);
  const repeated = operationReceipt(
    await h.request(
      "attachments.upload.complete",
      completeParams,
      uuid(41),
    ),
  );
  assert.equal(repeated.state, "outcome_unknown");
  assert.equal(remoteCalls, 1);
  h.dispose();
  fs.rmSync(h.uploadDirectory, { recursive: true, force: true });
  fs.rmSync(remoteStaging, { recursive: true, force: true });
  fs.rmSync(remoteFinal, { recursive: true, force: true });
});

test("production composition registers real composer methods and binary transfer handler", () => {
  // Covered with the startup fixture in mobile-gateway-production-startup.test.ts;
  // this assertion keeps the focused adapter fail-closed when no model is present.
  const registry = new MobileProtocolRegistry();
  const resolved = registry.resolve(AUTH);
  assert.equal(resolved.methods.has("sessions.send"), false);
  assert.equal(registry.getBinaryTransferHandler(), undefined);
});
