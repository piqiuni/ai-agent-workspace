import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express, { type Request, type Response } from "express";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-profiles-"));
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = crypto.randomBytes(32).toString("hex");

const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const csrf = await import("../src/csrf.js");
const env = await import("../src/env.js");
const pairing = await import("../src/devicePairing.js");
const transcript = await import("../src/deviceTranscript.js");
const { ensureProfilesSchema } = await import("../src/db/profiles.js");
const { PROFILE_ID_PATTERN } = await import("../src/profileContract.js");
const { profilesRouter } = await import("../src/routes/profiles.js");
const { authRouter } = await import("../src/routes/auth.js");

env.env.host = "127.0.0.1";
env.env.remoteSecurityMode = "loopback-dev";
ensureProfilesSchema(db.db);

const ADR_0024_GOLDEN_DIGEST =
  "ddb231e06a9774c036f006619cefaa01f1ff966b40cc8cb8d0ef21f71c02e771";

function createUser(label: string): db.User {
  return db.createUser({
    id: crypto.randomUUID(),
    username: `${label}-${crypto.randomBytes(4).toString("hex")}`,
    passwordHash: "unused-password-hash",
    role: "member",
  });
}

function sessionCookie(user: db.User): string {
  return `ch_session=${auth.createSessionToken(user.id)}`;
}

function addHost(user: db.User, name: string): db.HostRow {
  return db.insertHost(user.id, `${name}-${crypto.randomBytes(4).toString("hex")}`, {
    name,
    kind: "local",
    providers: ["codex"],
  });
}

function makeDevice() {
  const signing = crypto.generateKeyPairSync("ed25519");
  const encryption = crypto.generateKeyPairSync("x25519");
  const signingJwk = signing.publicKey.export({ format: "jwk" }) as { x: string };
  const encryptionJwk = encryption.publicKey.export({ format: "jwk" }) as { x: string };
  return {
    privateKey: signing.privateKey,
    bundle: {
      version: "device-public-bundle-v1" as const,
      deviceId: `dev:v1:${crypto.randomUUID()}`,
      ed25519PublicKey: signingJwk.x,
      x25519PublicKey: encryptionJwk.x,
      signingAlgorithm: "Ed25519" as const,
      encryptionAlgorithm: "X25519" as const,
      keyEpoch: 1,
      createdAt: Date.now(),
    },
  };
}

const app = express();
app.use(express.json());
app.use((req: Request, _res, next) => {
  const header = req.headers.cookie;
  const cookies: Record<string, string> = {};
  if (header) {
    for (const part of header.split(";")) {
      const separator = part.indexOf("=");
      if (separator < 0) continue;
      cookies[part.slice(0, separator).trim()] = part.slice(separator + 1).trim();
    }
  }
  (req as Request & { cookies: Record<string, string> }).cookies = cookies;
  next();
});
app.use(csrf.csrfProtection);
app.use("/api/auth", authRouter);
app.use("/api/profiles", profilesRouter);
app.use((_error: unknown, _req: Request, res: Response) => {
  res.status(500).json({ error: "internal error", code: "internal_error" });
});

const server = createServer(app);
const { url: base } = await listenOnEphemeralPort(() => server);

interface CallInit {
  method?: string;
  body?: unknown;
  cookie?: string;
  headers?: Record<string, string>;
}

async function call(pathname: string, init: CallInit = {}) {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (init.cookie) headers.cookie = init.cookie;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${base}${pathname}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* keep text */
  }
  return {
    status: response.status,
    cacheControl: response.headers.get("cache-control"),
    body,
    text,
  };
}

