import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { parseStunConfig } from "../config.mjs";
import { checkHealth } from "../healthcheck.mjs";
import { StunService } from "../service.mjs";
import {
  buildAttribute,
  buildBindingRequest,
  buildMessage,
  createUdpClient,
  decodeBindingResponse,
  freeTcpPort,
  freeUdpPort,
  httpRequest,
  ipv6LoopbackAvailable,
  readConfigExample,
  stunDir,
  waitForMetric,
  waitForReady,
} from "./helpers.mjs";

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function makeLoopbackConfig({
  ipv4 = true,
  ipv6 = false,
  healthHost = "127.0.0.1",
  limits = {},
  amplification = {},
} = {}) {
  const input = readConfigExample();
  const listeners = [];
  if (ipv4) {
    listeners.push({
      family: "ipv4",
      host: "127.0.0.1",
      port: await freeUdpPort("ipv4", "127.0.0.1"),
    });
  }
  if (ipv6) {
    listeners.push({
      family: "ipv6",
      host: "::1",
      port: await freeUdpPort("ipv6", "::1"),
    });
  }
  input.listeners = listeners;
  input.health = {
    host: healthHost,
    port: await freeTcpPort(healthHost),
  };
  input.limits = { ...input.limits, ...limits };
  input.amplification = { ...input.amplification, ...amplification };
  return parseStunConfig(input);
}

async function startService(config, options = {}) {
  const service = new StunService({ config, ...options });
  await service.start();
  await waitForReady(config);
  return service;
}

function udpTarget(config, family) {
  const listener = config.listeners.find((entry) => entry.family === family);
  return {
    host: listener.host,
    port: listener.port,
  };
}

test("IPv4 loopback observes the endpoint and local health exposes aggregates only", async () => {
  const config = await makeLoopbackConfig({ ipv4: true });
  const service = await startService(config);
  const client = await createUdpClient("ipv4");
  try {
    const health = await httpRequest(config.health.host, config.health.port, "/healthz");
    assert.equal(health.status, 200);
    assert.deepEqual(health.json, { status: "ok" });
    assert.equal(health.headers["cache-control"], "no-store");

    const ready = await httpRequest(config.health.host, config.health.port, "/readyz");
    assert.equal(ready.status, 200);
    assert.deepEqual(ready.json, { ready: true, udpListeners: 1 });

    const transactionId = randomBytes(12);
    const target = udpTarget(config, "ipv4");
    const result = await client.exchange(
      buildBindingRequest(transactionId),
      target.host,
      target.port,
    );
    assert.ok(result?.message);
    const decoded = decodeBindingResponse(result.message);
    assert.deepEqual(decoded.transactionId, transactionId);
    assert.equal(decoded.family, "ipv4");
    assert.equal(decoded.address, "127.0.0.1");
    assert.equal(decoded.port, client.port);
    assert.equal(result.rinfo.port, target.port);
    assert.equal(result.message.length, 32);

    const metrics = await httpRequest(config.health.host, config.health.port, "/metrics");
    assert.equal(metrics.status, 200);
    assert.match(metrics.headers["content-type"], /^text\/plain; version=0\.0\.4/);
    assert.match(metrics.text, /^sovrel_stun_ready 1$/m);
    assert.match(metrics.text, /^sovrel_stun_udp_listeners\{family="ipv4"\} 1$/m);
    assert.match(metrics.text, /^sovrel_stun_responses_sent_total 1$/m);
    assert.match(metrics.text, /^sovrel_stun_bytes_sent_total 32$/m);
    assert.equal(metrics.text.includes("127.0.0.1"), false);
    assert.equal(metrics.text.includes(String(client.port)), false);
    assert.equal(metrics.text.includes(transactionId.toString("hex")), false);

    const missing = await httpRequest(config.health.host, config.health.port, "/unknown");
    assert.equal(missing.status, 404);
    const post = await httpRequest(config.health.host, config.health.port, "/healthz", {
      method: "POST",
    });
    assert.equal(post.status, 405);
    assert.equal(post.headers.allow, "GET");
  } finally {
    await client.close();
    await service.stop();
  }
});

