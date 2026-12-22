import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PublicRelayLogger, redactPublicLogFields } from "../src/ops/logging.js";
import { PUBLIC_ADMIN_USAGE, runPublicAdminCli } from "../src/ops/publicAdmin.js";
import {
  PublicConfigError,
  loadPublicRelayConfig,
  loadPublicRelayRuntimeMaterial,
  parsePublicRelayConfig,
  readPublicSecretKeyFile,
  summarizePublicRelayConfig,
} from "../src/ops/publicConfig.js";
import { writeProtectedTestFile } from "./testFilePermissions.js";

interface Paths {
  readonly dir: string;
  readonly config: string;
  readonly metadataKey: string;
  readonly pushKey: string;
  readonly state: string;
}

function tempPaths(): Paths {
  const dir = mkdtempSync(path.join(tmpdir(), "relay-ops-config-"));
  return {
    dir,
    config: path.join(dir, "public-relay.json"),
    metadataKey: path.join(dir, "metadata.key"),
    pushKey: path.join(dir, "push.key"),
    state: path.join(dir, "state.json"),
  };
}

function rawConfig(
  paths: Paths,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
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
      pushEncryptionKeyFile: null,
      opsAdminTokenSha256: "a".repeat(64),
    },
    stateFile: paths.state,
    push: { mode: "disabled" },
    logging: { level: "info" },
    ...overrides,
  };
}

function expectConfigError(fn: () => unknown, code: string, field?: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof PublicConfigError);
    assert.equal(error.code, code);
    if (field !== undefined) assert.equal(error.path, field);
    return true;
  });
}

test("public config parses strict fields and sanitized summary omits paths and digests", () => {
  const paths = tempPaths();
  try {
    const config = parsePublicRelayConfig(rawConfig(paths));
    assert.equal(config.schemaVersion, 1);
    assert.equal(config.dataPlane.port, 8787);
    assert.equal(config.push.mode, "disabled");
    assert.deepEqual(config.clientAddress, { mode: "direct" });
    const summary = summarizePublicRelayConfig(config);
    const encoded = JSON.stringify(summary);
    assert.equal(encoded.includes(paths.metadataKey), false);
    assert.equal(encoded.includes(paths.state), false);
    assert.equal(encoded.includes("a".repeat(64)), false);
    assert.deepEqual(summary.security, {
      metadataKeyConfigured: true,
      pushEncryptionConfigured: false,
      opsAuthConfigured: true,
    });
    const proxied = parsePublicRelayConfig(
      rawConfig(paths, {
        clientAddress: { mode: "trusted-loopback-proxy", header: "x-forwarded-for" },
      }),
    );
    assert.deepEqual(summarizePublicRelayConfig(proxied).clientAddress, proxied.clientAddress);
  } finally {
    rmSync(paths.dir, { recursive: true, force: true });
  }
});

test("public config rejects unknown fields without echoing values and fails closed", () => {
  const paths = tempPaths();
  try {
    const sentinel = "DO_NOT_ECHO_SECRET_416";
    const unknown = rawConfig(paths, { leakedValue: sentinel });
    assert.throws(
      () => parsePublicRelayConfig(unknown),
      (error: unknown) =>
        error instanceof PublicConfigError &&
        error.code === "unknown_field" &&
        !error.message.includes(sentinel),
    );

    const nonLoopback = rawConfig(paths, {
      dataPlane: { host: "0.0.0.0", port: 8787, tls: null, allowInsecureLoopback: true },
    });
    expectConfigError(() => parsePublicRelayConfig(nonLoopback), "tls_required", "dataPlane.tls");

    const mixed = rawConfig(paths, {
      dataPlane: {
        host: "127.0.0.1",
        port: 8787,
        tls: { certFile: path.join(paths.dir, "cert.pem"), keyFile: paths.pushKey },
        allowInsecureLoopback: true,
      },
    });
    expectConfigError(
      () => parsePublicRelayConfig(mixed),
      "invalid_tls_mode",
      "dataPlane.allowInsecureLoopback",
    );

    const conflict = rawConfig(paths, {
      controlPlane: {
        host: "127.0.0.1",
        port: 8787,
        tls: null,
        allowInsecureLoopback: true,
      },
    });
    expectConfigError(() => parsePublicRelayConfig(conflict), "listener_conflict");

    const badHash = rawConfig(paths, {
      security: {
        metadataHmacKeyFile: paths.metadataKey,
        pushEncryptionKeyFile: null,
        opsAdminTokenSha256: "A".repeat(64),
      },
    });
    expectConfigError(
      () => parsePublicRelayConfig(badHash),
      "invalid_ops_token_hash",
      "security.opsAdminTokenSha256",
    );

    const badPush = rawConfig(paths, {
      security: {
        metadataHmacKeyFile: paths.metadataKey,
        pushEncryptionKeyFile: paths.pushKey,
        opsAdminTokenSha256: "a".repeat(64),
      },
    });
    expectConfigError(
      () => parsePublicRelayConfig(badPush),
      "invalid_push_mode",
      "security.pushEncryptionKeyFile",
    );

    const missingPushKey = rawConfig(paths, { push: { mode: "management-only" } });
    expectConfigError(
      () => parsePublicRelayConfig(missingPushKey),
      "push_key_required",
      "security.pushEncryptionKeyFile",
    );

    const tinyFrame = rawConfig(paths, { limits: { maxFrameBytes: 32 } });
    expectConfigError(
      () => parsePublicRelayConfig(tinyFrame),
      "limit_out_of_range",
      "limits.maxFrameBytes",
    );

    const directHeader = rawConfig(paths, {
      clientAddress: { mode: "direct", header: "x-forwarded-for" },
    });
    expectConfigError(
      () => parsePublicRelayConfig(directHeader),
      "unknown_field",
      "clientAddress.header",
    );
    const badProxyHeader = rawConfig(paths, {
      clientAddress: { mode: "trusted-loopback-proxy", header: "forwarded" },
    });
    expectConfigError(
      () => parsePublicRelayConfig(badProxyHeader),
      "invalid_proxy_header",
      "clientAddress.header",
    );
    const nonLoopbackProxy = rawConfig(paths, {
      dataPlane: {
        host: "0.0.0.0",
        port: 8787,
        tls: { certFile: paths.metadataKey, keyFile: paths.pushKey },
        allowInsecureLoopback: false,
      },
      clientAddress: { mode: "trusted-loopback-proxy", header: "cf-connecting-ip" },
    });
    expectConfigError(
      () => parsePublicRelayConfig(nonLoopbackProxy),
      "proxy_requires_loopback",
      "clientAddress.mode",
    );
  } finally {
    rmSync(paths.dir, { recursive: true, force: true });
  }
});

