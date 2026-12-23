import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { HostRow, MediaRefRow } from "../src/db.js";
import {
  AttachmentUploadError,
  MobileAttachmentUploadStore,
  MOBILE_UPLOAD_TTL_MS,
} from "../src/mobile/composer/attachmentUploads.js";
import type { MobileAuthContext } from "../src/mobile/protocol/types.js";

const NOW = 1_800_000_000_000;

function host(kind: "local" | "ssh" = "local"): HostRow {
  return {
    id: "host-upload-quota",
    userId: "user-upload-quota",
    config: { name: "Upload quota host", kind, enabled: true },
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function auth(deviceId: string): MobileAuthContext {
  return {
    userId: "user-upload-quota",
    deviceId,
    grantRevision: "1",
    grants: ["files.upload"],
    grantScopes: [
      {
        capability: "files.upload",
        resource: { kind: "workspace", id: "workspace-quota" },
        constraints: {},
      },
    ],
  };
}

function tempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-upload-quota-"));
}

function uuid(sequence: number): string {
  return `00000000-0000-4000-8000-${sequence.toString(16).padStart(12, "0")}`;
}

function pngPayload(size: number): Buffer {
  const payload = Buffer.alloc(size, 0x61);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(payload);
  return payload;
}

test("active upload count and staging byte quotas release on cancel, failure, and completion", async (t) => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let clock = NOW;
  let sequence = 1;
  const refs = new Map<string, MediaRefRow>();
  const store = new MobileAttachmentUploadStore({
    stagingRoot: path.join(root, "staging"),
    uploadsRoot: path.join(root, "uploads"),
    now: () => clock,
    randomUUID: () => uuid(sequence++),
    maxActiveUploadsGlobal: 1,
    maxActiveUploadsPerDevice: 1,
    maxStagingBytesGlobal: 8,
    maxStagingBytesPerDevice: 8,
    registerMediaRef: (input) => {
      const token = `${sequence % 2 === 0 ? "-" : "_"}`.padEnd(32, "a");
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
        cwd: input.cwd ?? null,
        kind: input.kind,
        mime: input.mime ?? null,
        name: input.name ?? null,
        size: input.size ?? null,
        createdAt: NOW,
        expiresAt: NOW + 60_000,
      };
      refs.set(token, row);
      return row;
    },
  });
  t.after(() => store.dispose());
  const binding = {
    auth: auth("dev:v1:one"),
    connectionId: uuid(800),
    connectionEpoch: "epoch-1",
  };
  const input = {
    binding,
    operationId: uuid(900),
    sessionId: "sess:v1:quota",
    host: host(),
    workspaceId: "workspace-quota",
    kind: "image" as const,
    name: "photo.png",
    mimeType: "image/png",
    sizeBytes: 8,
    maxBytes: 1024,
  };
  const first = store.begin(input);
  assert.throws(
    () => store.begin({ ...input, operationId: uuid(901) }),
    (error: unknown) =>
      error instanceof AttachmentUploadError && error.code === "busy",
  );
  await store.cancel(first.uploadId, binding);

  const second = store.begin({ ...input, operationId: uuid(902) });
  const payload = pngPayload(8);
  await store.receiveChunk(
    {
      transferId: second.uploadId,
      kind: "upload",
      offset: 0,
      sha256: crypto.createHash("sha256").update(payload).digest(),
      payload,
    },
    binding,
  );
  const completed = await store.complete({
    uploadId: second.uploadId,
    binding,
    operationId: uuid(903),
    totalBytes: payload.byteLength,
    sha256: crypto.createHash("sha256").update(payload).digest("hex"),
  });
  assert.equal(completed.state, "completed");
  assert.equal(refs.size, 1);

  const third = store.begin({ ...input, operationId: uuid(904) });
  const badPayload = Buffer.alloc(8, 0x62);
  await assert.rejects(
    store.receiveChunk(
      {
        transferId: third.uploadId,
        kind: "upload",
        offset: 0,
        sha256: crypto.createHash("sha256").update(payload).digest(),
        payload: badPayload,
      },
      binding,
    ),
  );
  const fourth = store.begin({ ...input, operationId: uuid(905) });
  await store.cancel(fourth.uploadId, binding);

  clock += MOBILE_UPLOAD_TTL_MS + 1;
  const fifth = store.begin({ ...input, operationId: uuid(906) });
  assert.equal(fifth.state, "open");
});

