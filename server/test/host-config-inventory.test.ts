import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import crypto from "node:crypto";
import { PROVIDER_IDS } from "../src/contracts.js";
import type { HostConfig, HostRow } from "../src/db.js";
import {
  inventoryHostConfig,
  type HostConfigInventoryRuntime,
} from "../src/hostConfigInventory.js";

const USER_ID = "inventory-user";

function hostFixture(config: HostConfig, updatedAt = 1_000): HostRow {
  return {
    id: "inventory-host",
    userId: USER_ID,
    config,
    createdAt: 1,
    updatedAt,
  };
}

function remoteResult(stdout: string, code = 0, timedOut = false) {
  return {
    ok: code === 0 && !timedOut,
    stdout,
    stderr: "",
    code,
    timedOut,
  };
}

test("config inventory is passive by default", async () => {
  const calls: string[] = [];
  const runtime: HostConfigInventoryRuntime = {
    now: 5_000,
    runRemoteAsync: async (_config, command) => {
      calls.push(command.join(" "));
      return remoteResult("directory\n");
    },
  };
  const inventory = await inventoryHostConfig(
    USER_ID,
    hostFixture({
      name: "ssh fixture",
      kind: "ssh",
      sshTarget: "fixture.invalid",
      sshKeyPath: "/fixture/id_ed25519",
      codexHome: "/fixture/.codex",
      codexBin: "/fixture/bin/codex",
      enabled: true,
    }),
    { runtime },
  );

  assert.equal(inventory.validate, false);
  assert.equal(inventory.configRevision, 1_000);
  assert.equal(inventory.generatedAt, 5_000);
  assert.equal(calls.length, 0);

  const paths = new Map(inventory.pathReferences.map((entry) => [entry.field, entry]));
  assert.equal(paths.get("sshKeyPath")?.state, "not_checked");
  assert.equal(paths.get("codexHome")?.state, "not_checked");
  assert.equal(paths.get("codexBin")?.state, "not_checked");
  assert.equal(paths.get("sshKnownHostsPath")?.state, "unset");
  assert.equal(paths.get("claudeHome")?.state, "unset");

  assert.equal(inventory.providerProbes.length, PROVIDER_IDS.length);
  assert.equal(inventory.providerProbes.every((entry) => entry.cached === false), true);
  assert.deepEqual(inventory.unknownFields, []);
});

test("config inventory classifies fields and reports unknown keys", async () => {
  const config: HostConfig = {
    name: "classified fixture",
    kind: "ssh",
    sshTarget: "fixture.invalid",
    sshKeyPath: "/fixture/key",
    sshKnownHostsPath: "/fixture/known_hosts",
    codexSshTransport: "managed-websocket",
    codexHome: "/fixture/.codex",
    providers: ["codex"],
    enabled: false,
  };
  (config as HostConfig & Record<string, unknown>).legacyToken = "redacted-fixture";

  const inventory = await inventoryHostConfig(USER_ID, hostFixture(config));
  const classes = new Map(inventory.fields.map((field) => [field.field, field.class]));

  assert.equal(classes.get("name"), "local-only");
  assert.equal(classes.get("kind"), "local-only");
  assert.equal(classes.get("providers"), "syncable");
  assert.equal(classes.get("codexSshTransport"), "syncable");
  assert.equal(classes.get("codexHome"), "reference");
  assert.equal(classes.get("sshTarget"), "reference");
  assert.equal(classes.get("sshKeyPath"), "authorization");
  assert.equal(classes.get("sshKnownHostsPath"), "authorization");
  assert.equal(classes.get("enabled"), "local-only");

  assert.deepEqual(inventory.unknownFields, [
    { field: "legacyToken", valueType: "string" },
  ]);
  assert.equal(inventory.fields.some((field) => field.field === "legacyToken"), false);
});

