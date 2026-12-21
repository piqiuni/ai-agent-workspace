import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  GatewayControlJoinAuthorizer,
  gatewayControlSignature,
  validateGatewayControlUrl,
} from "../src/gatewayControlAuthorizer.js";
import { loadGatewayControlSecret } from "../src/controlSecret.js";

const SECRET = Buffer.from("relay-control-secret-for-tests-0123456789", "utf8");
const CREDENTIAL = Buffer.alloc(32, 0x5a);

test("gateway-control authorizer sends only an HMAC-signed credential digest", async () => {
  let receivedBody = "";
  let receivedHeaders: http.IncomingHttpHeaders = {};
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      receivedBody = Buffer.concat(chunks).toString("utf8");
      receivedHeaders = request.headers;
      const timestamp = String(request.headers["x-sovrel-relay-timestamp"] ?? "");
      const nonce = String(request.headers["x-sovrel-relay-nonce"] ?? "");
      const expected = gatewayControlSignature(SECRET, timestamp, nonce, receivedBody);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({
        allowed: request.headers["x-sovrel-relay-signature"] === expected,
      }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const authorizer = new GatewayControlJoinAuthorizer({
      url: `http://127.0.0.1:${address.port}/internal/mobile-relay/authorize`,
      sharedSecret: SECRET,
      allowInsecureLoopback: true,
      now: () => 1_800_000_000_000,
      nonce: () => "fixed_nonce_0123456789",
    });
    assert.deepEqual(
      await authorizer.authorize({
        connectionId: "connection-1",
        role: "mobile",
        routeId: "route_control_test_012345",
        credential: CREDENTIAL,
        remoteAddress: "127.0.0.1",
      }),
      { allowed: true },
    );
    assert.equal(receivedBody.includes(CREDENTIAL.toString("base64url")), false);
    assert.equal(
      JSON.parse(receivedBody).credentialSha256,
      createHash("sha256").update(CREDENTIAL).digest("hex"),
    );
    assert.equal(receivedHeaders["x-sovrel-relay-timestamp"], "1800000000000");
    assert.match(String(receivedHeaders["x-sovrel-relay-signature"]), /^[A-Za-z0-9_-]{43}$/u);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("gateway-control URL policy fails closed for insecure remote or unexpected paths", () => {
  assert.throws(() =>
    validateGatewayControlUrl(
      "http://gateway.example.test/internal/mobile-relay/authorize",
      true,
    ),
  );
  assert.throws(() =>
    validateGatewayControlUrl(
      "https://gateway.example.test/internal/mobile-relay/authorize?x=1",
      false,
    ),
  );
  assert.throws(() =>
    validateGatewayControlUrl("https://gateway.example.test/wrong", false),
  );
});

test("gateway-control secret file loader enforces the bounded shared secret", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "relay-control-secret-"));
  try {
    const file = path.join(dir, "secret");
    writeFileSync(file, `${SECRET.toString("utf8")}\n`, { mode: 0o600 });
    assert.deepEqual(loadGatewayControlSecret(file), SECRET);
    writeFileSync(file, "too-short", "utf8");
    assert.throws(() => loadGatewayControlSecret(file), /invalid secret/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
