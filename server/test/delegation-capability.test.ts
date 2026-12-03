import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "workspace-delegation-capability-"));
process.env.CODEX_HUB_DATA = temp;

const {
  DELEGATION_CAPABILITY_TTL_MS,
  initializeDelegationCapabilities,
  issueDelegationCapability,
  takeDelegationCapability,
} = await import("../src/delegationCapability.js");

initializeDelegationCapabilities();

const binding = {
  userId: "user-plan-source",
  sourceAgentId: "agent-plan-source",
  sourceHostId: "host-plan-source",
  sourceSessionId: "session-plan-source",
};

function capabilityDirectory(): string {
  return path.join(temp, "agent-capabilities");
}

test("capability files are private, short-lived and one-use", () => {
  const issued = issueDelegationCapability(binding);
  assert.equal(issued.expiresAt - issued.issuedAt, DELEGATION_CAPABILITY_TTL_MS);
  assert.equal(issued.expiresAt - issued.issuedAt, 60_000);
  assert.equal(fs.existsSync(issued.filePath), true);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(capabilityDirectory()).mode & 0o777, 0o700);
    assert.equal(fs.statSync(issued.filePath).mode & 0o777, 0o600);
  }

  const taken = takeDelegationCapability(issued.nonce);
  assert.deepEqual(taken, binding);
  assert.equal(fs.existsSync(issued.filePath), false);
  assert.equal(takeDelegationCapability(issued.nonce), null);
});

test("capability TTL rejects an expired file", () => {
  const issued = issueDelegationCapability(binding, {
    now: Date.now() - DELEGATION_CAPABILITY_TTL_MS - 1_000,
  });
  assert.equal(takeDelegationCapability(issued.nonce), null);
  assert.equal(fs.existsSync(issued.filePath), true);
  assert.deepEqual(takeDelegationCapability(issued.nonce, issued.issuedAt + 1_000), binding);
});

test("a capability from another boot is invalid", () => {
  const boot = JSON.parse(
    fs.readFileSync(path.join(capabilityDirectory(), ".boot"), "utf8"),
  ) as { bootNonce: string };
  const nonce = crypto.randomBytes(32).toString("hex");
  const filePath = path.join(capabilityDirectory(), `${nonce}.token`);
  const issuedAt = Date.now();
  fs.writeFileSync(
    filePath,
    `${JSON.stringify({
      version: 1,
      nonce,
      ...binding,
      bootNonce: "0".repeat(boot.bootNonce.length),
      issuedAt,
      expiresAt: issuedAt + DELEGATION_CAPABILITY_TTL_MS,
    })}\n`,
    { mode: 0o600 },
  );
  assert.equal(takeDelegationCapability(nonce), null);
});

test("issuance uses O_EXCL and never overwrites an outstanding nonce", () => {
  const nonce = crypto.randomBytes(32).toString("hex");
  issueDelegationCapability(binding, { nonce });
  assert.throws(
    () => issueDelegationCapability(binding, { nonce }),
    (error: unknown) => (error as NodeJS.ErrnoException).code === "EEXIST",
  );
});

test.after(async () => {
  await rm(temp, { recursive: true, force: true });
});
