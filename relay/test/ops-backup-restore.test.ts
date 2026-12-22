import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { PublicRelayControlPlane } from "../src/control/controlPlane.js";
import { PublicRelayError } from "../src/control/validation.js";
import {
  backupPublicRelayState,
  restorePublicRelayState,
  rotatePublicRelayPushKey,
  validatePublicRelayDeployment,
} from "../src/ops/adminOperations.js";
import {
  BackupError,
  readPublicRelayBackupFile,
} from "../src/ops/backup.js";
import { PublicKeyRotationError } from "../src/ops/keyRotation.js";
import { runPublicAdminCli } from "../src/ops/publicAdmin.js";
import { readPublicRelayStateFile, writePublicRelayStateFile, PublicStateStoreError } from "../src/ops/stateStore.js";
import { writeProtectedTestFile } from "./testFilePermissions.js";

const NOW = 10_000_000;
const METADATA_KEY = Buffer.alloc(32, 1);
const PUSH_KEY = Buffer.alloc(32, 2);
const NEW_PUSH_KEY = Buffer.alloc(32, 3);
const PUSH_TOKEN = "push-token-ops-416-0123456789abcdef";

interface Fixture {
  readonly dir: string;
  readonly config: string;
  readonly metadataKey: string;
  readonly pushKey: string;
  readonly state: string;
}

function fixture(): Fixture {
  const dir = mkdtempSync(path.join(tmpdir(), "relay-ops-backup-"));
  return {
    dir,
    config: path.join(dir, "public-relay.json"),
    metadataKey: path.join(dir, "metadata.key"),
    pushKey: path.join(dir, "push.key"),
    state: path.join(dir, "state.json"),
  };
}

function writeConfig(
  paths: Fixture,
  options: { readonly pushKeyFile?: string; readonly stateFile?: string } = {},
): void {
  writeProtectedTestFile(paths.metadataKey, METADATA_KEY.toString("base64"));
  const pushKeyFile = options.pushKeyFile ?? paths.pushKey;
  if (options.pushKeyFile === undefined) {
    writeProtectedTestFile(pushKeyFile, PUSH_KEY.toString("base64"));
  }
  writeFileSync(
    paths.config,
    JSON.stringify({
      schemaVersion: 1,
      dataPlane: {
        host: "127.0.0.1",
        port: 8787,
        tls: null,
        allowInsecureLoopback: true,
      },
      controlPlane: {
        host: "127.0.0.1",
        port: 8788,
        tls: null,
        allowInsecureLoopback: true,
      },
      security: {
        metadataHmacKeyFile: paths.metadataKey,
        pushEncryptionKeyFile: pushKeyFile,
        opsAdminTokenSha256: "b".repeat(64),
      },
      stateFile: options.stateFile ?? paths.state,
      push: { mode: "management-only" },
      logging: { level: "info" },
    }),
    "utf8",
  );
}

function seedState(paths: Fixture): {
  readonly accountId: string;
  readonly routeId: string;
  readonly usedToken: string;
  readonly revokedToken: string;
  readonly activeToken: string;
} {
  const controlPlane = new PublicRelayControlPlane({
    now: () => NOW,
    metadataHmacKey: METADATA_KEY,
    pushEncryptionKey: PUSH_KEY,
  });
  const { account } = controlPlane.createAccount({ displayName: "Tenant One" });
  const gateway = controlPlane.registerDevice(account.accountId, {
    kind: "gateway",
    displayName: "Gateway One",
  });
  const mobile = controlPlane.registerDevice(account.accountId, {
    kind: "mobile",
    displayName: "Mobile One",
  });
  const route = controlPlane.registerRoute(account.accountId, {
    gatewayDeviceId: gateway.deviceId,
    mobileDeviceId: mobile.deviceId,
    label: "ops-test",
  });
  const used = controlPlane.issueJoinCredential(account.accountId, route.routeId, "gateway");
  const revoked = controlPlane.issueJoinCredential(account.accountId, route.routeId, "gateway");
  const active = controlPlane.issueJoinCredential(account.accountId, route.routeId, "mobile");
  assert.deepEqual(
    controlPlane.authorizeJoin({
      connectionId: "connection-1",
      role: "gateway",
      routeId: route.routeId,
      credential: Buffer.from(used.token),
      remoteAddress: "127.0.0.1",
    }),
    { allowed: true },
  );
  controlPlane.revokeCredential(account.accountId, revoked.credentialId);
  controlPlane.registerPushCredential(account.accountId, {
    deviceId: mobile.deviceId,
    routeId: route.routeId,
    platform: "ios",
    token: PUSH_TOKEN,
  });
  writePublicRelayStateFile(paths.state, controlPlane.exportState());
  return {
    accountId: account.accountId,
    routeId: route.routeId,
    usedToken: used.token,
    revokedToken: revoked.token,
    activeToken: active.token,
  };
}