test("config, secret and TLS loading reject corrupt, missing and mismatched material", () => {
  const paths = tempPaths();
  try {
    const metadata = Buffer.alloc(32, 1);
    const push = Buffer.alloc(32, 2);
    writeProtectedTestFile(paths.metadataKey, metadata.toString("base64"));
    writeProtectedTestFile(paths.pushKey, push.toString("base64"));
    const raw = rawConfig(paths, {
      security: {
        metadataHmacKeyFile: paths.metadataKey,
        pushEncryptionKeyFile: paths.pushKey,
        opsAdminTokenSha256: "a".repeat(64),
      },
      push: { mode: "management-only" },
    });
    writeFileSync(paths.config, JSON.stringify(raw), "utf8");
    const config = loadPublicRelayConfig(paths.config);
    const material = loadPublicRelayRuntimeMaterial(config);
    assert.equal(material.metadataHmacKey.byteLength, 32);
    assert.equal(material.pushEncryptionKey?.byteLength, 32);

    writeProtectedTestFile(paths.metadataKey, Buffer.alloc(16, 1).toString("base64"));
    expectConfigError(
      () => readPublicSecretKeyFile(paths.metadataKey, "metadataKey"),
      "secret_file_invalid",
    );

    writeProtectedTestFile(paths.metadataKey, metadata.toString("base64"));
    writeProtectedTestFile(paths.pushKey, metadata.toString("base64"));
    expectConfigError(
      () => loadPublicRelayRuntimeMaterial(config),
      "shared_secret_key",
      "security.pushEncryptionKeyFile",
    );

    const certFile = path.join(paths.dir, "cert.pem");
    const keyFile = path.join(paths.dir, "tls.key");
    writeFileSync(certFile, "not-a-certificate", "utf8");
    writeProtectedTestFile(keyFile, "not-a-private-key");
    const tlsConfig = rawConfig(paths, {
      dataPlane: {
        host: "127.0.0.1",
        port: 8787,
        tls: { certFile, keyFile },
      },
    });
    const parsedTls = parsePublicRelayConfig(tlsConfig);
    expectConfigError(
      () => loadPublicRelayRuntimeMaterial(parsedTls),
      "tls_material_invalid",
      "dataPlane.tls",
    );

    const missingTls = rawConfig(paths, {
      dataPlane: {
        host: "127.0.0.1",
        port: 8787,
        tls: { certFile: path.join(paths.dir, "absent.pem"), keyFile },
      },
    });
    expectConfigError(
      () => loadPublicRelayRuntimeMaterial(parsePublicRelayConfig(missingTls)),
      "tls_file_unreadable",
      "dataPlane.tls.certFile",
    );

    const sentinel = "DO_NOT_ECHO_CONFIG_SECRET";
    writeFileSync(paths.config, `{"leaked":"${sentinel}"`, "utf8");
    assert.throws(
      () => loadPublicRelayConfig(paths.config),
      (error: unknown) =>
        error instanceof PublicConfigError &&
        error.code === "invalid_json" &&
        !error.message.includes(sentinel),
    );
    writeFileSync(paths.config, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("{}")]));
    expectConfigError(() => loadPublicRelayConfig(paths.config), "invalid_json", "$");

    writeFileSync(paths.config, JSON.stringify(rawConfig(paths)), "utf8");
    const link = path.join(paths.dir, "linked.json");
    try {
      symlinkSync(paths.config, link);
      expectConfigError(() => loadPublicRelayConfig(link), "config_symlink_rejected", "$");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    }
  } finally {
    rmSync(paths.dir, { recursive: true, force: true });
  }
});

