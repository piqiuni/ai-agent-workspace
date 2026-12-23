import assert from "node:assert/strict";
import test from "node:test";

import {
  ComposerAuthorization,
  type ComposerIdentityRepository,
} from "../src/mobile/composer/composerAuthorization.js";
import type {
  MobileCapability,
  MobileGrantConstraints,
  MobileResourceRef,
  StoredMobileGrant,
} from "../src/mobile/identity/types.js";
import type { MobileAuthContext } from "../src/mobile/protocol/types.js";

const NOW = 1_800_000_000_000;
const DEVICE_ID = "dev:v1:auth-test";
const USER_ID = "user-auth";
const SESSION_ID = "sess:v1:0123456789abcdef0123456789abcdef";
const WORKSPACE_ID = "workspace-1";

function storedGrant(
  capability: MobileCapability,
  resource: MobileResourceRef,
  constraints: MobileGrantConstraints = {},
  grantRevision = 2,
): StoredMobileGrant {
  return {
    id: `grant:${capability}:${resource.id}`,
    deviceId: DEVICE_ID,
    userId: USER_ID,
    capability,
    resource,
    constraints,
    grantRevision,
    createdAt: NOW - 10_000,
    revokedAt: null,
  };
}

function repository(
  grants: StoredMobileGrant[],
  deviceStatus: "active" | "revoked" = "active",
): ComposerIdentityRepository {
  return {
    findDeviceById: (deviceId) =>
      deviceId === DEVICE_ID
        ? {
            id: DEVICE_ID,
            userId: USER_ID,
            status: deviceStatus,
          }
        : undefined,
    listActiveGrants: (deviceId, userId) =>
      deviceId === DEVICE_ID && userId === USER_ID ? grants : [],
  } as unknown as ComposerIdentityRepository;
}

function authFor(
  grants: StoredMobileGrant[],
  overrides: Partial<MobileAuthContext> = {},
): MobileAuthContext {
  return {
    userId: USER_ID,
    deviceId: DEVICE_ID,
    grantRevision: "2",
    grants: [...new Set(grants.map((grant) => grant.capability))],
    grantScopes: grants.map((grant) => ({
      capability: grant.capability,
      resource: grant.resource,
      constraints: grant.constraints,
    })),
    ...overrides,
  };
}

test("composer grants bind send and interrupt to the exact canonical session", () => {
  const conversation = storedGrant("sessions.send", {
    kind: "conversation",
    id: SESSION_ID,
  });
  const interrupt = storedGrant("sessions.interrupt", {
    kind: "conversation",
    id: SESSION_ID,
  });
  const grants = [conversation, interrupt];
  const authorization = new ComposerAuthorization({
    identityRepository: repository(grants),
    now: () => NOW,
  });
  const auth = authFor(grants);
  const target = { sessionId: SESSION_ID, workspaceId: WORKSPACE_ID };

  assert.equal(authorization.allows(auth, "sessions.send", target), true);
  assert.equal(authorization.allows(auth, "sessions.interrupt", target), true);
  assert.equal(
    authorization.allows(auth, "sessions.send", {
      ...target,
      sessionId: "sess:v1:other",
    }),
    false,
  );
  assert.equal(
    authorization.allows(
      { ...auth, grantScopes: [{ ...auth.grantScopes![0]!, resource: {
        kind: "conversation",
        id: "sess:v1:other",
      } }] },
      "sessions.send",
      target,
    ),
    false,
  );
});

test("composer uploads require workspace or conversation scope and current revision", () => {
  const workspaceGrant = storedGrant(
    "files.upload",
    { kind: "workspace", id: WORKSPACE_ID },
    { maxAttachmentBytes: 4096 },
  );
  const conversationGrant = storedGrant(
    "files.upload",
    { kind: "conversation", id: SESSION_ID },
    { maxAttachmentBytes: 2048 },
  );
  const unrelatedGrant = storedGrant(
    "files.upload",
    { kind: "workspace", id: "workspace-other" },
    { maxAttachmentBytes: 1 },
  );
  const grants = [workspaceGrant, conversationGrant, unrelatedGrant];
  const authorization = new ComposerAuthorization({
    identityRepository: repository(grants),
    now: () => NOW,
  });
  const auth = authFor(grants);
  const target = { sessionId: SESSION_ID, workspaceId: WORKSPACE_ID };

  assert.equal(authorization.allows(auth, "files.upload", target), true);
  assert.equal(authorization.uploadMaxBytes(auth, target, 10_000), 2048);
  assert.equal(
    authorization.allows(auth, "files.upload", {
      sessionId: "sess:v1:other",
      workspaceId: "workspace-unknown",
    }),
    false,
  );
  assert.equal(
    authorization.allows({ ...auth, grantRevision: "1" }, "files.upload", target),
    false,
  );
  assert.equal(
    authorization.allows({ ...auth, grantScopes: [] }, "files.upload", target),
    false,
  );

  const onlyConversation = new ComposerAuthorization({
    identityRepository: repository([conversationGrant]),
    now: () => NOW,
  });
  assert.equal(
    onlyConversation.allows(
      authFor([conversationGrant]),
      "files.upload",
      { sessionId: "sess:v1:other", workspaceId: WORKSPACE_ID },
    ),
    false,
  );
});

test("composer authorization fails closed for inactive, expired, revoked, or unprovable grants", () => {
  const expired = storedGrant(
    "sessions.send",
    { kind: "conversation", id: SESSION_ID },
    { expiresAt: NOW },
  );
  const target = { sessionId: SESSION_ID, workspaceId: WORKSPACE_ID };
  const expiredAuthorization = new ComposerAuthorization({
    identityRepository: repository([expired]),
    now: () => NOW,
  });
  assert.equal(
    expiredAuthorization.allows(authFor([expired]), "sessions.send", target),
    false,
  );

  const active = storedGrant("sessions.send", {
    kind: "conversation",
    id: SESSION_ID,
  });
  const revokedDevice = new ComposerAuthorization({
    identityRepository: repository([active], "revoked"),
    now: () => NOW,
  });
  assert.equal(
    revokedDevice.allows(authFor([active]), "sessions.send", target),
    false,
  );
  const revokedGrant = new ComposerAuthorization({
    identityRepository: repository([{ ...active, revokedAt: NOW - 1 }]),
    now: () => NOW,
  });
  assert.equal(
    revokedGrant.allows(authFor([active]), "sessions.send", target),
    false,
  );
  const unprovable = new ComposerAuthorization({ now: () => NOW });
  assert.equal(
    unprovable.allows(authFor([active]), "sessions.send", target),
    false,
  );
});