function expectBackupError(fn: () => unknown, code: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(
      error instanceof BackupError,
      error instanceof Error ? `${error.name}:${error.message}` : "expected BackupError",
    );
    assert.equal(error.code, code);
    return true;
  });
}

test("backup/restore roundtrip preserves single-use, revocation and push decryption", () => {
  const paths = fixture();
  try {
    writeConfig(paths);
    const seeded = seedState(paths);
    const backupFile = path.join(paths.dir, "backup.json");
    const target = path.join(paths.dir, "restored-state.json");
    const summary = backupPublicRelayState(paths.config, backupFile, { now: () => NOW + 100 });
    assert.deepEqual(summary.counts, {
      accounts: 1,
      devices: 2,
      routes: 1,
      credentials: 3,
      pushCredentials: 1,
      audit: summary.counts.audit,
      accessMetadata: 1,
    });
    const backupText = readFileSync(backupFile, "utf8");
    assert.equal(backupText.includes(seeded.usedToken), false);
    assert.equal(backupText.includes(seeded.revokedToken), false);
    assert.equal(backupText.includes(seeded.activeToken), false);
    assert.equal(backupText.includes(PUSH_TOKEN), false);

    const restored = restorePublicRelayState(paths.config, backupFile, target, {
      now: () => NOW,
    });
    assert.equal(restored.replaced, false);
    const snapshot = readPublicRelayStateFile(target);
    const controlPlane = new PublicRelayControlPlane({
      now: () => NOW,
      metadataHmacKey: METADATA_KEY,
      pushEncryptionKey: PUSH_KEY,
      state: snapshot,
    });
    const mobileDevice = snapshot.devices.find((device) => device.kind === "mobile");
    assert.ok(mobileDevice);
    assert.deepEqual(
      controlPlane.resolvePushCredential(seeded.accountId, mobileDevice.deviceId, "ios"),
      { token: PUSH_TOKEN, routeId: seeded.routeId, revision: 1 },
    );
    const usedDecision = controlPlane.authorizeJoin({
      connectionId: "used",
      role: "gateway",
      routeId: seeded.routeId,
      credential: Buffer.from(seeded.usedToken),
      remoteAddress: "127.0.0.1",
    });
    assert.equal(usedDecision.allowed, false);
    assert.equal(usedDecision.reason, "credential_reused");
    const revokedDecision = controlPlane.authorizeJoin({
      connectionId: "revoked",
      role: "gateway",
      routeId: seeded.routeId,
      credential: Buffer.from(seeded.revokedToken),
      remoteAddress: "127.0.0.1",
    });
    assert.equal(revokedDecision.allowed, false);
    assert.equal(revokedDecision.reason, "credential_revoked");
    const firstActive = controlPlane.authorizeJoin({
      connectionId: "active-1",
      role: "mobile",
      routeId: seeded.routeId,
      credential: Buffer.from(seeded.activeToken),
      remoteAddress: "127.0.0.1",
    });
    assert.equal(firstActive.allowed, true);
    const secondActive = controlPlane.authorizeJoin({
      connectionId: "active-2",
      role: "mobile",
      routeId: seeded.routeId,
      credential: Buffer.from(seeded.activeToken),
      remoteAddress: "127.0.0.1",
    });
    assert.equal(secondActive.allowed, false);
    assert.equal(secondActive.reason, "credential_reused");

    let stdout = "";
    let stderr = "";
    const runtime = {
      stdout: (text: string) => {
        stdout += text;
      },
      stderr: (text: string) => {
        stderr += text;
      },
      now: () => NOW,
    };
    const cliBackup = path.join(paths.dir, "cli-backup.json");
    const cliTarget = path.join(paths.dir, "cli-target.json");
    assert.equal(
      runPublicAdminCli(
        ["backup", "--config", paths.config, "--output", cliBackup],
        runtime,
      ).exitCode,
      0,
    );
    assert.equal(stdout.includes(paths.dir), false);
    assert.equal(stdout.includes(seeded.usedToken), false);
    assert.equal(stdout.includes(PUSH_TOKEN), false);
    const cliBackupBefore = readFileSync(cliBackup);
    stdout = "";
    stderr = "";
    assert.equal(
      runPublicAdminCli(
        ["backup", "--config", paths.config, "--output", cliBackup],
        runtime,
      ).exitCode,
      1,
    );
    assert.equal(stderr.includes(paths.dir), false);
    assert.deepEqual(readFileSync(cliBackup), cliBackupBefore);

    stdout = "";
    stderr = "";
    assert.equal(
      runPublicAdminCli(
        [
          "restore",
          "--config",
          paths.config,
          "--backup",
          cliBackup,
          "--target",
          cliTarget,
        ],
        runtime,
      ).exitCode,
      0,
    );
    const cliTargetBefore = readFileSync(cliTarget);
    assert.equal(
      runPublicAdminCli(
        [
          "restore",
          "--config",
          paths.config,
          "--backup",
          cliBackup,
          "--target",
          cliTarget,
        ],
        runtime,
      ).exitCode,
      1,
    );
    assert.deepEqual(readFileSync(cliTarget), cliTargetBefore);
    assert.equal(
      runPublicAdminCli(
        [
          "restore",
          "--config",
          paths.config,
          "--backup",
          cliBackup,
          "--target",
          cliTarget,
          "--replace",
        ],
        runtime,
      ).exitCode,
      0,
    );
  } finally {
    rmSync(paths.dir, { recursive: true, force: true });
  }
});

