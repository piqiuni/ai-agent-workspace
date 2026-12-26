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
import type {
  SessionInterruptInput,
  SessionMessageInput,
} from "../src/mobile/composer/sessionInputTypes.js";
import type { GatewayWorkSessionRecord } from "../src/mobile/protocol/sessionProjection.js";

const NOW = 1_800_000_000_000;
const SESSION_ID = "sess:v1:0123456789abcdef0123456789abcdef";
const AUTH_GRANTS = [
  "sessions.read",
  "sessions.send",
  "sessions.interrupt",
  "files.upload",
] as const;

function resourceFor(capability: string) {
  return {
    kind: capability === "files.upload" ? ("workspace" as const) : ("conversation" as const),
    id: capability === "files.upload" ? "workspace-1" : SESSION_ID,
  };
}

function constraintsFor(capability: string) {
  return capability === "files.upload"
    ? { maxAttachmentBytes: 2 * 1024 * 1024 }
    : {};
}

function grantScopesFor(
  grants: readonly string[],
): NonNullable<MobileAuthContext["grantScopes"]> {
  return grants.map((capability) => ({
    capability,
    resource: resourceFor(capability),
    constraints: constraintsFor(capability),
  })) as unknown as NonNullable<MobileAuthContext["grantScopes"]>;
}

const AUTH: MobileAuthContext = {
  userId: "user-1",
  deviceId: "dev:v1:test-device",
  grantRevision: "7",
  grants: AUTH_GRANTS,
  grantScopes: grantScopesFor(AUTH_GRANTS),
};

function uuid(sequence: number): string {
  return `00000000-0000-4000-8000-${sequence.toString(16).padStart(12, "0")}`;
}

function mediaToken(sequence: number): string {
  return `${sequence % 2 === 1 ? "_-" : "--"}${sequence
    .toString()
    .padStart(30, "0")}`;
}

function pngPayload(size: number, fill = 0x61): Buffer {
  const payload = Buffer.alloc(size, fill);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(payload);
  return payload;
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
      nativeId: "native-1",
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
            resource: resourceFor(capability),
            constraints: constraintsFor(capability),
            grantRevision: 7,
            createdAt: NOW,
            revokedAt: null,
          }))
        : [],
  } as never;
}

