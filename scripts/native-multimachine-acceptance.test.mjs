import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  ACCEPTANCE_RUN_GATE_ENV,
  assessNativeAcceptanceConfiguration,
  parseNativeAcceptanceArgs,
  readAcceptanceEnvFile,
  sanitizeDiagnosticText,
} from "./native-multimachine-acceptance-config.mjs";
import {
  runNativeMultimachineAcceptance,
} from "./native-multimachine-acceptance.mjs";
import {
  AcceptanceApiError,
  createAcceptanceApiClient,
  validateMessageResponse,
  validateProjectionResponse,
  validateTrustedTps,
} from "./native-multimachine-api.mjs";
import { buildPopoutSessionUrl } from "./native-multimachine-ui.mjs";
import { buildRawTunnelArgs } from "./native-multimachine-tunnels.mjs";

async function fixture(t, { env = {}, secret = "fixture-gateway-secret" } = {}) {
  const runId = randomBytes(8).toString("hex");
  const chainId = randomBytes(8).toString("hex");
  const base = await mkdtemp(path.join(os.tmpdir(), "aiaw-native-acceptance-"));
  const primaryRoot = path.join(base, `ai-agent-workspace-tier2-${runId}`);
  const chainRoot = path.join(base, `ai-agent-workspace-tier2-${chainId}`);
  for (const root of [primaryRoot, chainRoot]) {
    await mkdir(path.join(root, "ssh"), { recursive: true, mode: 0o700 });
    await writeFile(path.join(root, "ssh", "id_ed25519"), "fixture-private-key\n", { mode: 0o600 });
    const host = root === primaryRoot ? "tier2.test.example" : "chain.test.example";
    await writeFile(
      path.join(root, "ssh", "known_hosts"),
      `${host} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFIXTURE\n`,
      { mode: 0o600 },
    );
  }
  const primaryEnv = path.join(base, "primary.env");
  const chainEnv = path.join(base, "chain.env");
  await writeFile(primaryEnv, [
    "CODEX_SSH_TIER2_HOST=tier2.test.example",
    "CODEX_SSH_TIER2_USER=aiaw-test",
    `CODEX_SSH_TIER2_ROOT=${primaryRoot}`,
    `CODEX_SSH_TIER2_REMOTE_ROOT=/home/aiaw-test/.cache/ai-agent-workspace-tier2-${runId}`,
    `CODEX_SSH_TIER2_BRANCH=tier2/acceptance-${runId}`,
    "CODEX_SSH_TIER2_APP_SERVER=managed-websocket",
    "CODEX_SSH_TIER2_MODEL_MODE=none",
  ].join("\n") + "\n");
  await writeFile(chainEnv, [
    "CODEX_SSH_TIER2_HOST=chain.test.example",
    "CODEX_SSH_TIER2_USER=aiaw-test",
    `CODEX_SSH_TIER2_ROOT=${chainRoot}`,
    `CODEX_SSH_TIER2_REMOTE_ROOT=/home/aiaw-test/.cache/ai-agent-workspace-tier2-${chainId}`,
    `CODEX_SSH_TIER2_BRANCH=tier2/chain-${chainId}`,
    "CODEX_SSH_TIER2_APP_SERVER=managed-websocket",
    "CODEX_SSH_TIER2_MODEL_MODE=none",
  ].join("\n") + "\n");
  const packagePath = path.join(base, "Sovrel_0.1.93_x64_en-US.msi");
  const packageBytes = Buffer.from("fixture-msi");
  await writeFile(packagePath, packageBytes);
  const secretFile = path.join(base, "gateway-secret.txt");
  await writeFile(secretFile, `${secret}\n`, { mode: 0o600 });
  const evidenceDir = path.join(base, "evidence");
  const options = {
    mode: "run",
    profile: primaryEnv,
    chainProfile: chainEnv,
    packagePath,
    expectedSha256: createHash("sha256").update(packageBytes).digest("hex"),
    evidenceDir,
    runId,
    gatewaySecretFile: secretFile,
    gatewayPort: 19_123,
    timeoutMs: 30_000,
    sshTimeoutMs: 20_000,
    browserChannel: null,
    keep: false,
    json: false,
    help: false,
  };
  const mergedEnv = {
    CODEX_SSH_TIER2_ALLOW_NETWORK: "1",
    [ACCEPTANCE_RUN_GATE_ENV]: "1",
    ...env,
  };
  t.after(async () => {
    await rm(base, { recursive: true, force: true });
  });
  return { base, options, env: mergedEnv, secret, runId, primaryEnv, chainEnv, evidenceDir };
}