test("backup verification rejects tampering, wrong keys and corrupt snapshots without overwriting", () => {
  const paths = fixture();
  try {
    writeConfig(paths);
    const seeded = seedState(paths);
    const backupFile = path.join(paths.dir, "backup.json");
    backupPublicRelayState(paths.config, backupFile, { now: () => NOW });
    const original = JSON.parse(readFileSync(backupFile, "utf8")) as Record<string, unknown>;
    const clone = (): Record<string, any> => JSON.parse(JSON.stringify(original));

    const tampered = clone();
    tampered.snapshot.accounts[0].displayName = "Tampered";
    const tamperedFile = path.join(paths.dir, "tampered.json");
    writeFileSync(tamperedFile, JSON.stringify(tampered), "utf8");
    expectBackupError(
      () => readPublicRelayBackupFile(tamperedFile, { rootKey: METADATA_KEY }),
      "backup_integrity_mismatch",
    );

    const badMac = clone();
    badMac.hmacSha256 = "0".repeat(64);
    const badMacFile = path.join(paths.dir, "bad-mac.json");
    writeFileSync(badMacFile, JSON.stringify(badMac), "utf8");
    expectBackupError(
      () => readPublicRelayBackupFile(badMacFile, { rootKey: METADATA_KEY }),
      "backup_integrity_mismatch",
    );

    expectBackupError(
      () => readPublicRelayBackupFile(backupFile, { rootKey: Buffer.alloc(32, 9) }),
      "backup_integrity_mismatch",
    );

    const corruptSnapshot = clone();
    corruptSnapshot.snapshot.accounts[0].displayName = "";
    const corruptSnapshotFile = path.join(paths.dir, "corrupt-snapshot.json");
    writeFileSync(corruptSnapshotFile, JSON.stringify(corruptSnapshot), "utf8");
    expectBackupError(
      () => readPublicRelayBackupFile(corruptSnapshotFile, { rootKey: METADATA_KEY }),
      "backup_snapshot_invalid",
    );

    const invalidJson = path.join(paths.dir, "invalid.json");
    writeFileSync(invalidJson, "{not-json", "utf8");
    expectBackupError(
      () => readPublicRelayBackupFile(invalidJson, { rootKey: METADATA_KEY }),
      "backup_invalid_json",
    );
    const invalidUtf8 = path.join(paths.dir, "invalid-utf8.json");
    writeFileSync(invalidUtf8, Buffer.from([0xff, 0xfe, 0xfd]));
    expectBackupError(
      () => readPublicRelayBackupFile(invalidUtf8, { rootKey: METADATA_KEY }),
      "backup_invalid_json",
    );

    const protectedTarget = path.join(paths.dir, "protected-state.json");
    copyFileSync(paths.state, protectedTarget);
    const before = readFileSync(protectedTarget);
    const wrongPushKey = path.join(paths.dir, "wrong-push.key");
    writeProtectedTestFile(wrongPushKey, Buffer.alloc(32, 8).toString("base64"));
    writeConfig(paths, { pushKeyFile: wrongPushKey });
    expectBackupError(
      () =>
        restorePublicRelayState(paths.config, backupFile, protectedTarget, {
          replace: true,
          now: () => NOW,
        }),
      "backup_restore_failed",
    );
    assert.deepEqual(readFileSync(protectedTarget), before);

    writeConfig(paths);
    expectBackupError(
      () =>
        restorePublicRelayState(paths.config, tamperedFile, protectedTarget, {
          replace: true,
          now: () => NOW,
        }),
      "backup_integrity_mismatch",
    );
    assert.deepEqual(readFileSync(protectedTarget), before);
    assert.equal(before.includes(Buffer.from(seeded.usedToken)), false);
  } finally {
    rmSync(paths.dir, { recursive: true, force: true });
  }
});

