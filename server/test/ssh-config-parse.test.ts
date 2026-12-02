import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  readSshConfigHosts,
  SSH_CONFIG_MAX_BYTES,
  SshConfigImportError,
} from "../src/sshConfigImport.js";

test("SSH config import is bounded, read-only and explicit about skips", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-ssh-config-"));
  const configPath = path.join(dir, "config");
  const keyPath = path.join(dir, "id_ed25519");
  fs.writeFileSync(keyPath, "PRIVATE-KEY-MATERIAL\n");
  process.env.CODEX_HUB_SSH_CONFIG = configPath;

  const cleanup = () => {
    delete process.env.CODEX_HUB_SSH_CONFIG;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* Windows may hold a file briefly */
    }
  };

  try {
    fs.writeFileSync(
      configPath,
      [
        "# leading comment",
        "Host *",
        "  User root",
        "  Port 2222",
        "",
        "Host web web-prod",
        "  HostName 10.0.0.5",
        "  User deploy",
        "  Port 2222",
        `  IdentityFile "${keyPath}"`,
        "  UnknownOption should-not-leak",
        "",
        "Host db",
        "  HostName db.internal",
        "  # inline comment",
        "  Match host *.secure",
        "    User conditional",
      ].join("\n"),
    );

    const result = readSshConfigHosts();
    assert.equal(result.source, "CODEX_HUB_SSH_CONFIG");
    assert.deepEqual(result.candidates.map((entry) => entry.alias), ["web", "web-prod", "db"]);
    assert.deepEqual(result.candidates[0].aliases, ["web", "web-prod"]);
    assert.equal(result.candidates[0].target, "deploy@10.0.0.5");
    assert.equal(result.candidates[0].user, "deploy");
    assert.equal(result.candidates[0].port, 2222);
    assert.equal(result.candidates[0].identityFile, keyPath);
    assert.equal(result.candidates[2].target, "db.internal");
    assert.equal(result.candidates[2].user, null);
    assert.equal(result.candidates[2].port, null);
    assert.equal("UnknownOption" in result.candidates[0], false);
    assert.deepEqual(result.skipped, [
      {
        aliases: ["*"],
        reason: "wildcard",
        detail: "Wildcard Host patterns are not imported",
      },
    ]);
    // The parser returns a reference and never mutates key material.
    assert.equal(fs.readFileSync(keyPath, "utf8"), "PRIVATE-KEY-MATERIAL\n");

    fs.writeFileSync(configPath, "Host bad\n  Port 0\n  User root\n");
    const invalid = readSshConfigHosts();
    assert.equal(invalid.candidates.length, 0);
    assert.equal(invalid.skipped[0]?.reason, "invalid");
    assert.equal(invalid.skipped[0]?.detail, "SSH Port is invalid");

    fs.writeFileSync(configPath, "Host mixed *\n  HostName example.invalid\n");
    const mixed = readSshConfigHosts();
    assert.equal(mixed.candidates.length, 0);
    assert.equal(mixed.skipped[0]?.reason, "wildcard");

    fs.rmSync(configPath);
    assert.throws(
      () => readSshConfigHosts(),
      (error: unknown) =>
        error instanceof SshConfigImportError &&
        error.status === 404 &&
        !error.message.includes(dir),
    );

    fs.writeFileSync(configPath, `# ${"x".repeat(SSH_CONFIG_MAX_BYTES)}`);
    assert.throws(
      () => readSshConfigHosts(),
      (error: unknown) =>
        error instanceof SshConfigImportError &&
        error.status === 413 &&
        error.message === "SSH config is too large",
    );
  } finally {
    cleanup();
  }
});

test("SSH config aliases are checked for duplicates and invalid quoting", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-ssh-config-dup-"));
  const configPath = path.join(dir, "config");
  process.env.CODEX_HUB_SSH_CONFIG = configPath;
  try {
    fs.writeFileSync(
      configPath,
      [
        "Host first",
        "  HostName first.invalid",
        "Host first",
        "  HostName second.invalid",
      ].join("\n"),
    );
    const result = readSshConfigHosts();
    assert.equal(result.candidates.length, 1);
    assert.equal(result.candidates[0].target, "first.invalid");
    assert.equal(result.skipped[0]?.reason, "duplicate");

    fs.writeFileSync(configPath, 'Host broken\n  User "unterminated\n');
    assert.throws(
      () => readSshConfigHosts(),
      (error: unknown) =>
        error instanceof SshConfigImportError &&
        error.status === 400 &&
        error.message === "SSH config contains an invalid quoted value",
    );
  } finally {
    delete process.env.CODEX_HUB_SSH_CONFIG;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* Windows may hold a file briefly */
    }
  }
});