test("upload quota is bounded per device and globally", async (t) => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let sequence = 100;
  const store = new MobileAttachmentUploadStore({
    stagingRoot: path.join(root, "staging"),
    uploadsRoot: path.join(root, "uploads"),
    now: () => NOW,
    randomUUID: () => uuid(sequence++),
    maxActiveUploadsGlobal: 2,
    maxActiveUploadsPerDevice: 1,
    maxStagingBytesGlobal: 1024,
    maxStagingBytesPerDevice: 1024,
  });
  t.after(() => store.dispose());
  const one = {
    auth: auth("dev:v1:one"),
    connectionId: uuid(810),
    connectionEpoch: "epoch-1",
  };
  const two = {
    auth: auth("dev:v1:two"),
    connectionId: uuid(811),
    connectionEpoch: "epoch-1",
  };
  const base = {
    operationId: uuid(910),
    sessionId: "sess:v1:quota",
    host: host(),
    workspaceId: "workspace-quota",
    kind: "image" as const,
    name: "photo.png",
    mimeType: "image/png",
    sizeBytes: 8,
    maxBytes: 1024,
  };
  store.begin({ ...base, binding: one });
  assert.throws(
    () => store.begin({ ...base, binding: one, operationId: uuid(911) }),
    (error: unknown) =>
      error instanceof AttachmentUploadError && error.code === "busy",
  );
  store.begin({ ...base, binding: two, operationId: uuid(912) });
  assert.throws(
    () =>
      store.begin({
        ...base,
        binding: {
          auth: auth("dev:v1:three"),
          connectionId: uuid(812),
          connectionEpoch: "epoch-1",
        },
        operationId: uuid(913),
      }),
    (error: unknown) =>
      error instanceof AttachmentUploadError && error.code === "busy",
  );
});

test("uploads that become outcome_unknown cannot be canceled into a terminal success", async (t) => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new MobileAttachmentUploadStore({
    stagingRoot: path.join(root, "staging"),
    uploadsRoot: path.join(root, "uploads"),
    now: () => NOW,
    randomUUID: () => uuid(120),
    remoteWriter: async () => {
      throw new Error("ambiguous remote response");
    },
    registerMediaRef: () => {
      throw new Error("must not register");
    },
  });
  t.after(() => store.dispose());
  const binding = {
    auth: auth("dev:v1:one"),
    connectionId: uuid(820),
    connectionEpoch: "epoch-1",
  };
  const ticket = store.begin({
    binding,
    operationId: uuid(920),
    sessionId: "sess:v1:quota",
    host: host("ssh"),
    workspaceId: "workspace-quota",
    kind: "image",
    name: "photo.png",
    mimeType: "image/png",
    sizeBytes: 8,
    maxBytes: 1024,
  });
  const payload = pngPayload(8);
  await store.receiveChunk(
    {
      transferId: ticket.uploadId,
      kind: "upload",
      offset: 0,
      sha256: crypto.createHash("sha256").update(payload).digest(),
      payload,
    },
    binding,
  );
  const completed = await store.complete({
    uploadId: ticket.uploadId,
    binding,
    operationId: uuid(921),
    totalBytes: 8,
    sha256: crypto.createHash("sha256").update(payload).digest("hex"),
  });
  assert.equal(completed.state, "outcome_unknown");
  await assert.rejects(
    store.cancel(ticket.uploadId, binding),
    (error: unknown) =>
      error instanceof AttachmentUploadError && error.code === "conflict",
  );
  const status = await store.status(ticket.uploadId, binding);
  assert.equal(status.state, "outcome_unknown");
});