test("IPv6 loopback observes the IPv6 endpoint and supports IPv6 local health", async (t) => {
  if (!(await ipv6LoopbackAvailable())) {
    t.skip("IPv6 loopback is unavailable on this host");
    return;
  }
  const config = await makeLoopbackConfig({
    ipv4: false,
    ipv6: true,
    healthHost: "::1",
  });
  const service = await startService(config);
  const client = await createUdpClient("ipv6");
  try {
    assert.deepEqual(await checkHealth(config), { ok: true, code: null });
    const transactionId = randomBytes(12);
    const target = udpTarget(config, "ipv6");
    const result = await client.exchange(
      buildBindingRequest(transactionId),
      target.host,
      target.port,
    );
    assert.ok(result?.message);
    const decoded = decodeBindingResponse(result.message);
    assert.deepEqual(decoded.transactionId, transactionId);
    assert.equal(decoded.family, "ipv6");
    assert.equal(decoded.address, "::1");
    assert.equal(decoded.port, client.port);
    assert.equal(result.message.length, 44);

    const metrics = await httpRequest(config.health.host, config.health.port, "/metrics");
    assert.match(metrics.text, /^sovrel_stun_udp_listeners\{family="ipv6"\} 1$/m);
    assert.match(metrics.text, /^sovrel_stun_bytes_sent_total 44$/m);
  } finally {
    await client.close();
    await service.stop();
  }
});

test("malformed, oversized, unsupported, and TURN messages are silently dropped", async () => {
  const config = await makeLoopbackConfig({
    ipv4: true,
    amplification: { maxRequestBytes: 64 },
  });
  const service = await startService(config);
  const client = await createUdpClient("ipv4");
  const target = udpTarget(config, "ipv4");
  try {
    const valid = await client.exchange(
      buildBindingRequest(randomBytes(12)),
      target.host,
      target.port,
    );
    assert.ok(valid?.message);

    const turnAllocate = buildMessage(0x0003, randomBytes(12)).message;
    assert.equal(await client.exchange(turnAllocate, target.host, target.port), null);
    assert.equal(
      await client.exchange(Buffer.alloc(8), target.host, target.port),
      null,
    );
    assert.equal(
      await client.exchange(Buffer.alloc(65), target.host, target.port),
      null,
    );
    const requiredAttribute = buildMessage(0x0001, randomBytes(12), [
      buildAttribute(0x0024, Buffer.alloc(4)),
    ]).message;
    assert.equal(
      await client.exchange(requiredAttribute, target.host, target.port),
      null,
    );

    await waitForMetric(config, "sovrel_stun_datagrams_received_total", 5);
    const metrics = await httpRequest(config.health.host, config.health.port, "/metrics");
    assert.match(metrics.text, /^sovrel_stun_dropped_total\{reason="malformed"\} 1$/m);
    assert.match(metrics.text, /^sovrel_stun_dropped_total\{reason="unsupported"\} 2$/m);
    assert.match(metrics.text, /^sovrel_stun_dropped_total\{reason="oversized"\} 1$/m);
    assert.match(metrics.text, /^sovrel_stun_responses_sent_total 1$/m);
    assert.equal(service.stats().bindingRequests, 1);
  } finally {
    await client.close();
    await service.stop();
  }
});

test("fixed response guard prevents unexpected amplification growth", async () => {
  const config = await makeLoopbackConfig({ ipv4: true });
  const service = new StunService({ config });
  service.config.amplification.maxResponseBytes = 20;
  let sent = false;
  service.handleDatagram(
    {
      send() {
        sent = true;
      },
    },
    buildBindingRequest(randomBytes(12)),
    { address: "127.0.0.1", port: 40000 },
    "ipv4",
  );
  assert.equal(sent, false);
  assert.equal(service.stats().dropped.amplification, 1);
});

