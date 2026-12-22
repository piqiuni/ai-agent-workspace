import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import http from "node:http";
import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  GatewayControlJoinAuthorizer,
  gatewayControlSignature,
  validateGatewayControlUrl,
} from "../src/gatewayControlAuthorizer.js";
import {
  loadGatewayControlSecret,
  validateControlSecretFileMetadata,
  validateWindowsControlSecretAclSddl,
} from "../src/controlSecret.js";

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
    assert.equal(JSON.parse(receivedBody).keyId, "primary");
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

test("gateway-control failures are unavailable, credential denials stay invalid, and calls recover", async () => {
  const request = {
    connectionId: "connection-1",
    role: "mobile" as const,
    routeId: "route_control_test_012345",
    credential: CREDENTIAL,
    remoteAddress: "127.0.0.1",
  };
  const responses: Array<() => Promise<Response> | Response> = [
    () => new Response(JSON.stringify({ allowed: false }), { status: 503 }),
    () => new Response(JSON.stringify({ allowed: false }), { status: 429 }),
    () => new Response(JSON.stringify({ allowed: false }), { status: 401 }),
    () => new Response(JSON.stringify({ allowed: false }), { status: 200 }),
    () => new Response(JSON.stringify({ allowed: true }), { status: 200 }),
  ];
  const authorizer = new GatewayControlJoinAuthorizer({
    url: "https://gateway.example.test/internal/mobile-relay/authorize",
    sharedSecret: SECRET,
    keyId: "relay-key-a",
    fetchImpl: async () => (responses.shift()!)(),
    now: () => 1_800_000_000_000,
  });
  assert.deepEqual(await authorizer.authorize(request), {
    allowed: false,
    outcome: "unavailable",
  });
  assert.deepEqual(await authorizer.authorize(request), {
    allowed: false,
    outcome: "unavailable",
  });
  assert.deepEqual(await authorizer.authorize(request), {
    allowed: false,
    outcome: "invalid_credential",
  });
  assert.deepEqual(await authorizer.authorize(request), {
    allowed: false,
    outcome: "invalid_credential",
  });
  assert.deepEqual(await authorizer.authorize(request), { allowed: true });

  const timedOut = new GatewayControlJoinAuthorizer({
    url: "https://gateway.example.test/internal/mobile-relay/authorize",
    sharedSecret: SECRET,
    timeoutMs: 10,
    fetchImpl: (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      }),
  });
  assert.deepEqual(await timedOut.authorize(request), {
    allowed: false,
    outcome: "unavailable",
  });
});

