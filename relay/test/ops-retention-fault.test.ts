import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { hashOpsAdminToken, PublicRelayError } from "../src/control/validation.js";
import { PublicRelayLogger, type PublicRelayLogRecord } from "../src/ops/logging.js";
import {
  loadPublicRelayService,
  PublicRelayServiceError,
  type PublicRelayService,
} from "../src/ops/publicService.js";
import { readPublicRelayStateFile } from "../src/ops/stateStore.js";
import { writeProtectedTestFile } from "./testFilePermissions.js";

const OPS_TOKEN = "ops-admin-token-retention-416-0123456789";
const PUSH_TOKEN = "push-token-retention-416-0123456789abcdef";
const METADATA_KEY = Buffer.alloc(32, 0x31);
const PUSH_KEY = Buffer.alloc(32, 0x32);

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

async function writeConfig(
  dir: string,
  ports: readonly number[],
  retention?: Record<string, number>,
): Promise<{
  readonly configFile: string;
  readonly stateFile: string;
  readonly metadataKeyFile: string;
  readonly pushKeyFile: string;
}> {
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
      limits: {
        maxFrameBytes: 4096,
        maxQueuedBytes: 32_768,
        maxQueuedFrames: 8,
        maxRoutes: 100,
        maxConnections: 100,
        handshakeTimeoutMs: 1000,
        heartbeatIntervalMs: 1000,
      },
      ...(retention ? { retention } : {}),
      security: {
        metadataHmacKeyFile: metadataKeyFile,
        pushEncryptionKeyFile: pushKeyFile,
        opsAdminTokenSha256: hashOpsAdminToken(OPS_TOKEN),
      },
      stateFile,
      push: { mode: "management-only" },
      maintenance: { retentionIntervalMs: 60_000 },
      logging: { level: "info" },
    }),
    "utf8",
  );
  return { configFile, stateFile, metadataKeyFile, pushKeyFile };
}

test("retention drill persists bounded pruning and exposes aggregate metrics", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "relay-ops-retention-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ports = await reservePorts(2);
  const files = await writeConfig(dir, ports, {
    auditRetentionMs: 1000,
    accessMetadataRetentionMs: 1000,
    credentialTombstoneRetentionMs: 1000,
    pushCredentialTombstoneRetentionMs: 1000,
    revokedResourceRetentionMs: 1000,
    maxAuditEntries: 100,
    maxAccessMetadataEntries: 100,
  });
  let clock = 1_000_000;
  const records: PublicRelayLogRecord[] = [];
  const service = loadPublicRelayService({
    configFile: files.configFile,
    now: () => clock,
    logger: new PublicRelayLogger({
      level: "info",
      now: () => clock,
      sink: (record) => records.push(record),
    }),
  });
  t.after(async () => {
    await service.close().catch(() => undefined);
  });
  await service.start();
  const control = service.controlPlane;
  const { account } = control.createAccount({ displayName: "Retention Tenant" });
  const gateway = control.registerDevice(account.accountId, {
    kind: "gateway",
    displayName: "Gateway",
  });
  const mobile = control.registerDevice(account.accountId, {
    kind: "mobile",
    displayName: "Mobile",
  });
  const route = control.registerRoute(account.accountId, {
    gatewayDeviceId: gateway.deviceId,
    mobileDeviceId: mobile.deviceId,
  });
  const credential = control.issueJoinCredential(
    account.accountId,
    route.routeId,
    "gateway",
    { ttlMs: 100 },
  );
  control.registerPushCredential(account.accountId, {
    deviceId: mobile.deviceId,
    routeId: route.routeId,
    platform: "android",
    token: PUSH_TOKEN,
  });
  assert.deepEqual(
    control.authorizeJoin({
      connectionId: "retention-join",
      role: "gateway",
      routeId: route.routeId,
      credential: Buffer.from(credential.token),
      remoteAddress: "127.0.0.1",
    }),
    { allowed: true },
  );
  control.revokeRoute(account.accountId, route.routeId);
  control.revokeDevice(account.accountId, gateway.deviceId);
  control.revokeDevice(account.accountId, mobile.deviceId);
  clock += 5000;

  const report = service.runRetention();
  assert.equal(report.prunedAccessMetadata, 1);
  assert.equal(report.prunedCredentials, 1);
  assert.equal(report.prunedPushCredentials, 1);
  assert.equal(report.prunedRoutes, 1);
  assert.equal(report.prunedDevices, 2);
  assert.equal(report.prunedAudit > 0, true);
  assert.deepEqual(service.lastRetention, report);
  const persisted = readPublicRelayStateFile(files.stateFile);
  assert.equal(persisted.accounts.length, 1);
  assert.equal(persisted.devices.length, 0);
  assert.equal(persisted.routes.length, 0);
  assert.equal(persisted.credentials.length, 0);
  assert.equal(persisted.pushCredentials.length, 0);
  assert.equal(persisted.accessMetadata.length, 0);
  assert.equal(persisted.audit.length, 1);
  assert.equal(persisted.audit[0]?.action, "retention_run");

  const metrics = service.metrics();
  assert.equal(metrics.controlPlane.retention.runs, 1);
  assert.equal(metrics.controlPlane.retention.prunedCredentials, 1);
  assert.equal(metrics.controlPlane.retention.prunedDevices, 2);
  const prometheus = service.prometheus();
  assert.equal(prometheus.includes("sovrel_relay_public_retention_runs_total 1"), true);
  assert.equal(
    prometheus.includes('sovrel_relay_public_retention_pruned_total{kind="routes"} 1'),
    true,
  );
  assert.equal(records.some((record) => record.event === "retention_completed"), true);
});

