import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const timeoutMs = 30_000;
const cacheTtlMs = 15_000;

function usage() {
  return [
    "Usage: node scripts/smoke-host-telemetry.mjs <ssh-target> [ssh-target...]",
    "       node scripts/smoke-host-telemetry.mjs --target <ssh-target> [--target ...]",
    "Targets are passed to `ssh` verbatim, so an OpenSSH config alias works.",
    "Fallback: CODEX_SSH_TELEMETRY_TARGETS (comma or whitespace separated).",
    "Only read-only telemetry commands are executed on each target.",
  ].join("\n");
}

function parseTargets(argv) {
  const targets = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      console.log(usage());
      process.exit(0);
    }
    if (arg === "--target" || arg === "-t") {
      const value = argv[index + 1];
      if (value) targets.push(value);
      index += 1;
      continue;
    }
    if (arg.startsWith("--target=")) {
      targets.push(arg.slice("--target=".length));
      continue;
    }
    if (!arg.startsWith("-")) targets.push(arg);
  }
  const fromEnv = (process.env.CODEX_SSH_TELEMETRY_TARGETS ?? "")
    .split(/[,\s]+/)
    .filter(Boolean);
  return [...new Set((targets.length ? targets : fromEnv).map((value) => value.trim()).filter(Boolean))];
}