test("only a strict 200 allowed boolean schema can be invalid_credential", async () => {
  const request = {
    connectionId: "connection-1",
    role: "mobile" as const,
    routeId: "route_control_test_012345",
    credential: CREDENTIAL,
    remoteAddress: "127.0.0.1",
  };
  const bodies = [
    JSON.stringify({}),
    JSON.stringify({ allowed: "true" }),
    JSON.stringify({ allowed: false, extra: true }),
    "{",
  ];
  const authorizer = new GatewayControlJoinAuthorizer({
    url: "https://gateway.example.test/internal/mobile-relay/authorize",
    sharedSecret: SECRET,
    fetchImpl: async () =>
      new Response(bodies.shift() ?? "{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });
  for (let index = 0; index < 4; index += 1) {
    assert.deepEqual(await authorizer.authorize(request), {
      allowed: false,
      outcome: "unavailable",
    });
  }

  const denied = new GatewayControlJoinAuthorizer({
    url: "https://gateway.example.test/internal/mobile-relay/authorize",
    sharedSecret: SECRET,
    fetchImpl: async () =>
      new Response(JSON.stringify({ allowed: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });
  assert.deepEqual(await denied.authorize(request), {
    allowed: false,
    outcome: "invalid_credential",
  });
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
    writeFileSync(file, `${SECRET.toString("utf8")}\n`);
    const protectedAcl = protectFile(file);
    if (protectedAcl) {
      assert.equal(
        validateWindowsControlSecretAclSddl(protectedAcl.sddl, protectedAcl.userSid),
        true,
        protectedAcl.sddl,
      );
    }
    assert.deepEqual(loadGatewayControlSecret(file), SECRET);
    writeFileSync(file, "too-short", "utf8");
    protectFile(file);
    assert.throws(() => loadGatewayControlSecret(file), /invalid secret/u);

    if (process.platform !== "win32") {
      const unsafe = path.join(dir, "unsafe");
      writeFileSync(unsafe, SECRET, "utf8");
      chmodSync(unsafe, 0o640);
      assert.throws(() => loadGatewayControlSecret(unsafe), /invalid secret/u);
      const link = path.join(dir, "link");
      symlinkSync(file, link);
      assert.throws(() => loadGatewayControlSecret(link), /invalid secret/u);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("control secret file validation enforces Unix ownership/mode and Windows ACLs", () => {
  const metadata = {
    platform: "linux" as const,
    isSymbolicLink: false,
    isFile: true,
    size: 40,
    mode: 0o100600,
    uid: 1000,
    expectedUid: 1000,
  };
  assert.equal(validateControlSecretFileMetadata(metadata), true);
  assert.equal(validateControlSecretFileMetadata({ ...metadata, mode: 0o100640 }), false);
  assert.equal(validateControlSecretFileMetadata({ ...metadata, mode: 0o104600 }), false);
  assert.equal(validateControlSecretFileMetadata({ ...metadata, mode: 0o102600 }), false);
  assert.equal(validateControlSecretFileMetadata({ ...metadata, mode: 0o101600 }), false);
  assert.equal(validateControlSecretFileMetadata({ ...metadata, uid: 1001 }), false);

  const sid = "S-1-5-21-1-2-3-1000";
  const valid = `O:${sid}G:SYD:PAI(A;;FA;;;${sid})(A;;FA;;;SY)`;
  assert.equal(validateWindowsControlSecretAclSddl(valid, sid), true);
  assert.equal(validateWindowsControlSecretAclSddl(valid.replace("D:PAI", "D:AI"), sid), false);
  assert.equal(
    validateWindowsControlSecretAclSddl(`${valid}(A;;FR;;;WD)`, sid),
    false,
  );
  const localAdminSid = "S-1-5-21-1-2-3-500";
  const localAdminSddl =
    "O:LAG:SYD:PAI(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;LA)";
  assert.equal(validateWindowsControlSecretAclSddl(localAdminSddl, localAdminSid), true);
  assert.equal(validateWindowsControlSecretAclSddl(localAdminSddl, sid), false);
});

function protectFile(
  file: string,
): { readonly sddl: string; readonly userSid: string } | null {
  if (process.platform !== "win32") {
    chmodSync(file, 0o600);
    return null;
  }
  const script =
    "$ErrorActionPreference='Stop';" +
    "$p=$env:SOVREL_TEST_SECRET_PATH;" +
    "$acl=Get-Acl -LiteralPath $p;" +
    "$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value;" +
    "$sddl=\"O:$sid\" + 'G:SYD:PAI(A;OICI;FA;;;' + $sid + ')(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)';" +
    "$acl.SetSecurityDescriptorSddlForm($sddl);" +
    "Set-Acl -LiteralPath $p -AclObject $acl;" +
    "$final=Get-Acl -LiteralPath $p;" +
    "[Console]::Out.Write((@{sddl=$final.Sddl;userSid=$sid}|ConvertTo-Json -Compress))";
  const output = execFileSync(
    "pwsh",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    {
    env: { ...process.env, SOVREL_TEST_SECRET_PATH: file },
      encoding: "utf8",
      windowsHide: true,
    },
  );
  return JSON.parse(output) as { readonly sddl: string; readonly userSid: string };
}