test("persistence fault drill rolls back, degrades readiness and recovers; corrupt startup stays closed", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "relay-ops-fault-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ports = await reservePorts(2);
  const files = await writeConfig(dir, ports);
  const records: PublicRelayLogRecord[] = [];
  const service: PublicRelayService = loadPublicRelayService({
    configFile: files.configFile,
    logger: new PublicRelayLogger({
      level: "info",
      sink: (record) => records.push(record),
    }),
  });
  t.after(async () => {
    await service.close().catch(() => undefined);
  });
  const endpoints = await service.start();
  const controlBase = `http://127.0.0.1:${endpoints.controlPlane.port}`;
  const dataBase = `http://127.0.0.1:${endpoints.dataPlane.port}`;
  const { account } = service.controlPlane.createAccount({ displayName: "Fault Tenant" });
  const gateway = service.controlPlane.registerDevice(account.accountId, {
    kind: "gateway",
    displayName: "Fault Gateway",
  });
  const mobile = service.controlPlane.registerDevice(account.accountId, {
    kind: "mobile",
    displayName: "Fault Mobile",
  });
  const route = service.controlPlane.registerRoute(account.accountId, {
    gatewayDeviceId: gateway.deviceId,
    mobileDeviceId: mobile.deviceId,
  });
  service.controlPlane.registerPushCredential(account.accountId, {
    deviceId: mobile.deviceId,
    routeId: route.routeId,
    platform: "ios",
    token: PUSH_TOKEN,
  });
  const healthyBytes = readFileSync(files.stateFile);

  rmSync(files.stateFile, { force: true });
  mkdirSync(files.stateFile);
  assert.throws(
    () => service.controlPlane.suspendAccount(account.accountId),
    (error: unknown) => error instanceof PublicRelayError && error.code === "persistence_failed",
  );
  assert.equal(service.controlPlane.getAccount(account.accountId).status, "active");
  assert.equal(service.telemetry().persistenceHealthy, false);
  assert.equal(service.telemetry().ready, false);
  assert.equal(service.telemetry().persistenceFailures, 1);
  assert.equal((await fetch(`${controlBase}/healthz`)).status, 200);
  assert.equal((await fetch(`${controlBase}/readyz`)).status, 503);
  assert.equal((await fetch(`${dataBase}/healthz`)).status, 200);
  assert.equal((await fetch(`${dataBase}/readyz`)).status, 503);
  const metricsResponse = await fetch(`${controlBase}/ops/v1/metrics`, {
    headers: { authorization: `Bearer ${OPS_TOKEN}` },
  });
  assert.equal(metricsResponse.status, 200);
  const metricPayload = (await metricsResponse.json()) as any;
  assert.equal(metricPayload.result.service.persistenceHealthy, false);
  assert.equal(metricPayload.result.service.persistenceFailures, 1);
  assert.equal(metricPayload.result.controlPlane.persistenceFailures, 1);
  const prometheus = await (
    await fetch(`${controlBase}/metrics`, {
      headers: { authorization: `Bearer ${OPS_TOKEN}` },
    })
  ).text();
  assert.equal(prometheus.includes("sovrel_relay_public_persistence_healthy 0"), true);
  assert.equal(prometheus.includes("sovrel_relay_public_persistence_failures_total 1"), true);
  assert.equal(records.some((record) => record.event === "state_persist_failed"), true);
  assert.equal(JSON.stringify(records).includes(dir), false);

  rmSync(files.stateFile, { recursive: true, force: true });
  writeFileSync(files.stateFile, healthyBytes);
  service.controlPlane.createAccount({ displayName: "Recovered Tenant" });
  assert.equal(service.telemetry().persistenceHealthy, true);
  assert.equal(service.telemetry().ready, true);
  assert.equal((await fetch(`${controlBase}/readyz`)).status, 200);
  await service.close();

  const corruptBytes = Buffer.from("{corrupt-state-do-not-overwrite", "utf8");
  writeFileSync(files.stateFile, corruptBytes);
  const corruptService = loadPublicRelayService({
    configFile: files.configFile,
    logger: new PublicRelayLogger({
      level: "error",
      sink: (record) => records.push(record),
    }),
  });
  await assert.rejects(
    () => corruptService.start(),
    (error: unknown) =>
      error instanceof PublicRelayServiceError && error.code === "state_load_failed",
  );
  assert.deepEqual(readFileSync(files.stateFile), corruptBytes);

  const wrongPushKeyFile = path.join(dir, "wrong-push.key");
  writeProtectedTestFile(wrongPushKeyFile, Buffer.alloc(32, 0x99).toString("base64"));
  const rawConfig = JSON.parse(readFileSync(files.configFile, "utf8")) as Record<string, any>;
  rawConfig.security.pushEncryptionKeyFile = wrongPushKeyFile;
  writeFileSync(files.configFile, JSON.stringify(rawConfig), "utf8");
  writeFileSync(files.stateFile, healthyBytes);
  const wrongKeyService = loadPublicRelayService({
    configFile: files.configFile,
    logger: new PublicRelayLogger({
      level: "error",
      sink: (record) => records.push(record),
    }),
  });
  await assert.rejects(
    () => wrongKeyService.start(),
    (error: unknown) =>
      error instanceof PublicRelayServiceError && error.code === "state_load_failed",
  );
  assert.deepEqual(readFileSync(files.stateFile), healthyBytes);
});