test("ProfileV1 store, routes, conflict handling, host bindings, and deviceRegistry scope", async (t) => {
  t.after(async () => {
    env.env.host = "127.0.0.1";
    env.env.remoteSecurityMode = "loopback-dev";
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      db.db.close();
    } catch {
      /* already closed */
    }
    try {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      /* Windows sqlite file lock cleanup */
    }
  });

  await t.test("CRUD lifecycle, golden digest, Cache-Control: no-store, and unresolved paths", async () => {
    const user = createUser("profile-crud");
    const cookie = sessionCookie(user);

    const unauth = await call("/api/profiles");
    assert.equal(unauth.status, 401);

    const created = await call("/api/profiles", {
      method: "POST",
      cookie,
      body: {
        schemaVersion: "profile-v1",
        providerId: "codex",
        displayName: "Codex Default",
        syncable: {
          defaultModel: "gpt-5.4",
          defaultPermission: "workspace",
          reasoningEffort: "medium",
        },
        reference: {
          cliExecutable: "codex",
          secretRefs: [{ kind: "env", name: "OPENAI_API_KEY" }],
          workspacePaths: ["/workspace/app"],
        },
        unknownFields: [
          { classification: "unknown", field: "futureToggle", valueType: "boolean" },
        ],
      },
    });
    assert.equal(created.status, 201);
    assert.equal(created.cacheControl, "no-store");
    const profile = (created.body as { profile: Record<string, unknown> }).profile;
    assert.match(String(profile.id), PROFILE_ID_PATTERN);
    assert.equal(profile.revision, 1);
    assert.equal(profile.digest, ADR_0024_GOLDEN_DIGEST);
    assert.deepEqual(profile.pathDeclarations, [
      { path: "/workspace/app", status: "unresolved" },
    ]);
    assert.deepEqual(profile.hostBindings, []);

    // Non-existent path declared as reference must stay unresolved and never be created on disk.
    const untouchedPath = path.join(dataDir, "never-create-this-workspace-dir");
    const pathProfile = await call("/api/profiles", {
      method: "POST",
      cookie,
      body: {
        providerId: "claude-code",
        displayName: "Path Check",
        reference: { workspacePaths: [untouchedPath] },
      },
    });
    assert.equal(pathProfile.status, 201);
    assert.equal(fs.existsSync(untouchedPath), false);
    const pathBody = (pathProfile.body as { profile: Record<string, unknown> }).profile;
    assert.deepEqual(pathBody.pathDeclarations, [
      { path: untouchedPath, status: "unresolved" },
    ]);

    const listed = await call("/api/profiles", { cookie });
    assert.equal(listed.status, 200);
    assert.equal(listed.cacheControl, "no-store");
    assert.equal((listed.body as { profiles: unknown[] }).profiles.length, 2);

    const fetched = await call(`/api/profiles/${profile.id}`, { cookie });
    assert.equal(fetched.status, 200);
    assert.equal(fetched.cacheControl, "no-store");
    assert.equal((fetched.body as { profile: { id: string } }).profile.id, profile.id);
  });

  await t.test("explicit revision conflict (409), idempotent no-op, and convergence without LWW", async () => {
    const user = createUser("profile-conflict");
    const cookie = sessionCookie(user);

    const created = await call("/api/profiles", {
      method: "POST",
      cookie,
      body: {
        providerId: "codex",
        displayName: "Initial Name",
        syncable: { defaultModel: "gpt-5.4" },
      },
    });
    assert.equal(created.status, 201);
    const initial = (created.body as {
      profile: { id: string; revision: number; digest: string };
    }).profile;

    // Missing expectedRevision -> 400 profile_expected_revision_required
    const missingRev = await call(`/api/profiles/${initial.id}`, {
      method: "PUT",
      cookie,
      body: {
        providerId: "codex",
        displayName: "No Revision",
        syncable: { defaultModel: "gpt-5.4" },
      },
    });
    assert.equal(missingRev.status, 400);
    assert.equal((missingRev.body as { code: string }).code, "profile_expected_revision_required");

    // Idempotent update with same content does not increment revision
    const noop = await call(`/api/profiles/${initial.id}`, {
      method: "PUT",
      cookie,
      body: {
        expectedRevision: 1,
        providerId: "codex",
        displayName: "Initial Name",
        syncable: { defaultModel: "gpt-5.4" },
      },
    });
    assert.equal(noop.status, 200);
    const noopBody = noop.body as { profile: { revision: number; id: string }; unchanged: boolean };
    assert.equal(noopBody.unchanged, true);
    assert.equal(noopBody.profile.revision, 1);

    // Real content change increments revision to 2 while keeping exact same opaque UUID
    const updated = await call(`/api/profiles/${initial.id}`, {
      method: "PUT",
      cookie,
      body: {
        expectedRevision: 1,
        expectedDigest: initial.digest,
        providerId: "codex",
        displayName: "Renamed Profile",
        syncable: { defaultModel: "gpt-5.4", reasoningEffort: "high" },
      },
    });
    assert.equal(updated.status, 200);
    const rev2 = (updated.body as {
      profile: { id: string; revision: number; digest: string };
      unchanged: boolean;
    });
    assert.equal(rev2.unchanged, false);
    assert.equal(rev2.profile.id, initial.id);
    assert.equal(rev2.profile.revision, 2);
    assert.notEqual(rev2.profile.digest, initial.digest);

    // Stale expectedRevision (1) + different content -> 409 profile_revision_conflict (NO LWW)
    const conflict = await call(`/api/profiles/${initial.id}`, {
      method: "PUT",
      cookie,
      body: {
        expectedRevision: 1,
        providerId: "codex",
        displayName: "Concurrent Conflicting Edit",
        syncable: { defaultModel: "gpt-5.4", reasoningEffort: "low" },
      },
    });
    assert.equal(conflict.status, 409);
    const conflictBody = conflict.body as {
      code: string;
      conflict: {
        profileId: string;
        expectedRevision: number;
        currentRevision: number;
        currentDigest: string;
        incomingDigest: string;
        resolution: string;
      };
    };
    assert.equal(conflictBody.code, "profile_revision_conflict");
    assert.equal(conflictBody.conflict.profileId, initial.id);
    assert.equal(conflictBody.conflict.expectedRevision, 1);
    assert.equal(conflictBody.conflict.currentRevision, 2);
    assert.equal(conflictBody.conflict.currentDigest, rev2.profile.digest);
    assert.notEqual(conflictBody.conflict.incomingDigest, rev2.profile.digest);
    assert.equal(conflictBody.conflict.resolution, "explicit_user_choice_required");

    // Matching expectedRevision (2) but mismatched expectedDigest -> 409 profile_revision_conflict
    const digestMismatch = await call(`/api/profiles/${initial.id}`, {
      method: "PUT",
      cookie,
      body: {
        expectedRevision: 2,
        expectedDigest: "0".repeat(64),
        providerId: "codex",
        displayName: "Digest Mismatch Edit",
        syncable: { defaultModel: "gpt-5.4" },
      },
    });
    assert.equal(digestMismatch.status, 409);
    assert.equal((digestMismatch.body as { code: string }).code, "profile_revision_conflict");

    // Stale expectedRevision (1) + identical content to rev2 -> converged without incrementing revision
    const converged = await call(`/api/profiles/${initial.id}`, {
      method: "PUT",
      cookie,
      body: {
        expectedRevision: 1,
        providerId: "codex",
        displayName: "Renamed Profile",
        syncable: { defaultModel: "gpt-5.4", reasoningEffort: "high" },
      },
    });
    assert.equal(converged.status, 200);
    const convergedBody = converged.body as {
      profile: { revision: number; digest: string };
      unchanged: boolean;
      converged?: boolean;
    };
    assert.equal(convergedBody.unchanged, true);
    assert.equal(convergedBody.converged, true);
    assert.equal(convergedBody.profile.revision, 2);
    assert.equal(convergedBody.profile.digest, rev2.profile.digest);
  });

  await t.test("deleting a Host removes only its binding and never deletes the Profile", async () => {
    const user = createUser("profile-bindings");
    const cookie = sessionCookie(user);
    const hostA = addHost(user, "host-a");
    const hostB = addHost(user, "host-b");

    const created = await call("/api/profiles", {
      method: "POST",
      cookie,
      body: {
        providerId: "codex",
        displayName: "Multi-Host Profile",
        syncable: { defaultModel: "gpt-5.4" },
      },
    });
    assert.equal(created.status, 201);
    const profileId = (created.body as { profile: { id: string } }).profile.id;

    const bindA = await call(`/api/profiles/${profileId}/bindings`, {
      method: "POST",
      cookie,
      body: { hostId: hostA.id },
    });
    assert.equal(bindA.status, 201);
    const bindB = await call(`/api/profiles/${profileId}/bindings`, {
      method: "POST",
      cookie,
      body: { hostId: hostB.id },
    });
    assert.equal(bindB.status, 201);
    assert.equal(
      (bindB.body as { profile: { hostBindings: unknown[] } }).profile.hostBindings.length,
      2,
    );

    // Deleting hostA cascades ONLY hostA's binding; profile & hostB binding survive intact.
    db.deleteHost(user.id, hostA.id);
    assert.equal(db.getHost(user.id, hostA.id), null);
    const afterHostDelete = await call(`/api/profiles/${profileId}`, { cookie });
    assert.equal(afterHostDelete.status, 200);
    const remaining = (afterHostDelete.body as {
      profile: { id: string; hostBindings: Array<{ hostId: string; boundRevision: number }> };
    }).profile;
    assert.equal(remaining.id, profileId);
    assert.deepEqual(
      remaining.hostBindings.map((b) => ({ hostId: b.hostId, boundRevision: b.boundRevision })),
      [{ hostId: hostB.id, boundRevision: 1 }],
    );

    // Explicit unbind removes hostB binding without deleting Profile or Host.
    const unbindB = await call(`/api/profiles/${profileId}/bindings/${hostB.id}`, {
      method: "DELETE",
      cookie,
    });
    assert.equal(unbindB.status, 200);
    assert.deepEqual(
      (unbindB.body as { profile: { hostBindings: unknown[] } }).profile.hostBindings,
      [],
    );
    assert.ok(db.getHost(user.id, hostB.id) !== null);

    // Re-bind hostB then delete Profile -> hostB still exists.
    assert.equal(
      (
        await call(`/api/profiles/${profileId}/bindings`, {
          method: "POST",
          cookie,
          body: { hostId: hostB.id },
        })
      ).status,
      201,
    );
    const deleted = await call(`/api/profiles/${profileId}`, {
      method: "DELETE",
      cookie,
    });
    assert.equal(deleted.status, 200);
    assert.ok(db.getHost(user.id, hostB.id) !== null);
    assert.equal((await call(`/api/profiles/${profileId}`, { cookie })).status, 404);
  });

  await t.test("cross-user isolation, forbidden field rejection, and remote-secure CSRF", async () => {
    const owner = createUser("profile-owner");
    const other = createUser("profile-other");
    const ownerCookie = sessionCookie(owner);
    const otherCookie = sessionCookie(other);
    const ownerHost = addHost(owner, "owner-host");

    // Forbidden field returns 400 profile_forbidden_field
    const forbidden = await call("/api/profiles", {
      method: "POST",
      cookie: ownerCookie,
      body: {
        providerId: "codex",
        displayName: "Bad Secret Profile",
        syncable: { apiKey: "sk-live-0000000000" },
      },
    });
    assert.equal(forbidden.status, 400);
    assert.equal((forbidden.body as { code: string }).code, "profile_forbidden_field");

    const created = await call("/api/profiles", {
      method: "POST",
      cookie: ownerCookie,
      body: {
        providerId: "codex",
        displayName: "Owner Private Profile",
        syncable: { defaultModel: "gpt-5.4" },
      },
    });
    assert.equal(created.status, 201);
    const profileId = (created.body as { profile: { id: string } }).profile.id;

    // Cross-user read/write/delete/bind isolation
    assert.equal((await call(`/api/profiles/${profileId}`, { cookie: otherCookie })).status, 404);
    assert.equal(
      (
        await call(`/api/profiles/${profileId}`, {
          method: "PUT",
          cookie: otherCookie,
          body: {
            expectedRevision: 1,
            providerId: "codex",
            displayName: "Hijack",
          },
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await call(`/api/profiles/${profileId}`, {
          method: "DELETE",
          cookie: otherCookie,
        })
      ).status,
      404,
    );
    const otherProfile = await call("/api/profiles", {
      method: "POST",
      cookie: otherCookie,
      body: { providerId: "codex", displayName: "Other Profile" },
    });
    const otherProfileId = (otherProfile.body as { profile: { id: string } }).profile.id;
    const crossHostBind = await call(`/api/profiles/${otherProfileId}/bindings`, {
      method: "POST",
      cookie: otherCookie,
      body: { hostId: ownerHost.id },
    });
    assert.equal(crossHostBind.status, 404);
    assert.equal((crossHostBind.body as { code: string }).code, "host_not_found");

    // Remote-secure CSRF enforcement on writes
    env.env.host = "192.0.2.10";
    try {
      const noCsrf = await call("/api/profiles", {
        method: "POST",
        cookie: ownerCookie,
        body: { providerId: "codex", displayName: "CSRF Blocked" },
      });
      assert.equal(noCsrf.status, 403);
      assert.equal((noCsrf.body as { code: string }).code, "csrf_token_invalid");

      const token = csrf.createCsrfToken();
      const withCsrf = await call(`/api/profiles/${profileId}`, {
        method: "PUT",
        cookie: `${ownerCookie}; ch_csrf=${token}`,
        headers: { "x-csrf-token": token, origin: base },
        body: {
          expectedRevision: 1,
          providerId: "codex",
          displayName: "CSRF Accepted",
          syncable: { defaultModel: "gpt-5.4" },
        },
      });
      assert.equal(withCsrf.status, 200);
    } finally {
      env.env.host = "127.0.0.1";
    }
  });

  await t.test("deviceRegistry scopeObjectExists validates real ProfileV1 ownership", async () => {
    const owner = createUser("profile-grant-owner");
    const other = createUser("profile-grant-other");
    const ownerCookie = sessionCookie(owner);
    const otherCookie = sessionCookie(other);

    const ownerProfileRes = await call("/api/profiles", {
      method: "POST",
      cookie: ownerCookie,
      body: { providerId: "codex", displayName: "Grantable Profile" },
    });
    assert.equal(ownerProfileRes.status, 201);
    const ownerProfileId = (ownerProfileRes.body as { profile: { id: string } }).profile.id;

    const foreignProfileRes = await call("/api/profiles", {
      method: "POST",
      cookie: otherCookie,
      body: { providerId: "codex", displayName: "Foreign Profile" },
    });
    assert.equal(foreignProfileRes.status, 201);
    const foreignProfileId = (foreignProfileRes.body as { profile: { id: string } }).profile.id;

    async function createPendingProfileGrant(scopeProfileId: string) {
      const intentRes = await call("/api/auth/device-pairing", {
        method: "POST",
        cookie: ownerCookie,
        body: { requestedScope: [{ type: "profile", id: scopeProfileId }] },
      });
      assert.equal(intentRes.status, 201);
      const code = (intentRes.body as pairing.DevicePairingDescriptor).pending?.code ?? "";
      const device = makeDevice();
      const nonce = crypto.randomBytes(24).toString("base64url");
      const issuedAt = Date.now();
      const bytes = transcript.buildPairingTranscript({
        intentCodeHash: pairing.hashPairingCode(code),
        publicBundle: device.bundle,
        scope: [{ type: "profile", id: scopeProfileId }],
        nonce,
        issuedAt,
      });
      const redeemRes = await call("/api/auth/device-pairing/redeem", {
        method: "POST",
        body: {
          code,
          publicBundle: device.bundle,
          requestedScope: [{ type: "profile", id: scopeProfileId }],
          signature: crypto.sign(null, bytes, device.privateKey).toString("base64url"),
          nonce,
          issuedAt,
        },
      });
      assert.equal(redeemRes.status, 201);
      return (redeemRes.body as { requestId: string }).requestId;
    }

    // Owner's existing profile -> approved!
    const validRequestId = await createPendingProfileGrant(ownerProfileId);
    const validApprove = await call(
      `/api/auth/device-pairing/requests/${validRequestId}/approve`,
      {
        method: "POST",
        cookie: ownerCookie,
        body: { approvedScope: [{ type: "profile", id: ownerProfileId }] },
      },
    );
    assert.equal(validApprove.status, 200);
    assert.deepEqual(
      (validApprove.body as { approvedScope: unknown }).approvedScope,
      [{ type: "profile", id: ownerProfileId }],
    );

    // Foreign user's profile -> rejected 409 device_scope_object_missing!
    const foreignRequestId = await createPendingProfileGrant(foreignProfileId);
    const foreignApprove = await call(
      `/api/auth/device-pairing/requests/${foreignRequestId}/approve`,
      {
        method: "POST",
        cookie: ownerCookie,
        body: { approvedScope: [{ type: "profile", id: foreignProfileId }] },
      },
    );
    assert.equal(foreignApprove.status, 409);
    assert.equal((foreignApprove.body as { code: string }).code, "device_scope_object_missing");
  });
});