function fakeRuntime(calls, overrides = {}) {
  const state = {
    hostId: "host-1",
    sessionId: "session-1",
    workspaceId: "workspace-1",
    target: {
      identity: {
        hostId: "host-1",
        providerId: "codex",
        agentGeneration: "agent-generation:v1:fixture",
        sessionId: "session-1",
      },
    },
  };
  return {
    async assessPreflight() {
      calls.push("preflight");
      return {
        ok: true,
        primary: { ok: true, issues: [], network: { allowed: true, connected: true } },
        chain: { ok: true, issues: [], network: { allowed: true, connected: true } },
      };
    },
    async prepareGateway() {
      calls.push("prepare");
      return {
        runtimeRoot: path.join("/tmp", "runtime-fixture"),
        tempBase: "/tmp",
        evidenceDir: "/tmp/evidence-fixture",
        gatewayDir: "/tmp/gateway-fixture",
        dataDir: "/tmp/data-fixture",
        unrelatedCwd: "/tmp/unrelated-fixture",
      };
    },
    async startGateway() {
      calls.push("gateway");
      return {
        baseUrl: "http://127.0.0.1:19123",
        port: 19_123,
        client: { fixture: true },
        health: { ok: true, product: "ai-agent-workspace", version: "0.1.93" },
        staticUi: { assets: 2, assetFailures: [] },
        auth: { setupRequired: true },
        process: { id: 42 },
        async stop() {},
      };
    },
    async runTunnels() {
      calls.push("tunnels");
      return {
        ok: true,
        direct: { ok: true, attempted: true, markerMatched: true, seconds: 0.2, name: "direct" },
        chained: { ok: true, attempted: true, markerMatched: true, seconds: 0.4, name: "proxyjump", hops: 2 },
        product: { oneHopOnly: true, multiHopSupported: false, declaredCapability: "one-hop" },
      };
    },
    async runHost() {
      calls.push("host");
      return {
        ...state,
        hostStatus: "online",
        sshReachable: true,
        compatibility: { status: "compatible" },
        telemetry: { status: "fresh" },
        workspaceVerified: true,
      };
    },
    async runInterrupt() {
      calls.push("interrupt");
      return { recoveryProved: true, terminalPhase: "canceled", hostOnline: true };
    },
    async runUi() {
      calls.push("ui");
      return {
        ok: true,
        messageId: "message-1",
        finalText: "ACCEPT-742",
        finalTextBytes: 10,
        receipt: "queued",
        initialSettlement: null,
        tps: { labelsPresent: true, available: true },
        sessionTextConverged: true,
        pageErrors: [],
        consoleErrors: [],
        failedRequests: [],
        screenshots: ["/tmp/evidence-fixture/session.png"],
      };
    },
    async verifyApi() {
      calls.push("verify");
      return {
        ok: true,
        converged: true,
        tps: { present: true, available: true, metrics: {} },
        message: {
          checks: {
            receiptKnown: true,
            settlementTerminal: true,
            finalTextMatches: true,
          },
          settlementState: "completed",
          finalText: "ACCEPT-742",
        },
        projection: {
          checks: { orderedSequences: true, hasIdleSnapshot: true, completedBeforeIdle: true },
          finalText: "ACCEPT-742",
        },
        detail: { ok: true },
        sse: { ok: true },
        finalTextBytes: 10,
      };
    },
    async cleanup() {
      calls.push("cleanup");
      return {
        gatewayStopped: true,
        gatewayGraceful: true,
        portReleased: true,
        tunnelsStopped: true,
        runtimeRootRemoved: true,
      };
    },
    ...overrides,
  };
}

