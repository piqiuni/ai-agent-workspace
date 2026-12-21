import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import express from "express";

import {
  RELAY_CONTROL_HEADERS,
  canonicalRelayControlBody,
  createMobileRelayControlRouter,
  relayControlSignature,
} from "../src/mobile/relay/controlAuth.js";
import { gatewayControlSignature } from "../../relay/src/gatewayControlAuthorizer.js";

const SECRET = Buffer.from("relay-control-shared-secret-test-0123456789", "utf8");
const ROUTE_ID = "route_control_server_012345";
const CREDENTIAL = Buffer.alloc(32, 0x33);
const NOW = 1_800_000_000_000;

test("Relay control-plane signature vectors match between Gateway and Relay packages", () => {
  const body = canonicalRelayControlBody({
    v: 1,
    keyId: "primary",
    connectionId: "connection-1",
    role: "mobile",
    routeId: ROUTE_ID,
    credentialSha256: createHash("sha256").update(CREDENTIAL).digest("hex"),
    remoteAddress: null,
  });
  assert.equal(
    relayControlSignature(SECRET, String(NOW), "fixed_nonce_0123456789", body),
    gatewayControlSignature(SECRET, String(NOW), "fixed_nonce_0123456789", body),
  );
});

test("authenticated Gateway control endpoint authorizes once and rejects replay or tamper", async () => {
  const seen: unknown[] = [];
  const app = express();
  app.use(express.json({ limit: "8kb" }));
  app.use(
    "/internal/mobile-relay",
    createMobileRelayControlRouter({
      secret: SECRET,
      now: () => NOW,
      authorize: (request) => {
        seen.push(request);
        return { allowed: request.role === "mobile" && request.routeId === ROUTE_ID };
      },
    }),
  );
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}/internal/mobile-relay/authorize`;
    const body = canonicalRelayControlBody({
      v: 1,
      keyId: "primary",
      connectionId: "connection-1",
      role: "mobile",
      routeId: ROUTE_ID,
      credentialSha256: createHash("sha256").update(CREDENTIAL).digest("hex"),
      remoteAddress: "127.0.0.1",
    });
    const signedHeaders = {
      "content-type": "application/json",
      [RELAY_CONTROL_HEADERS.timestamp]: String(NOW),
      [RELAY_CONTROL_HEADERS.nonce]: "fixed_nonce_0123456789",
      [RELAY_CONTROL_HEADERS.signature]: relayControlSignature(
        SECRET,
        String(NOW),
        "fixed_nonce_0123456789",
        body,
      ),
    };
    const first = await fetch(url, { method: "POST", headers: signedHeaders, body });
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { allowed: true });
    assert.equal(seen.length, 1);

    const replay = await fetch(url, { method: "POST", headers: signedHeaders, body });
    assert.equal(replay.status, 403);
    assert.deepEqual(await replay.json(), {
      allowed: false,
      error: "relay_control_replay",
    });

    const tampered = await fetch(url, {
      method: "POST",
      headers: { ...signedHeaders, [RELAY_CONTROL_HEADERS.nonce]: "another_nonce_0123456" },
      body,
    });
    assert.equal(tampered.status, 401);
    assert.deepEqual(await tampered.json(), {
      allowed: false,
      error: "relay_control_unauthorized",
    });

    const stale = await fetch(url, {
      method: "POST",
      headers: {
        ...signedHeaders,
        [RELAY_CONTROL_HEADERS.timestamp]: String(NOW - 31_000),
      },
      body,
    });
    assert.equal(stale.status, 401);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Gateway control endpoint fails closed when no shared secret is configured", async () => {
  const app = express();
  app.use(express.json());
  app.use(
    "/internal/mobile-relay",
    createMobileRelayControlRouter({
      secret: null,
      authorize: () => ({ allowed: true }),
    }),
  );
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const response = await fetch(
      `http://127.0.0.1:${address.port}/internal/mobile-relay/authorize`,
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
    );
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      allowed: false,
      error: "relay_control_unavailable",
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("control endpoint rejects oversized and unauthenticated traffic before global parsing", async () => {
  let globalParserReached = 0;
  const app = express();
  app.use(
    "/internal/mobile-relay",
    createMobileRelayControlRouter({
      secret: SECRET,
      now: () => NOW,
      authorize: () => ({ allowed: true }),
      rateLimit: {
        windowMs: 60_000,
        maxRequests: 2,
        invalidMaxAttempts: 2,
        maxKeys: 16,
      },
    }),
  );
  app.use((_req, _res, next) => {
    globalParserReached += 1;
    next();
  });
  app.use(express.json({ limit: "8mb" }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}/internal/mobile-relay/authorize`;
    const oversized = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ padding: "x".repeat(1_100) }),
    });
    assert.equal(oversized.status, 413);
    assert.deepEqual(await oversized.json(), {
      allowed: false,
      error: "relay_control_payload_too_large",
    });

    const unauthenticated = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(unauthenticated.status, 401);
    const rateLimited = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(rateLimited.status, 429);
    assert.equal(rateLimited.headers.get("retry-after"), "60");
    assert.deepEqual(await rateLimited.json(), {
      allowed: false,
      error: "relay_control_abuse_rate_limited",
    });
    const valid = signedRequest("relay-valid", "valid_nonce_0123456789", NOW);
    const allowed = await fetch(url, {
      method: "POST",
      headers: valid.headers,
      body: valid.body,
    });
    assert.equal(allowed.status, 200);
    assert.deepEqual(await allowed.json(), { allowed: true });
    assert.equal(globalParserReached, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("authenticated quota is keyed by signed Relay key identity rather than proxy IP", async () => {
  const app = express();
  app.use(
    "/internal/mobile-relay",
    createMobileRelayControlRouter({
      secret: SECRET,
      now: () => NOW,
      authorize: () => ({ allowed: true }),
      rateLimit: {
        windowMs: 60_000,
        maxRequests: 1,
        invalidMaxAttempts: 10,
        maxKeys: 16,
      },
    }),
  );
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}/internal/mobile-relay/authorize`;
    const first = signedRequest("relay-a", "relay_a_nonce_012345", NOW);
    const firstResponse = await fetch(url, {
      method: "POST",
      headers: first.headers,
      body: first.body,
    });
    assert.equal(firstResponse.status, 200);

    const second = signedRequest("relay-a", "relay_a_nonce_678901", NOW);
    const limited = await fetch(url, {
      method: "POST",
      headers: second.headers,
      body: second.body,
    });
    assert.equal(limited.status, 429);
    assert.deepEqual(await limited.json(), {
      allowed: false,
      error: "relay_control_rate_limited",
    });

    const otherRelay = signedRequest("relay-b", "relay_b_nonce_012345", NOW);
    const otherResponse = await fetch(url, {
      method: "POST",
      headers: otherRelay.headers,
      body: otherRelay.body,
    });
    assert.equal(otherResponse.status, 200);
    assert.deepEqual(await otherResponse.json(), { allowed: true });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function signedRequest(keyId: string, nonce: string, timestamp: number) {
  const body = canonicalRelayControlBody({
    v: 1,
    keyId,
    connectionId: `connection-${keyId}`,
    role: "mobile",
    routeId: ROUTE_ID,
    credentialSha256: createHash("sha256").update(CREDENTIAL).digest("hex"),
    remoteAddress: "127.0.0.1",
  });
  return {
    body,
    headers: {
      "content-type": "application/json",
      [RELAY_CONTROL_HEADERS.timestamp]: String(timestamp),
      [RELAY_CONTROL_HEADERS.nonce]: nonce,
      [RELAY_CONTROL_HEADERS.signature]: relayControlSignature(
        SECRET,
        String(timestamp),
        nonce,
        body,
      ),
    },
  };
}