test("validate=1 checks local metadata without reading file contents", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-inventory-"));
  const binary = path.join(dir, `codex-${crypto.randomUUID()}`);
  fs.writeFileSync(binary, "fixture\n");
  try {
    const inventory = await inventoryHostConfig(
      USER_ID,
      hostFixture({
        name: "local fixture",
        kind: "local",
        codexHome: dir,
        codexBin: binary,
        claudeBin: path.join(dir, "missing-claude"),
        enabled: true,
      }),
      { validate: true },
    );
    const paths = new Map(inventory.pathReferences.map((entry) => [entry.field, entry]));
    assert.equal(paths.get("codexHome")?.state, "resolves");
    assert.equal(paths.get("codexHome")?.kind, "directory");
    assert.equal(paths.get("codexBin")?.state, "resolves");
    assert.equal(paths.get("codexBin")?.kind, "file");
    assert.equal(paths.get("claudeBin")?.state, "missing");
    assert.equal(paths.get("claudeHome")?.state, "unset");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("validate=1 checks SSH host paths in one bounded command", async () => {
  const commands: string[][] = [];
  const runtime: HostConfigInventoryRuntime = {
    runRemoteAsync: async (_config, command) => {
      commands.push(command);
      const targets = command.slice(4);
      return remoteResult(
        `${targets
          .map((target) => (target === "/fixture/missing" ? "missing" : "directory"))
          .join("\n")}\n`,
      );
    },
  };
  const inventory = await inventoryHostConfig(
    USER_ID,
    hostFixture({
      name: "ssh validate fixture",
      kind: "ssh",
      sshTarget: "fixture.invalid",
      codexHome: "/fixture/.codex",
      claudeHome: "/fixture/missing",
      enabled: true,
    }),
    { validate: true, runtime },
  );
  const paths = new Map(inventory.pathReferences.map((entry) => [entry.field, entry]));
  assert.equal(paths.get("codexHome")?.state, "resolves");
  assert.equal(paths.get("codexHome")?.kind, "directory");
  assert.equal(paths.get("claudeHome")?.state, "missing");
  // One bounded SSH command checks every remote path in the inventory.
  assert.equal(commands.length, 1);
  assert.equal(commands[0][0], "sh");
  assert.equal(commands[0][1], "-c");
  assert.equal(commands[0][3], "sh");
  assert.deepEqual(commands[0].slice(4), ["/fixture/.codex", "/fixture/missing"]);
});

test("validate=1 does not touch a disabled host", async () => {
  const calls: string[] = [];
  const inventory = await inventoryHostConfig(
    USER_ID,
    hostFixture({
      name: "disabled fixture",
      kind: "ssh",
      sshTarget: "fixture.invalid",
      codexHome: "/fixture/.codex",
      sshKeyPath: "/fixture/key",
      enabled: false,
    }),
    {
      validate: true,
      runtime: {
        runRemoteAsync: async (_config, command) => {
          calls.push(command.join(" "));
          return remoteResult("directory\n");
        },
      },
    },
  );
  assert.equal(calls.length, 0);
  const paths = new Map(inventory.pathReferences.map((entry) => [entry.field, entry]));
  assert.equal(paths.get("codexHome")?.state, "disabled");
  assert.equal(paths.get("sshKeyPath")?.state, "disabled");
});

test("config inventory reports only cached Provider probes", async () => {
  const inventory = await inventoryHostConfig(
    USER_ID,
    hostFixture({ name: "probe fixture", kind: "local", enabled: true }),
    {
      runtime: {
        now: 10_000,
        cachedProbe: (_userId, _hostId, provider, now) =>
          provider === "codex"
            ? {
                provider,
                availability: "available",
                version: "0.1.20",
                loginStatus: "authenticated",
                probedAt: now - 100,
                expiresAt: now + 60_000,
                error: null,
                errorKind: null,
              }
            : null,
      },
    },
  );
  const codex = inventory.providerProbes.find((entry) => entry.provider === "codex");
  assert.equal(codex?.cached, true);
  assert.equal(codex?.availability, "available");
  assert.equal(codex?.version, "0.1.20");
  assert.equal(codex?.loginStatus, "authenticated");
  assert.equal(codex?.errorKind, null);
  assert.equal(inventory.providerProbes.filter((entry) => entry.cached).length, 1);
});

test("config inventory carries only the stable probe error kind", async () => {
  const inventory = await inventoryHostConfig(
    USER_ID,
    hostFixture({
      name: "probe failure fixture",
      kind: "ssh",
      sshTarget: "fixture.invalid",
      enabled: true,
    }),
    {
      runtime: {
        now: 10_000,
        cachedProbe: (_userId, _hostId, provider, now) =>
          provider === "codex"
            ? {
                provider,
                availability: "unknown",
                version: null,
                loginStatus: null,
                probedAt: now - 100,
                expiresAt: now + 60_000,
                error: "ssh authentication failed",
                errorKind: "auth-required",
              }
            : null,
      },
    },
  );
  const codex = inventory.providerProbes.find((entry) => entry.provider === "codex");
  assert.equal(codex?.availability, "unknown");
  assert.equal(codex?.errorKind, "auth-required");
  assert.doesNotMatch(JSON.stringify(inventory), /fixture\\.invalid|fixture-user/i);
});

test("config revision tracks the stored Host version", async () => {
  const first = await inventoryHostConfig(USER_ID, hostFixture({ name: "a", kind: "local" }, 7));
  const second = await inventoryHostConfig(USER_ID, hostFixture({ name: "b", kind: "local" }, 11));
  assert.equal(first.configRevision, 7);
  assert.equal(second.configRevision, 11);
  assert.ok(second.configRevision > first.configRevision);
});
