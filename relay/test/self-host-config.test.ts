import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { once } from "node:events";
import {
  SelfHostConfigError,
  loadSelfHostConfig,
  parseSelfHostConfig,
  summarizeSelfHostConfig,
} from "../src/selfHostConfig.js";
import {
  createSelfHostJoinAuthorizer,
  HashedJoinTokenAuthorizer,
} from "../src/hashedJoinAuthorizer.js";
import { checkRelayHealth } from "../src/healthcheck.js";
import { createSelfHostRuntimeAuthorizer } from "../src/selfHostAuthorizer.js";

const GATEWAY_TOKEN = "gateway-token-for-self-host-test-0123456789";
const MOBILE_TOKEN = "mobile-token-for-self-host-test-abcdef012345";
const GATEWAY_HASH = createHash("sha256").update(GATEWAY_TOKEN).digest("hex");
const MOBILE_HASH = createHash("sha256").update(MOBILE_TOKEN).digest("hex");

function validConfig(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    listen: {
      host: "0.0.0.0",
      port: 8787,
      tls: {
        certFile: "/run/secrets/sovrel-relay/fullchain.pem",
        keyFile: "/run/secrets/sovrel-relay/privkey.pem",
      },
    },
    limits: {
      maxFrameBytes: 524_288,
      maxQueuedBytes: 2_097_152,
      maxQueuedFrames: 32,
      maxRoutes: 50,
      maxConnections: 100,
      handshakeTimeoutMs: 2000,
      heartbeatIntervalMs: 10_000,
    },
    routes: [
      {
        routeId: "route_self_host_0123456789",
        gatewayCredentialSha256: GATEWAY_HASH,
        mobileCredentialSha256: MOBILE_HASH,
        credentialMode: "reusable",
      },
    ],
    push: { mode: "disabled" },
    logging: { level: "info" },
  };
}

function expectConfigError(fn: () => unknown, code: string, field?: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof SelfHostConfigError);
    assert.equal(error.code, code);
    if (field) assert.equal(error.path, field);
    return true;
  });
}

test("accepts an explicit direct-TLS self-host configuration", () => {
  const config = parseSelfHostConfig(validConfig());
  assert.equal(config.schemaVersion, 1);
  assert.equal(config.listen.tls?.certFile, "/run/secrets/sovrel-relay/fullchain.pem");
  assert.equal(config.routes[0]?.credentialMode, "reusable");
  assert.equal(config.push.mode, "disabled");
  assert.equal(config.gatewayControl, null);
});

test("accepts gateway-control authorization without static route hashes", () => {
  const raw = validConfig();
  raw.routes = [];
  raw.gatewayControl = {
    url: "https://gateway.example.test/internal/mobile-relay/authorize",
    sharedSecretFile: "/run/secrets/sovrel-relay/gateway-control.key",
    timeoutMs: 2500,
  };
  const config = parseSelfHostConfig(raw);
  assert.equal(config.gatewayControl?.timeoutMs, 2500);
  assert.equal(config.gatewayControl?.keyId, "primary");
  assert.equal(config.routes.length, 0);
  const summary = summarizeSelfHostConfig(config, 1000);
  assert.deepEqual(summary.authorization, { mode: "gateway-control" });
  const runtimeAuthorizer = createSelfHostRuntimeAuthorizer(config, {
    loadSecret: () => Buffer.alloc(32, 9),
  });
  assert.equal(runtimeAuthorizer.mode, "gateway-control");
  assert.equal(runtimeAuthorizer.ready(), true);
  assert.throws(
    () =>
      createSelfHostRuntimeAuthorizer(config, {
        loadSecret: () => {
          throw new Error("missing");
        },
      }),
    (error: unknown) =>
      error instanceof SelfHostConfigError &&
      error.code === "control_secret_unreadable" &&
      error.path === "gatewayControl.sharedSecretFile",
  );

  raw.routes = (validConfig().routes as Record<string, unknown>[]);
  expectConfigError(() => parseSelfHostConfig(raw), "authorizer_conflict", "gatewayControl");

  raw.routes = [];
  raw.listen = { host: "127.0.0.1", port: 8787, tls: null, allowInsecureLoopback: true };
  (raw.gatewayControl as Record<string, unknown>).url =
    "http://gateway.example.test/internal/mobile-relay/authorize";
  expectConfigError(() => parseSelfHostConfig(raw), "invalid_url", "gatewayControl.url");

  raw.gatewayControl = {
    ...(raw.gatewayControl as Record<string, unknown>),
    url: "https://gateway.example.test/internal/mobile-relay/authorize",
    keyId: "invalid key id",
  };
  expectConfigError(() => parseSelfHostConfig(raw), "invalid_key_id", "gatewayControl.keyId");
});