test("acceptance arguments default to dry-run and fail closed on explicit inputs", () => {
  const base = ["--profile", "p.env", "--chain-profile", "c.env", "--package", "Sovrel_0.1.93_x64_en-US.msi"];
  assert.equal(parseNativeAcceptanceArgs(base).mode, "dry-run");
  assert.throws(() => parseNativeAcceptanceArgs(["--package", "x.msi"]), /--profile/);
  assert.throws(() => parseNativeAcceptanceArgs([...base, "--gateway-port", "8060"]), /8060/);
  assert.throws(() => parseNativeAcceptanceArgs([...base, "--expected-sha256", "abc"]), /64 hexadecimal/);
  assert.throws(() => parseNativeAcceptanceArgs([...base, "--run"]), /--expected-sha256/);
  assert.throws(
    () => parseNativeAcceptanceArgs([...base, "--run", "--expected-sha256", "a".repeat(64)]),
    /--evidence-dir/,
  );
  const parsed = parseNativeAcceptanceArgs([
    ...base,
    "--run",
    "--expected-sha256",
    "A".repeat(64),
    "--evidence-dir",
    "evidence",
    "--run-id",
    "01234567",
    "--gateway-secret-file",
    "secret.txt",
  ]);
  assert.equal(parsed.mode, "run");
  assert.equal(parsed.expectedSha256, "a".repeat(64));
  assert.equal(parsed.gatewaySecretFile, "secret.txt");
});

test("env files reject inline secrets and diagnostics redact credentials and local paths", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "aiaw-native-env-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "acceptance.env");
  await writeFile(file, [
    "SOVREL_MULTIMACHINE_ACCEPTANCE_API_TOKEN=inline",
    "NOT_ALLOWED=value",
    "CODEX_SSH_TIER2_HOST=tier2.test.example",
  ].join("\n"));
  const parsed = await readAcceptanceEnvFile(file);
  assert.equal(parsed.issues.some((entry) => entry.code === "env_unknown_key"), true);
  assert.equal(parsed.issues.some((entry) => entry.code === "inline_secret_forbidden"), true);
  assert.equal(parsed.values.CODEX_SSH_TIER2_HOST, "tier2.test.example");

  const sanitized = sanitizeDiagnosticText(
    "Bearer abc123secret ch_session=cookie-value C:\\Users\\alice\\repo\\file.txt /home/alice/key",
  );
  assert.equal(sanitized.includes("abc123secret"), false);
  assert.equal(sanitized.includes("cookie-value"), false);
  assert.equal(sanitized.includes("alice"), false);
});

test("configuration accepts explicit profile paths and refuses run without both gates", async (t) => {
  const values = await fixture(t);
  const ready = await assessNativeAcceptanceConfiguration(values.options, {
    env: values.env,
    cwd: values.base,
    platform: "win32",
  });
  assert.equal(ready.ready, true);
  assert.equal(ready.gates.profileValid, true);
  assert.equal(ready.gates.chainProfileValid, true);
  assert.equal(ready.gates.packageValid, true);
  assert.equal(ready.context.secretFile, values.options.gatewaySecretFile);

  const closed = await assessNativeAcceptanceConfiguration(values.options, {
    env: { CODEX_SSH_TIER2_ALLOW_NETWORK: "1" },
    cwd: values.base,
    platform: "win32",
  });
  assert.equal(closed.ready, false);
  assert.equal(closed.issues.some((entry) => entry.code === "run_gate_closed"), true);
});

test("orchestrator runs one ordered workflow and publishes sanitized evidence", async (t) => {
  const values = await fixture(t);
  const calls = [];
  const report = await runNativeMultimachineAcceptance(values.options, {
    env: values.env,
    cwd: values.base,
    platform: "win32",
    runtime: fakeRuntime(calls),
  });
  assert.equal(report.ok, true);
  assert.equal(report.accepted, true);
  assert.deepEqual(calls, [
    "preflight",
    "prepare",
    "gateway",
    "tunnels",
    "host",
    "interrupt",
    "ui",
    "verify",
    "cleanup",
  ]);
  assert.equal(report.topology.product.oneHopOnly, true);
  assert.equal(report.topology.product.multiHopSupported, false);
  assert.equal(report.evidence.reportFile, "report.json");
  assert.equal(report.api.message.finalText, undefined);
  assert.equal(report.api.projection.finalText, undefined);
  const evidence = await readFile(path.join(values.evidenceDir, "report.json"), "utf8");
  assert.equal(evidence.includes(values.secret), false);
  assert.equal(evidence.includes("fixture-private-key"), false);
});