test("push key rotation and fail-closed state loading protect existing state", () => {
  const paths = fixture();
  try {
    writeConfig(paths);
    const seeded = seedState(paths);
    const newKeyFile = path.join(paths.dir, "new-push.key");
    writeProtectedTestFile(newKeyFile, NEW_PUSH_KEY.toString("base64"));
    const oldKeyFile = path.join(paths.dir, "old-push.key");
    writeProtectedTestFile(oldKeyFile, PUSH_KEY.toString("base64"));
    const wrongOldKeyFile = path.join(paths.dir, "wrong-old.key");
    writeProtectedTestFile(wrongOldKeyFile, Buffer.alloc(32, 9).toString("base64"));
    let stdout = "";
    let stderr = "";
    const runtime = {
      stdout: (text: string) => {
        stdout += text;
      },
      stderr: (text: string) => {
        stderr += text;
      },
      now: () => NOW,
    };
    const originalState = readFileSync(paths.state);

    assert.equal(
      runPublicAdminCli(
        [
          "rotate-push-key",
          "--config",
          paths.config,
          "--old-key-file",
          oldKeyFile,
          "--new-key-file",
          newKeyFile,
        ],
        runtime,
      ).exitCode,
      1,
    );
    assert.deepEqual(readFileSync(paths.state), originalState);

    stdout = "";
    stderr = "";
    assert.equal(
      runPublicAdminCli(
        [
          "rotate-push-key",
          "--config",
          paths.config,
          "--old-key-file",
          wrongOldKeyFile,
          "--new-key-file",
          newKeyFile,
          "--replace",
        ],
        runtime,
      ).exitCode,
      1,
    );
    assert.deepEqual(readFileSync(paths.state), originalState);

    stdout = "";
    stderr = "";
    const rotateResult = runPublicAdminCli(
      [
        "rotate-push-key",
        "--config",
        paths.config,
        "--old-key-file",
        oldKeyFile,
        "--new-key-file",
        newKeyFile,
        "--replace",
      ],
      runtime,
    );
    assert.equal(rotateResult.exitCode, 0);
    assert.equal(stderr, "");
    assert.equal(JSON.parse(stdout).result.rotatedPushCredentials, 1);
    assert.equal(stdout.includes(paths.dir), false);
    assert.equal(stdout.includes(PUSH_TOKEN), false);
    assert.equal(stdout.includes(NEW_PUSH_KEY.toString("base64")), false);
    const rotatedSnapshot = readPublicRelayStateFile(paths.state);
    const withNewKey = new PublicRelayControlPlane({
      now: () => NOW,
      metadataHmacKey: METADATA_KEY,
      pushEncryptionKey: NEW_PUSH_KEY,
      state: rotatedSnapshot,
    });
    const rotatedMobile = rotatedSnapshot.devices.find((device) => device.kind === "mobile");
    assert.ok(rotatedMobile);
    assert.equal(
      withNewKey.resolvePushCredential(seeded.accountId, rotatedMobile.deviceId, "ios")?.token,
      PUSH_TOKEN,
    );
    assert.throws(
      () =>
        new PublicRelayControlPlane({
          now: () => NOW,
          metadataHmacKey: METADATA_KEY,
          pushEncryptionKey: PUSH_KEY,
          state: rotatedSnapshot,
        }),
      (error: unknown) => error instanceof PublicRelayError && error.code === "state_invalid",
    );

    assert.throws(
      () => rotatePublicRelayPushKey(paths.config, oldKeyFile, oldKeyFile, { replace: true }),
      (error: unknown) =>
        error instanceof PublicKeyRotationError && error.code === "key_unchanged",
    );

    writeConfig(paths, { pushKeyFile: newKeyFile });
    const summary = validatePublicRelayDeployment(paths.config, { now: () => NOW });
    assert.equal(summary.state.persistent, true);
    writeConfig(paths);
    assert.throws(
      () => validatePublicRelayDeployment(paths.config, { now: () => NOW }),
      (error: unknown) => error instanceof PublicRelayError && error.code === "state_invalid",
    );

    const samePathState = readFileSync(paths.state);
    expectBackupError(() => backupPublicRelayState(paths.config, paths.state), "invalid_path");
    assert.deepEqual(readFileSync(paths.state), samePathState);

    const absentState = path.join(paths.dir, "absent-state.json");
    const missingTarget = path.join(paths.dir, "absent-backup.json");
    writeConfig(paths, { stateFile: absentState });
    assert.throws(
      () => backupPublicRelayState(paths.config, missingTarget),
      (error: unknown) =>
        error instanceof PublicStateStoreError && error.code === "state_file_missing",
    );
    assert.equal(existsSync(missingTarget), false);
  } finally {
    rmSync(paths.dir, { recursive: true, force: true });
  }
});