function harness(options: {
  readonly session?: ResolvedComposerSession;
  readonly resolver?: GatewayMobileComposerSessionResolver;
  readonly uploads?: MobileAttachmentUploadStore;
  readonly executeMessage?: () => Promise<{ ok: true; payload: Record<string, unknown> }>;
  readonly grants?: readonly string[];
} = {}) {
  const auth: MobileAuthContext = {
    ...AUTH,
    grants: options.grants ?? AUTH.grants,
    grantScopes: grantScopesFor(options.grants ?? AUTH.grants),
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
        const token = mediaToken(mediaRefs.size + 1);
        const row: MediaRefRow = {
          token,
          userId: input.userId,
          hostId: input.hostId,
          scope: "upload",
          workspaceId: input.workspaceId ?? null,
          sessionId: input.sessionId ?? null,
          deviceId: input.deviceId ?? null,
          connectionId: input.connectionId ?? null,
          connectionEpoch: input.connectionEpoch ?? null,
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
  const sentTargets: SessionMessageInput["target"][] = [];
  const interruptTargets: SessionInterruptInput["target"][] = [];
  const model = new GatewayMobileComposerModel({
    resolver: options.resolver ?? resolverFor(options.session),
    uploads,
    identityRepository: identityRepository(options.grants ?? AUTH.grants),
    getMediaRef: (token) => mediaRefs.get(token) ?? null,
    now: () => NOW,
    executeMessage: async (input) => {
      sendCalls += 1;
      sentBodies.push(input.body);
      sentTargets.push(input.target);
      return options.executeMessage
        ? options.executeMessage()
        : { ok: true, payload: { ok: true, mode: "start" } };
    },
    executeInterrupt: async (input) => {
      interruptTargets.push(input.target);
      return { ok: true, payload: { ok: true, turnId: "turn-1" } };
    },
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
    sentTargets,
    interruptTargets,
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
  assert.equal(agySnapshot.capabilities.attachments, "supported");
  assert.deepEqual(agySnapshot.limits.allowedAttachmentKinds, ["image"]);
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
  const payload = pngPayload(70_000);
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
  assert.equal(attachmentId, mediaToken(1));
  assert.deepEqual(
    {
      sessionId: h.mediaRefs.get(attachmentId)?.sessionId,
      workspaceId: h.mediaRefs.get(attachmentId)?.workspaceId,
      deviceId: h.mediaRefs.get(attachmentId)?.deviceId,
      connectionId: h.mediaRefs.get(attachmentId)?.connectionId,
      connectionEpoch: h.mediaRefs.get(attachmentId)?.connectionEpoch,
    },
    {
      sessionId: SESSION_ID,
      workspaceId: "workspace-1",
      deviceId: AUTH.deviceId,
      connectionId: uuid(800),
      connectionEpoch: "epoch-1",
    },
  );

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
  const forgedToken = mediaToken(99);
  h.mediaRefs.set(forgedToken, {
    token: forgedToken,
    userId: AUTH.userId,
    hostId: "host-1",
    scope: "workspace",
    workspaceId: "workspace-1",
    sessionId: null,
    deviceId: null,
    connectionId: null,
    connectionEpoch: null,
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
        attachmentIds: [forgedToken],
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
  await h.connection.receiveBinary(tampered);
  assert.equal(h.connection.phase(), "ready");
  const tamperStatus = await h.uploads.status(uploadId, {
    auth: AUTH,
    connectionId: uuid(800),
    connectionEpoch: "epoch-1",
  });
  assert.equal(tamperStatus.state, "failed");
  const unrelated = acceptedResult(
    await h.request("sessions.input.snapshot", { sessionId: SESSION_ID }),
  );
  assert.equal(unrelated.sessionId, SESSION_ID);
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
  const payload = pngPayload(11);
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

test("composer passes typed Provider targets for real discovery bare session ids", async () => {
  for (const [provider, prefix] of [
    ["claude-code", "claude:"],
    ["agy", "agy:"],
  ] as const) {
    const idle = harness({ session: resolvedSession(provider, "idle") });
    const context = {
      auth: idle.auth,
      requestId: uuid(700),
      method: "sessions.send",
      signal: new AbortController().signal,
      now: NOW,
      connectionId: uuid(800),
      connectionEpoch: "epoch-1",
      operationId: uuid(701),
      fingerprint: "fingerprint",
    };
    const sent = await idle.model.send(
      {
        sessionId: SESSION_ID,
        text: "typed target",
        attachmentIds: [],
        modelId: null,
        permissionId: null,
      },
      context,
    );
    assert.equal(sent.state, "accepted");
    assert.deepEqual(idle.sentTargets[0], {
      provider,
      nativeId: "native-1",
      threadId: `${prefix}native-1`,
    });
    idle.dispose();

    const running = harness({ session: resolvedSession(provider, "running") });
    const interrupted = await running.model.interrupt(
      { sessionId: SESSION_ID },
      { ...context, auth: running.auth, operationId: uuid(702) },
    );
    assert.equal(interrupted.state, "accepted");
    assert.deepEqual(running.interruptTargets[0], {
      provider,
      nativeId: "native-1",
      threadId: `${prefix}native-1`,
    });
    running.dispose();
  }
});

test("accepted send refreshes authority before an immediate interrupt", async () => {
  let status = "idle";
  const freshCalls: boolean[] = [];
  const base = resolvedSession("codex", "idle");
  const h = harness({
    resolver: {
      async resolve(_userId, _sessionId, signal, options) {
        signal.throwIfAborted();
        freshCalls.push(options?.fresh === true);
        return { ...base, session: { ...base.session, status } };
      },
    },
    executeMessage: async () => {
      status = "running";
      return { ok: true, payload: { ok: true, mode: "start" } };
    },
  });
  await h.ready();
  const sent = operationReceipt(
    await h.request(
      "sessions.send",
      { sessionId: SESSION_ID, text: "start now", attachmentIds: [] },
      uuid(1000),
    ),
  );
  assert.equal(sent.state, "accepted");
  const interrupted = operationReceipt(
    await h.request("sessions.interrupt", { sessionId: SESSION_ID }, uuid(1001)),
  );
  assert.equal(interrupted.state, "accepted");
  assert.deepEqual(freshCalls, [true, true]);
  h.dispose();
});

test("composer only advertises Provider actions backed by production handlers", async () => {
  const sshAgy = harness({
    session: resolvedSession("agy", "idle", "ssh"),
  });
  const agySnapshot = await sshAgy.model.describe(
    { sessionId: SESSION_ID },
    sshAgy.auth,
    new AbortController().signal,
  );
  assert.equal(agySnapshot.capabilities.send, "supported");
  assert.equal(agySnapshot.capabilities.interrupt, "unsupported");
  assert.equal(agySnapshot.capabilities.attachments, "supported");
  const rejectedAgyInterrupt = await sshAgy.model.interrupt(
    { sessionId: SESSION_ID },
    {
      auth: sshAgy.auth,
      requestId: uuid(710),
      method: "sessions.interrupt",
      signal: new AbortController().signal,
      now: NOW,
      connectionId: uuid(800),
      connectionEpoch: "epoch-1",
      operationId: uuid(711),
      fingerprint: "fingerprint",
    },
  );
  assert.equal(rejectedAgyInterrupt.state, "rejected");
  assert.equal(sshAgy.sendCalls(), 0);
  sshAgy.dispose();

  const sshClaude = harness({
    session: resolvedSession("claude-code", "idle", "ssh"),
  });
  const claudeSnapshot = await sshClaude.model.describe(
    { sessionId: SESSION_ID },
    sshClaude.auth,
    new AbortController().signal,
  );
  assert.equal(claudeSnapshot.capabilities.send, "unsupported");
  assert.equal(claudeSnapshot.capabilities.interrupt, "unsupported");
  assert.equal(claudeSnapshot.capabilities.attachments, "unsupported");
  const rejectedClaude = await sshClaude.model.send(
    {
      sessionId: SESSION_ID,
      text: "must not reach provider",
      attachmentIds: [],
      modelId: null,
      permissionId: null,
    },
    {
      auth: sshClaude.auth,
      requestId: uuid(712),
      method: "sessions.send",
      signal: new AbortController().signal,
      now: NOW,
      connectionId: uuid(801),
      connectionEpoch: "epoch-1",
      operationId: uuid(713),
      fingerprint: "fingerprint",
    },
  );
  assert.equal(rejectedClaude.state, "rejected");
  assert.equal(sshClaude.sendCalls(), 0);
  sshClaude.dispose();

  const agentSession = resolvedSession("agy", "idle", "agent");
  agentSession.host.config.providers = ["agy"];
  const agent = harness({ session: agentSession });
  const agentSnapshot = await agent.model.describe(
    { sessionId: SESSION_ID },
    agent.auth,
    new AbortController().signal,
  );
  assert.equal(agentSnapshot.capabilities.send, "supported");
  assert.equal(agentSnapshot.capabilities.interrupt, "supported");
  assert.equal(agentSnapshot.capabilities.attachments, "unsupported");
  const agentSend = await agent.model.send(
    {
      sessionId: SESSION_ID,
      text: "agent route",
      attachmentIds: [],
      modelId: null,
      permissionId: null,
    },
    {
      auth: agent.auth,
      requestId: uuid(712),
      method: "sessions.send",
      signal: new AbortController().signal,
      now: NOW,
      connectionId: uuid(800),
      connectionEpoch: "epoch-1",
      operationId: uuid(713),
      fingerprint: "fingerprint",
    },
  );
  assert.equal(agentSend.state, "accepted");
  assert.equal(agent.sendCalls(), 1);
  agent.dispose();
});

test("unknown and error raw session states are never sendable", async () => {
  for (const status of ["error", "unknown", "future-state", null]) {
    const h = harness({
      session: resolvedSession("codex", status as string),
    });
    const snapshot = await h.model.describe(
      { sessionId: SESSION_ID },
      h.auth,
      new AbortController().signal,
    );
    assert.equal(snapshot.sessionState, "outcome-unknown");
    const sent = await h.model.send(
      {
        sessionId: SESSION_ID,
        text: "blocked",
        attachmentIds: [],
        modelId: null,
        permissionId: null,
      },
      {
        auth: h.auth,
        requestId: uuid(720),
        method: "sessions.send",
        signal: new AbortController().signal,
        now: NOW,
        connectionId: uuid(800),
        connectionEpoch: "epoch-1",
        operationId: uuid(721),
        fingerprint: "fingerprint",
      },
    );
    assert.equal(sent.state, "rejected");
    assert.equal(h.sendCalls(), 0);
    h.dispose();
  }

  const failed = harness({
    session: resolvedSession("codex", "failed"),
  });
  const failedSnapshot = await failed.model.describe(
    { sessionId: SESSION_ID },
    failed.auth,
    new AbortController().signal,
  );
  assert.equal(failedSnapshot.sessionState, "failed");
  const retried = await failed.model.send(
    {
      sessionId: SESSION_ID,
      text: "retry",
      attachmentIds: [],
      modelId: null,
      permissionId: null,
    },
    {
      auth: failed.auth,
      requestId: uuid(722),
      method: "sessions.send",
      signal: new AbortController().signal,
      now: NOW,
      connectionId: uuid(800),
      connectionEpoch: "epoch-1",
      operationId: uuid(723),
      fingerprint: "fingerprint",
    },
  );
  assert.equal(retried.state, "accepted");
  assert.equal(failed.sendCalls(), 1);
  failed.dispose();
});

test("media refs bind user, host, workspace, session, device, and connection", async () => {
  const h = harness();
  await h.ready();
  const binding = {
    userId: AUTH.userId,
    hostId: "host-1",
    scope: "upload" as const,
    workspaceId: "workspace-1",
    sessionId: SESSION_ID,
    deviceId: AUTH.deviceId,
    connectionId: uuid(800),
    connectionEpoch: "epoch-1",
    path: "/trusted/upload.png",
    cwd: null,
    kind: "image",
    mime: "image/png",
    name: "upload.png",
    size: 128,
    createdAt: NOW,
    expiresAt: NOW + 60_000,
  };
  const cases: Array<{ name: string; patch: Partial<MediaRefRow>; accepted: boolean }> = [
    { name: "matching underscore token", patch: {}, accepted: true },
    { name: "leading dash token", patch: {}, accepted: true },
    {
      name: "legacy unbound ref",
      patch: {
        workspaceId: null,
        sessionId: null,
        deviceId: null,
        connectionId: null,
        connectionEpoch: null,
      },
      accepted: false,
    },
    { name: "cross-session", patch: { sessionId: "sess:v1:other" }, accepted: false },
    { name: "cross-workspace", patch: { workspaceId: "workspace-other" }, accepted: false },
    { name: "wrong-device", patch: { deviceId: "dev:v1:other" }, accepted: false },
    { name: "wrong-connection", patch: { connectionId: uuid(801) }, accepted: false },
    { name: "wrong-epoch", patch: { connectionEpoch: "epoch-2" }, accepted: false },
  ];
  for (let index = 0; index < cases.length; index += 1) {
    const entry = cases[index]!;
    const token = mediaToken(index + 1);
    const ref: MediaRefRow = { token, ...binding, ...entry.patch };
    h.mediaRefs.set(token, ref);
    const receipt = operationReceipt(
      await h.request(
        "sessions.send",
        { sessionId: SESSION_ID, text: "", attachmentIds: [token] },
        uuid(730 + index),
      ),
    );
    assert.equal(receipt.state, entry.accepted ? "accepted" : "rejected", entry.name);
  }
  h.dispose();
});

test("attachment finalization rejects spoofed image bytes and wrong magic", async () => {
  for (const payload of [
    Buffer.from("image-bytes"),
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]),
  ]) {
    const h = harness();
    await h.ready();
    const begin = operationReceipt(
      await h.request(
        "attachments.upload.begin",
        {
          sessionId: SESSION_ID,
          kind: "image",
          name: "spoofed.png",
          mimeType: "image/png",
          sizeBytes: payload.byteLength,
        },
        uuid(740),
      ),
    );
    assert.equal(begin.state, "completed");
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
    const complete = operationReceipt(
      await h.request(
        "attachments.upload.complete",
        {
          uploadId,
          totalBytes: payload.byteLength,
          sha256: crypto.createHash("sha256").update(payload).digest("hex"),
        },
        uuid(741),
      ),
    );
    assert.equal(complete.state, "rejected");
    assert.equal((complete.error as { code?: string }).code, "invalid_params");
    assert.equal(h.mediaRefs.size, 0);
    h.dispose();
  }
});

test("production composition registers real composer methods and binary transfer handler", () => {
  // Covered with the startup fixture in mobile-gateway-production-startup.test.ts;
  // this assertion keeps the focused adapter fail-closed when no model is present.
  const registry = new MobileProtocolRegistry();
  const resolved = registry.resolve(AUTH);
  assert.equal(resolved.methods.has("sessions.send"), false);
  assert.equal(registry.getBinaryTransferHandler(), undefined);
});