test("per-source and global token buckets bound bursts without storing ports as identity", async () => {
  const perSourceConfig = await makeLoopbackConfig({
    ipv4: true,
    limits: {
      perSourcePacketsPerSecond: 1,
      perSourceBurst: 1,
      globalPacketsPerSecond: 1000,
      globalBurst: 1000,
    },
  });
  const perSourceService = await startService(perSourceConfig);
  const clientA = await createUdpClient("ipv4");
  const clientB = await createUdpClient("ipv4");
  const target = udpTarget(perSourceConfig, "ipv4");
  try {
    assert.ok(
      (await clientA.exchange(
        buildBindingRequest(randomBytes(12)),
        target.host,
        target.port,
      ))?.message,
    );
    assert.equal(
      await clientA.exchange(buildBindingRequest(randomBytes(12)), target.host, target.port),
      null,
    );
    assert.equal(
      await clientB.exchange(buildBindingRequest(randomBytes(12)), target.host, target.port),
      null,
    );
    const metrics = await httpRequest(
      perSourceConfig.health.host,
      perSourceConfig.health.port,
      "/metrics",
    );
    assert.match(metrics.text, /^sovrel_stun_rate_limited_total\{scope="source"\} 2$/m);
    assert.match(metrics.text, /^sovrel_stun_tracked_source_buckets 1$/m);
  } finally {
    await clientA.close();
    await clientB.close();
    await perSourceService.stop();
  }

  const globalConfig = await makeLoopbackConfig({
    ipv4: true,
    limits: {
      globalPacketsPerSecond: 1,
      globalBurst: 1,
      perSourcePacketsPerSecond: 100,
      perSourceBurst: 100,
    },
  });
  const globalService = await startService(globalConfig);
  const globalClient = await createUdpClient("ipv4");
  const globalTarget = udpTarget(globalConfig, "ipv4");
  try {
    assert.ok(
      (await globalClient.exchange(
        buildBindingRequest(randomBytes(12)),
        globalTarget.host,
        globalTarget.port,
      ))?.message,
    );
    assert.equal(
      await globalClient.exchange(
        buildBindingRequest(randomBytes(12)),
        globalTarget.host,
        globalTarget.port,
      ),
      null,
    );
    const metrics = await httpRequest(
      globalConfig.health.host,
      globalConfig.health.port,
      "/metrics",
    );
    assert.match(metrics.text, /^sovrel_stun_rate_limited_total\{scope="global"\} 1$/m);
  } finally {
    await globalClient.close();
    await globalService.stop();
  }
});

test("clean stop releases ports and a new instance recovers with fresh counters", async () => {
  const config = await makeLoopbackConfig({
    ipv4: true,
    limits: {
      perSourcePacketsPerSecond: 1,
      perSourceBurst: 1,
      globalPacketsPerSecond: 100,
      globalBurst: 100,
    },
  });
  const target = udpTarget(config, "ipv4");
  const first = await startService(config);
  const firstClient = await createUdpClient("ipv4");
  try {
    assert.ok(
      (await firstClient.exchange(
        buildBindingRequest(randomBytes(12)),
        target.host,
        target.port,
      ))?.message,
    );
    assert.equal(
      await firstClient.exchange(
        buildBindingRequest(randomBytes(12)),
        target.host,
        target.port,
      ),
      null,
    );
  } finally {
    await firstClient.close();
    await first.stop();
  }

  const second = await startService(config);
  const secondClient = await createUdpClient("ipv4");
  try {
    const response = await secondClient.exchange(
      buildBindingRequest(randomBytes(12)),
      target.host,
      target.port,
    );
    assert.ok(response?.message);
    assert.deepEqual(second.stats().dropped, {
      malformed: 0,
      unsupported: 0,
      oversized: 0,
      rate_limited: 0,
      amplification: 0,
    });
    assert.equal(second.stats().datagramsReceived, 1);
    assert.equal(second.stats().responsesSent, 1);
    assert.equal(second.stats().trackedSourceBuckets, 1);
  } finally {
    await secondClient.close();
    await second.stop();
  }
});

test("idle source buckets expire without requiring another datagram", async () => {
  const config = await makeLoopbackConfig({
    ipv4: true,
    limits: { sourceIdleTtlMs: 1000 },
  });
  let nowMs = 0;
  const service = await startService(config, { now: () => nowMs });
  const client = await createUdpClient("ipv4");
  const target = udpTarget(config, "ipv4");
  try {
    assert.ok(
      (await client.exchange(
        buildBindingRequest(randomBytes(12)),
        target.host,
        target.port,
      ))?.message,
    );
    assert.equal(service.stats().trackedSourceBuckets, 1);
    nowMs = 2000;
    const deadline = Date.now() + 1800;
    while (service.stats().trackedSourceBuckets !== 0 && Date.now() < deadline) {
      await delay(25);
    }
    assert.equal(service.stats().trackedSourceBuckets, 0);
  } finally {
    await client.close();
    await service.stop();
  }
});

function spawnNode(args, env) {
  const child = spawn(process.execPath, args, {
    cwd: stunDir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });
  return {
    child,
    output: () => ({ stdout, stderr }),
  };
}

