import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { hashOpsAdminToken } from "../src/control/validation.js";
import { PublicRelayLogger, type PublicRelayLogRecord } from "../src/ops/logging.js";
import { runPublicMain } from "../src/ops/publicMain.js";
import { readPublicRelayStateFile } from "../src/ops/stateStore.js";
import { writeProtectedTestFile } from "./testFilePermissions.js";

const OPS_TOKEN = "ops-admin-token-main-416-0123456789abcdef";
const METADATA_KEY = Buffer.alloc(32, 0x41);
const PUSH_KEY = Buffer.alloc(32, 0x42);

async function reservePorts(count: number): Promise<number[]> {
  const servers = await Promise.all(
    Array.from({ length: count }, () => {
      return new Promise<{ server: ReturnType<typeof createNetServer>; port: number }>(
        (resolve, reject) => {
          const server = createNetServer();
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => {
            resolve({ server, port: (server.address() as AddressInfo).port });
          });
        },
      );
    }),
  );
  const ports = servers.map(({ port }) => port);
  await Promise.all(
    servers.map(
      ({ server }) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
  return ports;
}

async function waitForReady(url: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.status === 200) return;
    } catch {
      /* listener may not be ready yet */
    }
    await delay(10);
  }
  throw new Error("ready_timeout");
}

test("publicMain uses RELAY_PUBLIC_CONFIG_FILE and closes both listeners on SIGINT", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "relay-ops-main-"));
  try {
    const ports = await reservePorts(2);
    const configFile = path.join(dir, "public-relay.json");
    const stateFile = path.join(dir, "state.json");
    const metadataKeyFile = path.join(dir, "metadata.key");
    const pushKeyFile = path.join(dir, "push.key");
    writeProtectedTestFile(metadataKeyFile, METADATA_KEY.toString("base64"));
    writeProtectedTestFile(pushKeyFile, PUSH_KEY.toString("base64"));
    writeFileSync(
      configFile,
      JSON.stringify({
        schemaVersion: 1,
        dataPlane: {
          host: "127.0.0.1",
          port: ports[0],
          tls: null,
          allowInsecureLoopback: true,
        },
        controlPlane: {
          host: "127.0.0.1",
          port: ports[1],
          tls: null,
          allowInsecureLoopback: true,
        },
        security: {
          metadataHmacKeyFile: metadataKeyFile,
          pushEncryptionKeyFile: pushKeyFile,
          opsAdminTokenSha256: hashOpsAdminToken(OPS_TOKEN),
        },
        stateFile,
        push: { mode: "management-only" },
        logging: { level: "info" },
      }),
      "utf8",
    );
    const records: PublicRelayLogRecord[] = [];
    const logger = new PublicRelayLogger({
      level: "info",
      sink: (record) => records.push(record),
    });
    const signals = new EventEmitter();
    const running = runPublicMain({
      env: { RELAY_PUBLIC_CONFIG_FILE: configFile },
      logger,
      signals,
      installSignalHandlers: true,
    });
    const controlBase = `http://127.0.0.1:${ports[1]}`;
    await waitForReady(`${controlBase}/readyz`);
    assert.equal((await fetch(`${controlBase}/healthz`)).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${ports[0]}/healthz`)).status, 200);
    signals.emit("SIGINT");
    assert.equal(await running, 0);
    await assert.rejects(() => fetch(`${controlBase}/healthz`));
    await assert.rejects(() => fetch(`http://127.0.0.1:${ports[0]}/healthz`));
    assert.equal(readPublicRelayStateFile(stateFile).accounts.length, 0);
    assert.equal(records.some((record) => record.event === "service_started"), true);
    assert.equal(records.some((record) => record.event === "service_stopped"), true);
    assert.equal(
      records.some(
        (record) => record.event === "shutdown_requested" && record.fields.reason === "sigint",
      ),
      true,
    );
    assert.equal(signals.listenerCount("SIGINT"), 0);
    assert.equal(signals.listenerCount("SIGTERM"), 0);
    const encoded = JSON.stringify(records);
    assert.equal(encoded.includes(dir), false);
    assert.equal(encoded.includes(METADATA_KEY.toString("base64")), false);
    assert.equal(encoded.includes(PUSH_KEY.toString("base64")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("publicMain fails closed without RELAY_PUBLIC_CONFIG_FILE and logs no paths", async () => {
  const records: PublicRelayLogRecord[] = [];
  const logger = new PublicRelayLogger({
    level: "info",
    sink: (record) => records.push(record),
  });
  const exitCode = await runPublicMain({
    env: {},
    logger,
    installSignalHandlers: false,
  });
  assert.equal(exitCode, 1);
  assert.equal(records.length, 1);
  assert.equal(records[0]?.event, "public_main_failed");
  assert.equal(records[0]?.fields.code, "config_file_missing");
});
