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
  DELEGATION_CAPABILITY_ACL_UNVERIFIED,
  initializeDelegationCapabilities,
  issueDelegationCapability,
  reserveDelegationCapabilityIssuance,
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
  assert.equal(issued.aclUnverified, DELEGATION_CAPABILITY_ACL_UNVERIFIED);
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

test("issuance is bounded to one request per two seconds and eight per minute", () => {
  const base = 1_000_000;
  for (let index = 0; index < 8; index += 1) {
    assert.equal(reserveDelegationCapabilityIssuance(base + index * 2_000), true);
  }
  assert.equal(reserveDelegationCapabilityIssuance(base + 15_000), false);
  assert.equal(reserveDelegationCapabilityIssuance(base + 16_000), false);
  assert.equal(reserveDelegationCapabilityIssuance(base + 60_000), true);
});

function symlinkForTest(
  t: { skip(message: string): void },
  target: string,
  link: string,
  type: "file" | "junction",
): boolean {
  try {
    fs.symlinkSync(target, link, type);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES" || code === "ENOTSUP") {
      t.skip(`symlink creation is unavailable on this host (${code})`);
      return false;
    }
    throw error;
  }
}

function removeLink(link: string): void {
  try {
    fs.unlinkSync(link);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EISDIR" || code === "EPERM") {
      fs.rmdirSync(link);
      return;
    }
    throw error;
  }
}

test("initialization rejects a symlinked control marker without touching its target", (t) => {
  const directory = capabilityDirectory();
  const control = path.join(directory, ".control");
  const outside = path.join(temp, "outside-control.txt");
  fs.rmSync(control, { force: true });
  fs.writeFileSync(outside, "outside must remain unchanged\n", { mode: 0o600 });
  if (!symlinkForTest(t, outside, control, "file")) {
    fs.rmSync(outside, { force: true });
    return;
  }
  assert.throws(() => initializeDelegationCapabilities());
  assert.equal(fs.readFileSync(outside, "utf8"), "outside must remain unchanged\n");
  fs.rmSync(control, { force: true });
  fs.rmSync(outside, { force: true });
  initializeDelegationCapabilities();
});

test("initialization rejects a symlinked capability directory", (t) => {
  const directory = capabilityDirectory();
  const outside = path.join(temp, "outside-capability-directory");
  fs.rmSync(directory, { recursive: true, force: true });
  fs.mkdirSync(outside);
  if (!symlinkForTest(t, outside, directory, "junction")) {
    fs.rmSync(outside, { recursive: true, force: true });
    initializeDelegationCapabilities();
    return;
  }
  assert.throws(() => initializeDelegationCapabilities());
  assert.deepEqual(fs.readdirSync(outside), []);
  removeLink(directory);
  fs.rmSync(outside, { recursive: true, force: true });
  initializeDelegationCapabilities();
});

test("a capability token symlink is never followed", (t) => {
  const issued = issueDelegationCapability(binding);
  fs.rmSync(issued.filePath, { force: true });
  const outside = path.join(temp, "outside-capability.json");
  fs.writeFileSync(outside, "{\"doNotConsume\":true}\n", { mode: 0o600 });
  if (!symlinkForTest(t, outside, issued.filePath, "file")) {
    fs.rmSync(outside, { force: true });
    return;
  }
  assert.equal(takeDelegationCapability(issued.nonce), null);
  assert.equal(fs.existsSync(outside), true);
  assert.equal(fs.readFileSync(outside, "utf8"), "{\"doNotConsume\":true}\n");
  fs.rmSync(issued.filePath, { force: true });
  fs.rmSync(outside, { force: true });
});

test.after(async () => {
  await rm(temp, { recursive: true, force: true });
});