async function waitForExit(child) {
  if (child.exitCode !== null) return child.exitCode;
  const [code] = await once(child, "exit");
  return code;
}

async function stopChild(child) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  const timeout = setTimeout(() => {
    if (child.exitCode === null) child.kill();
  }, 2000);
  try {
    await waitForExit(child);
  } finally {
    clearTimeout(timeout);
  }
}

test("CLI, healthcheck, and config check stay quiet and never log raw endpoints", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "stun-cli-"));
  const config = await makeLoopbackConfig({ ipv4: true });
  const configPath = path.join(dir, "stun.json");
  writeFileSync(configPath, JSON.stringify(config), "utf8");
  const env = { ...process.env, SOVREL_STUN_CONFIG_FILE: configPath };
  const serverScript = path.join(stunDir, "server.mjs");
  const healthScript = path.join(stunDir, "healthcheck.mjs");
  const transactionId = randomBytes(12);

  try {
    const check = spawnNode([serverScript, "--check-config"], env);
    assert.equal(await waitForExit(check.child), 0);
    const checkOutput = check.output();
    assert.equal(checkOutput.stderr, "");
    assert.equal(checkOutput.stdout.includes(configPath), false);
    assert.equal(checkOutput.stdout.includes("127.0.0.1"), false);
    const checkRecord = JSON.parse(checkOutput.stdout.trim());
    assert.equal(checkRecord.event, "stun_config_valid");
    assert.equal(Object.hasOwn(checkRecord, "listeners"), false);

    const server = spawnNode([serverScript], env);
    try {
      await waitForReady(config);
      const healthy = spawnNode([healthScript], env);
      assert.equal(await waitForExit(healthy.child), 0);
      assert.deepEqual(healthy.output(), { stdout: "", stderr: "" });

      const client = await createUdpClient("ipv4");
      const target = udpTarget(config, "ipv4");
      try {
        const response = await client.exchange(
          buildBindingRequest(transactionId),
          target.host,
          target.port,
        );
        assert.ok(response?.message);
        await waitForMetric(config, "sovrel_stun_responses_sent_total", 1);
      } finally {
        await client.close();
      }
    } finally {
      await stopChild(server.child);
    }
    await delay(50);
    const output = server.output();
    const records = output.stdout
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const started = records.find((record) => record.event === "stun_started");
    assert.ok(started);
    assert.equal(started.role, "stun-only");
    assert.equal(started.udpListeners, 1);
    assert.deepEqual(started.families, ["ipv4"]);
    assert.equal(Object.hasOwn(started, "listeners"), false);
    assert.equal(Object.hasOwn(started, "host"), false);
    assert.equal(Object.hasOwn(started, "port"), false);

    for (const combined of [output.stdout, output.stderr]) {
      assert.equal(combined.includes(configPath), false);
      assert.equal(combined.includes("127.0.0.1"), false);
      assert.equal(combined.includes(transactionId.toString("hex")), false);
      assert.equal(combined.includes(transactionId.toString("base64")), false);
    }

    const failedCheck = spawnNode([healthScript], env);
    assert.equal(await waitForExit(failedCheck.child), 1);
    const failureRecord = JSON.parse(failedCheck.output().stderr.trim());
    assert.equal(failureRecord.event, "stun_healthcheck_failed");
    assert.ok(["health_timeout", "healthcheck_failed"].includes(failureRecord.code));

    const missingEnv = { ...process.env };
    delete missingEnv.SOVREL_STUN_CONFIG_FILE;
    const missing = spawnNode([serverScript, "--check-config"], missingEnv);
    assert.equal(await waitForExit(missing.child), 2);
    const missingRecord = JSON.parse(missing.output().stderr.trim());
    assert.equal(missingRecord.code, "absolute_config_path_required");

    const missingPath = path.join(dir, "does-not-exist.json");
    const missingFile = spawnNode([serverScript, "--check-config"], {
      ...process.env,
      SOVREL_STUN_CONFIG_FILE: missingPath,
    });
    assert.equal(await waitForExit(missingFile.child), 2);
    const missingFileOutput = missingFile.output();
    assert.equal(missingFileOutput.stderr.includes(missingPath), false);
    assert.equal(JSON.parse(missingFileOutput.stderr.trim()).code, "config_unreadable");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