test("allows plaintext only on explicit loopback reverse-proxy mode", () => {
  const raw = validConfig();
  raw.listen = { host: "127.0.0.1", port: 8787, tls: null, allowInsecureLoopback: true };
  const config = parseSelfHostConfig(raw);
  assert.equal(config.listen.tls, null);
  assert.equal(config.listen.allowInsecureLoopback, true);

  raw.listen = { host: "0.0.0.0", port: 8787, tls: null, allowInsecureLoopback: true };
  expectConfigError(() => parseSelfHostConfig(raw), "tls_required", "listen.tls");
});

test("rejects unknown fields, unsafe limits and unsupported push modes", () => {
  const unknown = validConfig();
  unknown.allowShell = true;
  expectConfigError(() => parseSelfHostConfig(unknown), "unknown_field", "$.allowShell");

  const limits = validConfig();
  limits.limits = { maxFrameBytes: 32 };
  expectConfigError(() => parseSelfHostConfig(limits), "limit_out_of_range", "limits.maxFrameBytes");

  const push = validConfig();
  push.push = { mode: "apns" };
  expectConfigError(() => parseSelfHostConfig(push), "unsupported_push_mode", "push.mode");
});

test("rejects placeholder, duplicate and cross-role-equal route credentials", () => {
  const placeholder = validConfig();
  (placeholder.routes as Record<string, unknown>[])[0]!.gatewayCredentialSha256 = "replace-me";
  expectConfigError(
    () => parseSelfHostConfig(placeholder),
    "invalid_credential_hash",
    "routes[0]",
  );

  const sameHash = validConfig();
  (sameHash.routes as Record<string, unknown>[])[0]!.mobileCredentialSha256 = GATEWAY_HASH;
  expectConfigError(
    () => parseSelfHostConfig(sameHash),
    "duplicate_credential",
    "routes[0]",
  );

  const duplicate = validConfig();
  const route = (duplicate.routes as Record<string, unknown>[])[0]!;
  (duplicate.routes as Record<string, unknown>[]).push({ ...route });
  expectConfigError(
    () => parseSelfHostConfig(duplicate),
    "duplicate_route_id",
    "routes[1].routeId",
  );
});

test("summary omits route ids, credential hashes and TLS paths", () => {
  const config = parseSelfHostConfig(validConfig());
  const summary = summarizeSelfHostConfig(config, 1000);
  const encoded = JSON.stringify(summary);
  assert.equal(encoded.includes(config.routes[0]!.routeId), false);
  assert.equal(encoded.includes(GATEWAY_HASH), false);
  assert.equal(encoded.includes(MOBILE_HASH), false);
  assert.equal(encoded.includes("/run/secrets"), false);
  assert.deepEqual(summary.routes, { total: 1, active: 1, reusable: 1, singleUse: 0 });
  assert.deepEqual(summary.push, { mode: "disabled", availability: "unavailable" });
});