test("corrupt state and unsafe backup paths fail closed without modifying inputs", () => {
  const paths = fixture();
  try {
    writeConfig(paths);
    writeFileSync(paths.state, "{corrupt-state", "utf8");
    const backupFile = path.join(paths.dir, "must-not-exist.json");
    assert.throws(
      () => backupPublicRelayState(paths.config, backupFile),
      (error: unknown) =>
        error instanceof PublicStateStoreError && error.code === "state_invalid",
    );
    assert.equal(existsSync(backupFile), false);

    seedState(paths);
    const validBackup = path.join(paths.dir, "valid.json");
    backupPublicRelayState(paths.config, validBackup, { now: () => NOW });
    const stateLink = path.join(paths.dir, "state-link.json");
    try {
      symlinkSync(paths.state, stateLink);
      assert.throws(
        () => readPublicRelayStateFile(stateLink),
        (error: unknown) =>
          error instanceof PublicStateStoreError && error.code === "invalid_path",
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    }
    assert.throws(
      () =>
        restorePublicRelayState(paths.config, validBackup, validBackup, {
          replace: true,
          now: () => NOW,
        }),
      (error: unknown) => error instanceof BackupError && error.code === "invalid_path",
    );
    assert.equal(readFileSync(validBackup, "utf8").includes('"schemaVersion":1'), true);
  } finally {
    rmSync(paths.dir, { recursive: true, force: true });
  }
});