test("structured logger drops sensitive fields, control characters and secret-like values", () => {
  const records: unknown[] = [];
  const logger = new PublicRelayLogger({
    level: "info",
    now: () => 1234,
    sink: (record) => records.push(record),
  });
  const sentinel = "OPAQUE_FRAME_SENTINEL_416";
  const record = logger.info("security_probe", {
    port: 8787,
    mode: "management-only",
    reason: sentinel,
    durationMs: 12,
    token: sentinel,
    opaqueFrame: sentinel,
    payload: sentinel,
    stateFile: "C:\\private\\state.json",
    detail: `Bearer ${sentinel}`,
    nested: { secret: sentinel },
  });
  assert.ok(record);
  assert.equal(record.event, "security_probe");
  assert.equal(record.timestamp, 1234);
  assert.equal(record.fields.port, 8787);
  assert.equal(record.fields.reason, "[redacted]");
  const encoded = JSON.stringify(records);
  assert.equal(encoded.includes(sentinel), false);
  assert.equal(encoded.includes("private"), false);
  assert.equal(encoded.includes("token"), false);

  const invalid = logger.securityEvent("warn", "Bearer secret", { reason: `line\n${sentinel}` });
  assert.equal(invalid?.event, "invalid_event");
  assert.equal(JSON.stringify(invalid).includes(sentinel), false);

  const filtered = new PublicRelayLogger({
    level: "warn",
    sink: (entry) => records.push(entry),
  });
  assert.equal(filtered.info("ignored_event", { count: 1 }), null);
  assert.equal(filtered.warn("kept_event", { code: "safe_code" })?.level, "warn");
  assert.deepEqual(redactPublicLogFields({ port: 1, secret: "x", list: ["x"] }), {
    port: 1,
  });
});

test("admin validate CLI prints a sanitized summary and failures stay secret-free", () => {
  const paths = tempPaths();
  try {
    writeProtectedTestFile(paths.metadataKey, Buffer.alloc(32, 5).toString("base64"));
    const raw = rawConfig(paths);
    writeFileSync(paths.config, JSON.stringify(raw), "utf8");
    let stdout = "";
    let stderr = "";
    const runtime = {
      stdout: (text: string) => {
        stdout += text;
      },
      stderr: (text: string) => {
        stderr += text;
      },
      now: () => 1000,
    };
    const success = runPublicAdminCli(["validate", "--config", paths.config], runtime);
    assert.equal(success.ok, true);
    assert.equal(success.exitCode, 0);
    assert.equal(stdout.includes(paths.dir), false);
    assert.equal(stdout.includes("a".repeat(64)), false);
    assert.equal(stdout.includes(Buffer.alloc(32, 5).toString("base64")), false);
    assert.deepEqual(JSON.parse(stdout).result.security, {
      metadataKeyConfigured: true,
      pushEncryptionConfigured: false,
      opsAuthConfigured: true,
    });

    stdout = "";
    stderr = "";
    const help = runPublicAdminCli(["--help"], runtime);
    assert.equal(help.ok, true);
    assert.equal(stdout.trim(), PUBLIC_ADMIN_USAGE);
    assert.equal(stderr, "");

    stdout = "";
    stderr = "";
    const missing = runPublicAdminCli(["validate"], runtime);
    assert.equal(missing.exitCode, 1);
    assert.equal(stderr.includes(paths.dir), false);

    stdout = "";
    stderr = "";
    const sentinel = "DO_NOT_PRINT_CONFIG_SECRET";
    const badRaw = rawConfig(paths, { accidentalSecret: sentinel });
    writeFileSync(paths.config, JSON.stringify(badRaw), "utf8");
    const invalid = runPublicAdminCli(["validate", "--config", paths.config], runtime);
    assert.equal(invalid.exitCode, 1);
    assert.equal(stderr.includes(sentinel), false);
    assert.equal(stderr.includes(paths.dir), false);
  } finally {
    rmSync(paths.dir, { recursive: true, force: true });
  }
});

test("compiled admin entrypoint uses real exit codes and secret-free stderr", () => {
  const entry = fileURLToPath(new URL("../src/ops/publicAdmin.js", import.meta.url));
  const help = spawnSync(process.execPath, [entry, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.equal(help.stdout.trim(), PUBLIC_ADMIN_USAGE);
  assert.equal(help.stderr, "");

  const missing = spawnSync(process.execPath, [entry, "validate"], {
    encoding: "utf8",
  });
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, "");
  assert.equal(JSON.parse(missing.stderr).error.code, "invalid_arguments");
  assert.equal(missing.stderr.includes(entry), false);

  const absentConfig = path.join(tmpdir(), "relay-absent-config-416.json");
  const unreadable = spawnSync(
    process.execPath,
    [entry, "validate", "--config", absentConfig],
    { encoding: "utf8" },
  );
  assert.equal(unreadable.status, 1);
  assert.equal(unreadable.stdout, "");
  assert.equal(unreadable.stderr.includes(absentConfig), false);
  assert.equal(JSON.parse(unreadable.stderr).error.code, "config_unreadable");
});