test("loads UTF-8 config and rejects unreadable or symlinked files without echoing content", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "relay-self-host-config-"));
  try {
    const file = path.join(dir, "relay.json");
    writeFileSync(file, JSON.stringify(validConfig()), "utf8");
    assert.equal(loadSelfHostConfig(file).routes.length, 1);

    const link = path.join(dir, "link.json");
    try {
      symlinkSync(file, link);
      expectConfigError(() => loadSelfHostConfig(link), "config_symlink_rejected", "$");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    }

    const secretLike = { ...validConfig(), leaked: "do-not-echo-this-secret" };
    writeFileSync(file, JSON.stringify(secretLike), "utf8");
    assert.throws(
      () => loadSelfHostConfig(file),
      (error: unknown) =>
        error instanceof SelfHostConfigError &&
        !error.message.includes("do-not-echo-this-secret"),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hashed authorizer supports reusable credentials without storing plaintext", () => {
  const config = parseSelfHostConfig(validConfig());
  const authorizer = createSelfHostJoinAuthorizer(config);
  const gatewayRequest = {
    connectionId: "connection-1",
    role: "gateway" as const,
    routeId: config.routes[0]!.routeId,
    credential: Buffer.from(GATEWAY_TOKEN),
    remoteAddress: "127.0.0.1",
  };
  assert.deepEqual(authorizer.authorize(gatewayRequest), { allowed: true });
  assert.deepEqual(authorizer.authorize(gatewayRequest), { allowed: true });
  assert.deepEqual(
    authorizer.authorize({ ...gatewayRequest, role: "mobile", credential: Buffer.from(MOBILE_TOKEN) }),
    { allowed: true },
  );
  assert.deepEqual(
    authorizer.authorize({ ...gatewayRequest, credential: Buffer.from(MOBILE_TOKEN) }),
    { allowed: false, outcome: "invalid_credential" },
  );
});

test("single-use and expiry modes fail closed", () => {
  let now = 1000;
  const authorizer = new HashedJoinTokenAuthorizer(
    [
      {
        routeId: "route_single_use_0123456789",
        role: "gateway",
        credentialSha256: GATEWAY_HASH,
        credentialMode: "single-use",
        expiresAt: 2000,
      },
    ],
    { now: () => now },
  );
  const request = {
    connectionId: "connection-1",
    role: "gateway" as const,
    routeId: "route_single_use_0123456789",
    credential: Buffer.from(GATEWAY_TOKEN),
    remoteAddress: null,
  };
  assert.deepEqual(authorizer.authorize(request), { allowed: true });
  assert.deepEqual(authorizer.authorize(request), {
    allowed: false,
    outcome: "invalid_credential",
  });
  assert.equal(authorizer.hasActiveGrant(), false);

  now = 2000;
  const expired = new HashedJoinTokenAuthorizer([
    {
      routeId: "route_expired_0123456789",
      role: "gateway",
      credentialSha256: GATEWAY_HASH,
      credentialMode: "reusable",
      expiresAt: now,
    },
  ], { now: () => now });
  assert.equal(expired.hasActiveGrant(), false);
  assert.deepEqual(
    expired.authorize({
      ...request,
      routeId: "route_expired_0123456789",
    }),
    { allowed: false, outcome: "invalid_credential" },
  );
});

test("healthcheck accepts only ready JSON and refuses insecure non-loopback URLs", async () => {
  const server = http.createServer((request, response) => {
    if (request.url === "/readyz") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ ready: true }));
      return;
    }
    response.statusCode = 503;
    response.end(JSON.stringify({ ready: false }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    const ready = await checkRelayHealth({ url: `${base}/readyz` });
    assert.equal(ready.ok, true);
    assert.equal(ready.reason, "ready");
    const notReady = await checkRelayHealth({ url: `${base}/not-ready` });
    assert.equal(notReady.ok, false);
    assert.equal(notReady.reason, "not_ready");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  const insecure = await checkRelayHealth({ url: "http://relay.example.test/readyz" });
  assert.equal(insecure.ok, false);
  assert.equal(insecure.reason, "insecure_non_loopback");
});