async function freePort() {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

function startGateway(entry, cwd, port) {
  const child = spawn(process.execPath, [entry], {
    cwd,
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      CODEX_HUB_DATA: join(cwd, "hub-data"),
      CODEX_HUB_ADMIN_USER: "",
      CODEX_HUB_ADMIN_PASSWORD: "",
      CODEX_HUB_SECRET: "",
      CODEX_HUB_ALLOW_INITIAL_SETUP: "1",
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const process_ = { child, done: once(child, "close"), stdout: "", stderr: "" };
  process_.done.catch((error) => {
    process_.stderr += error.message;
  });
  child.stdout?.on("data", (data) => {
    process_.stdout = (process_.stdout + data.toString()).slice(-8192);
  });
  child.stderr?.on("data", (data) => {
    process_.stderr = (process_.stderr + data.toString()).slice(-8192);
  });
  return process_;
}

async function until(read, label, timeout = timeoutMs) {
  const deadline = Date.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await delay(50);
  } while (Date.now() < deadline);
  throw new Error(`Timed out: ${label}`);
}

function assertRunning(process_) {
  assert.equal(process_.child.exitCode, null, process_.stderr || process_.stdout);
}

function validateTelemetry(telemetry, label) {
  assert.equal(telemetry.status, "fresh", `${label}: expected a fresh sample, got ${telemetry.status}: ${telemetry.error ?? ""}`);
  assert.equal(telemetry.error, null, `${label}: fresh telemetry must not carry an error`);
  assert.equal(typeof telemetry.sampledAt, "number", `${label}: sampledAt must be a number`);
  assert.equal(typeof telemetry.expiresAt, "number", `${label}: expiresAt must be a number`);
  assert.equal(
    telemetry.expiresAt - telemetry.sampledAt,
    cacheTtlMs,
    `${label}: cache TTL must be ${cacheTtlMs}ms`,
  );
  assert.ok(telemetry.cpuCount >= 1, `${label}: cpuCount must be positive`);
  assert.ok(Number.isFinite(telemetry.load1) && telemetry.load1 >= 0, `${label}: load1 must be non-negative`);
  assert.ok(
    Number.isFinite(telemetry.cpuPercent) && telemetry.cpuPercent >= 0 && telemetry.cpuPercent <= 100,
    `${label}: cpuPercent must be within 0..100`,
  );
  assert.ok(telemetry.memory, `${label}: memory metrics are required`);
  assert.ok(telemetry.memory.totalBytes > 0, `${label}: memory.totalBytes must be positive`);
  assert.ok(telemetry.memory.usedBytes >= 0, `${label}: memory.usedBytes must be non-negative`);
  assert.ok(
    telemetry.memory.percent >= 0 && telemetry.memory.percent <= 100,
    `${label}: memory.percent must be within 0..100`,
  );
  assert.ok(telemetry.disk, `${label}: disk metrics are required`);
  assert.ok(telemetry.disk.totalBytes > 0, `${label}: disk.totalBytes must be positive`);
  assert.ok(telemetry.disk.usedBytes >= 0, `${label}: disk.usedBytes must be non-negative`);
  assert.ok(
    telemetry.disk.percent >= 0 && telemetry.disk.percent <= 100,
    `${label}: disk.percent must be within 0..100`,
  );
  assert.equal(telemetry.gpu, null, `${label}: GPU telemetry is expected to be unsupported for now`);
}

const targets = parseTargets(process.argv.slice(2));
if (!targets.length) {
  console.error(usage());
  process.exit(2);
}

const entry = fileURLToPath(new URL("../server/dist/index.js", import.meta.url));
assert.ok(existsSync(entry), `Missing ${entry}; run \`npm run build\` first`);

const root = await mkdtemp(join(tmpdir(), "codex-host-telemetry-"));
let gateway;
let gatewayCookie = "";
let proven = false;

try {
  const port = await freePort();
  const gatewayUrl = `http://127.0.0.1:${port}`;
  gateway = startGateway(entry, root, port);
  await until(() => {
    assertRunning(gateway);
    return gateway.stdout.includes(`listening on ${gatewayUrl}`);
  }, "isolated Gateway startup");

  async function gatewayRequest(path, body) {
    const response = await fetch(`${gatewayUrl}${path}`, {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json", cookie: gatewayCookie },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const cookie = response.headers.getSetCookie().find((value) => value.startsWith("ch_session="));
    if (cookie) gatewayCookie = cookie.split(";")[0];
    const result = await response.json();
    assert.ok(response.ok, `${path}: ${response.status} ${JSON.stringify(result)}`);
    return result;
  }

  await gatewayRequest("/api/auth/setup", {
    username: "telemetry-smoke",
    password: randomBytes(16).toString("hex"),
  });

  for (const target of targets) {
    const { host } = await gatewayRequest("/api/hosts", {
      name: `telemetry ${target}`.slice(0, 80),
      kind: "ssh",
      sshTarget: target,
      codexSshTransport: "managed-websocket",
    });
    assert.ok(host?.id, `Host creation failed for ${target}`);

    const { telemetry } = await gatewayRequest(`/api/hosts/${host.id}/telemetry`);
    validateTelemetry(telemetry, target);

    const { telemetry: cached } = await gatewayRequest(`/api/hosts/${host.id}/telemetry`);
    validateTelemetry(cached, target);
    assert.equal(cached.sampledAt, telemetry.sampledAt, `${target}: second read must reuse the 15s cache`);
    assert.equal(cached.expiresAt, telemetry.expiresAt, `${target}: cached expiry must be unchanged`);
    assert.deepEqual(cached, telemetry, `${target}: cached payload must be identical`);

    console.log([
      `${target}: fresh telemetry`,
      `load1=${telemetry.load1}`,
      `cpu=${telemetry.cpuPercent}%`,
      `memory=${telemetry.memory.percent}%`,
      `disk=${telemetry.disk.percent}%`,
      `cacheTtl=${telemetry.expiresAt - telemetry.sampledAt}ms`,
    ].join(" "));
  }

  proven = true;
} catch (error) {
  console.error(error);
  console.error(JSON.stringify({
    gatewayStdoutTail: gateway?.stdout?.slice(-2000) ?? "",
    gatewayStderrTail: gateway?.stderr?.slice(-3000) ?? "",
  }));
  process.exitCode = 1;
} finally {
  if (gateway && gateway.child.exitCode === null) {
    if (!gateway.child.stdin.writableEnded) gateway.child.stdin.end("shutdown\n");
    const exited = await Promise.race([
      gateway.done.then(() => true),
      delay(9000, false, { ref: false }),
    ]);
    if (!exited) gateway.child.kill();
    await gateway.done.catch(() => {});
  }
  if (proven) {
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  } else {
    console.error(`Isolated Gateway data preserved for inspection: ${root}`);
  }
}