test("orchestrator stops on the first failed stage and still cleans up", async (t) => {
  const values = await fixture(t);
  const calls = [];
  const runtime = fakeRuntime(calls, {
    async runTunnels() {
      calls.push("tunnels");
      throw new AcceptanceApiError("proxyjump refused at C:\\secret\\key.pem", {
        stage: "topology",
        code: "chained_tunnel_failed",
      });
    },
  });
  const report = await runNativeMultimachineAcceptance(values.options, {
    env: values.env,
    cwd: values.base,
    platform: "win32",
    runtime,
  });
  assert.equal(report.accepted, false);
  assert.equal(report.ok, false);
  assert.deepEqual(calls, ["preflight", "prepare", "gateway", "tunnels", "cleanup"]);
  assert.equal(report.issues.some((entry) => entry.code === "chained_tunnel_failed"), true);
  assert.equal(report.issues.some((entry) => entry.message.includes("secret")), false);
});

test("run gate refusal happens before the runtime is invoked", async (t) => {
  const values = await fixture(t);
  const calls = [];
  const report = await runNativeMultimachineAcceptance(values.options, {
    env: { CODEX_SSH_TIER2_ALLOW_NETWORK: "1" },
    cwd: values.base,
    platform: "win32",
    runtime: fakeRuntime(calls),
  });
  assert.equal(report.accepted, false);
  assert.deepEqual(calls, []);
  assert.equal(report.issues.some((entry) => entry.code === "run_gate_closed"), true);
});

test("raw SSH tunnel arguments are pinned and distinguish direct from ProxyJump", () => {
  const primary = {
    user: "aiaw-test",
    host: "primary.example",
    port: 2222,
    sshKeyPath: "/tmp/primary-key",
    knownHostsPath: "/tmp/primary-known",
  };
  const chain = {
    user: "aiaw-test",
    host: "chain.example",
    port: 2200,
    sshKeyPath: "/tmp/chain-key",
    knownHostsPath: "/tmp/chain-known",
  };
  const direct = buildRawTunnelArgs({
    target: primary,
    localPort: 19001,
    remotePort: 19002,
    knownHostsPath: primary.knownHostsPath,
    keyPaths: [primary.sshKeyPath],
  });
  assert.ok(direct.includes("StrictHostKeyChecking=yes"));
  assert.ok(direct.includes("ExitOnForwardFailure=yes"));
  assert.ok(direct.includes("IdentitiesOnly=yes"));
  assert.equal(direct.includes("-J"), false);
  assert.ok(direct.includes("-L"));

  const chained = buildRawTunnelArgs({
    target: chain,
    jump: primary,
    localPort: 19003,
    remotePort: 19004,
    knownHostsPath: "/tmp/combined-known",
    keyPaths: [primary.sshKeyPath, chain.sshKeyPath],
  });
  assert.ok(chained.includes("-J"));
  assert.ok(chained.includes("aiaw-test@primary.example:2222"));
  assert.ok(chained.includes(chain.sshKeyPath));
  const staged = buildRawTunnelArgs({
    target: { ...chain, host: "127.0.0.1", port: 19100 },
    localPort: 19005,
    remoteHost: "106.0.0.1",
    remotePort: 2222,
    knownHostsPath: "/tmp/combined-known",
    keyPaths: [chain.sshKeyPath],
    hostKeyAlias: `[${chain.host}]:${chain.port}`,
  });
  assert.ok(staged.includes("HostKeyAlias=[chain.example]:2200"));
  assert.ok(staged.includes("127.0.0.1:19005:106.0.0.1:2222"));
});

test("acceptance API skips local-owner login while preserving session setup", async () => {
  const calls = [];
  const localOwner = createAcceptanceApiClient("http://acceptance.test", {
    fetcher: async (url, init) => {
      calls.push(`${init.method ?? "GET"} ${new URL(url).pathname}`);
      return new Response(JSON.stringify({ required: false, localOwnerMode: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  assert.deepEqual(
    await localOwner.setupAndLogin({ username: "local-owner", password: "fixture-password" }),
    { setupRequired: false, authMode: "local-owner" },
  );
  assert.deepEqual(calls, ["GET /api/auth/setup-status"]);

  calls.length = 0;
  const session = createAcceptanceApiClient("http://acceptance.test", {
    fetcher: async (url, init) => {
      const pathname = new URL(url).pathname;
      calls.push(`${init.method ?? "GET"} ${pathname}`);
      const body = pathname === "/api/auth/setup-status"
        ? { required: true, localOwnerMode: false }
        : { ok: true };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  assert.deepEqual(
    await session.setupAndLogin({ username: "acceptance", password: "fixture-password" }),
    { setupRequired: true, authMode: "session" },
  );
  assert.deepEqual(calls, [
    "GET /api/auth/setup-status",
    "POST /api/auth/setup",
    "POST /api/auth/login",
  ]);
});

test("API validators require receipt separation, ordered projections, final text, and all TPS inputs", () => {
  const projection = validateProjectionResponse({
    snapshot: {
      session: { status: "idle" },
      turns: [{ items: [{ type: "agentMessage", text: "ACCEPT-742" }] }],
      projection: { phase: "idle", activeTurnId: null, watermark: 3 },
    },
    events: [
      { envelope: { type: "turn.completed", terminal: true, terminalEvidence: "final_assistant", sequence: 1 } },
      { envelope: { type: "final", terminal: true, terminalEvidence: "final_assistant", sequence: 2 } },
      { envelope: { type: "status", phase: "idle", sequence: 3 } },
    ],
    nextCursor: 3,
  }, "ACCEPT-742");
  assert.equal(projection.ok, true);
  assert.equal(projection.checks.orderedSequences, true);

  const outOfOrder = validateProjectionResponse({
    snapshot: {
      session: { status: "running" },
      turns: [],
      projection: { phase: "executing", activeTurnId: "turn-1", watermark: 2 },
    },
    events: [
      { envelope: { type: "final", terminal: true, sequence: 2 } },
      { envelope: { type: "status", phase: "idle", sequence: 1 } },
    ],
    nextCursor: 2,
  });
  assert.equal(outOfOrder.ok, false);

  const message = validateMessageResponse({
    receipt: { state: "queued" },
    settlement: { state: "completed", finalActivity: { text: "ACCEPT-742" } },
  }, {
    terminal: true,
    events: [
      { sequence: 1, type: "delivery.queued", receiptState: "queued" },
      { sequence: 2, type: "settlement.completed", settlementState: "completed", finalActivity: { text: "ACCEPT-742" } },
    ],
  }, "ACCEPT-742");
  assert.equal(message.ok, true);
  assert.equal(message.checks.receiptNotCompletion, true);

  const tps = validateTrustedTps({
    trustedTps: {
      provider: { value: 20, state: "available", source: "provider_usage" },
      display: { value: 10, state: "available", source: "client_stream" },
      endToEnd: { value: 5, state: "available", source: "client_dispatch_terminal" },
    },
  });
  assert.equal(tps.present, true);
  assert.equal(tps.available, true);
  const honestPartial = validateTrustedTps({
    trustedTps: {
      provider: {
        value: null,
        state: "unavailable",
        source: "provider_usage",
        reason: "missing_provider_usage",
      },
      display: {
        value: null,
        state: "unavailable",
        source: "client_stream",
        reason: "insufficient_display_interval",
      },
      endToEnd: {
        value: 1.2,
        state: "available",
        source: "client_dispatch_terminal",
        tokens: 43,
        windowMs: 35_000,
      },
    },
  });
  assert.equal(honestPartial.present, true);
  assert.equal(honestPartial.available, false);
  assert.equal(honestPartial.requiredAvailable, true);
  assert.equal(honestPartial.metrics.display.reason, "insufficient_display_interval");
  assert.equal(validateTrustedTps({ trustedTps: { provider: null } }).present, false);
});

test("popout UI URL carries only stable host/session identity", () => {
  const url = new URL(buildPopoutSessionUrl("http://127.0.0.1:19123", "host-1", "session 2"));
  assert.equal(url.searchParams.get("mode"), "popout");
  assert.equal(url.searchParams.get("host"), "host-1");
  assert.equal(url.searchParams.get("session"), "session 2");
});
