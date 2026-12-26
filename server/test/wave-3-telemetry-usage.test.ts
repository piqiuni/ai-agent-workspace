import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-wave3-"));
process.env.CODEX_HUB_DATA = path.join(tempRoot, "data");
process.env.CODEX_HUB_SECRET = "wave-3-test-secret";
fs.mkdirSync(process.env.CODEX_HUB_DATA, { recursive: true });

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const {
  createPairingIntent,
  cancelActivePairingIntent,
  describeDevicePairing,
} = await import("../src/devicePairing.js");
const {
  sampleLocalGpu,
  resetLocalGpuCacheForTests,
  readLocalGpuSnapshotWithRefresh,
  localGpuRefreshPromiseForTests,
  WINDOWS_GPU_TIMEOUT_RETRY_TTL_MS,
  resolveNvidiaSmiCommand,
} = await import("../src/telemetryGpu.js");
const { resolveModelPrice } = await import("../src/usage/pricing.js");
const { sshOptions } = await import("../src/rpc/ssh.js");

test("telemetry script skips forced sleep 0.2 and host-remote-exec supports skipPathBootstrap", () => {
  const telemetrySrc = fs.readFileSync(
    path.resolve(import.meta.dirname, "..", "src", "telemetry.ts"),
    "utf8",
  );
  assert.doesNotMatch(telemetrySrc, /sleep 0\.2/);
  assert.match(telemetrySrc, /timeout 5 nvidia-smi/);

  const execSrc = fs.readFileSync(
    path.resolve(import.meta.dirname, "..", "src", "rpc", "host-remote-exec.ts"),
    "utf8",
  );
  assert.match(execSrc, /skipPathBootstrap\?: boolean/);
  assert.match(execSrc, /limits\.skipPathBootstrap\s*\?\s*remoteCommand/);

  const winSshSrc = fs.readFileSync(
    path.resolve(import.meta.dirname, "..", "src", "windowsSshTelemetry.ts"),
    "utf8",
  );
  assert.match(winSshSrc, /skipPathBootstrap:\s*true/);
  assert.match(winSshSrc, /controlMaster:\s*true/);

  const defaultArgs = sshOptions({ name: "h", kind: "ssh", sshTarget: "user@host" });
  assert.equal(defaultArgs.includes("ControlMaster=auto"), false);
  const muxArgs = sshOptions(
    { name: "h", kind: "ssh", sshTarget: "user@host" },
    10,
    { controlMaster: true },
  );
  if (process.platform === "win32") {
    assert.equal(muxArgs.includes("ControlMaster=auto"), false);
  } else {
    assert.equal(muxArgs.includes("ControlMaster=auto"), true);
  }
});

test("Windows GPU timeout uses short retry TTL, falls back to WMI util, and forceRefresh clears negative cache", async () => {
  resetLocalGpuCacheForTests();
  let nvidiaCalls = 0;
  let wmiCalls = 0;
  let typeperfCalls = 0;
  let wmiUtilCalls = 0;

  const runner = async (command: string, args: string[]) => {
    if (command === "nvidia-smi") {
      nvidiaCalls += 1;
      return { ok: false, stdout: "", timedOut: nvidiaCalls === 1 };
    }
    if (command === "typeperf") {
      typeperfCalls += 1;
      return { ok: false, stdout: "", timedOut: false };
    }
    if (command === "powershell.exe" && args.some((a) => a.includes("Win32_VideoController"))) {
      wmiCalls += 1;
      return {
        ok: true,
        stdout: JSON.stringify([{ Name: "Intel Arc 140T", AdapterRAM: 4293918720 }]),
        timedOut: false,
      };
    }
    if (command === "powershell.exe" && args.some((a) => a.includes("GPUEngine"))) {
      wmiUtilCalls += 1;
      return { ok: true, stdout: "34.5\r\n", timedOut: false };
    }
    return { ok: false, stdout: "", timedOut: false };
  };

  const t0 = 1_000_000;
  const first = await sampleLocalGpu({ platform: "win32", runner, now: t0, useCache: true });
  assert.equal(first?.name, "Intel Arc 140T");
  assert.equal(first?.percent, 34.5);
  assert.equal(nvidiaCalls, 1);
  assert.equal(typeperfCalls, 1);
  assert.equal(wmiUtilCalls, 1);

  // Past short timeout retry TTL: timed-out nvidia-smi retries, while failed non-timeout typeperf is skipped.
  await sampleLocalGpu({
    platform: "win32",
    runner,
    now: t0 + WINDOWS_GPU_TIMEOUT_RETRY_TTL_MS + 10,
    useCache: true,
  });
  assert.equal(nvidiaCalls, 2);
  assert.equal(wmiCalls, 1);
  assert.equal(typeperfCalls, 1, "unsupported non-timeout typeperf should be skipped after first failure");
  assert.equal(wmiUtilCalls, 2);

  // forceRefresh clears negative nvidia cache immediately.
  readLocalGpuSnapshotWithRefresh({
    platform: "win32",
    runner,
    now: t0 + WINDOWS_GPU_TIMEOUT_RETRY_TTL_MS + 20,
    forceRefresh: true,
  });
  await localGpuRefreshPromiseForTests();
  assert.equal(nvidiaCalls, 3);
  assert.equal(typeof resolveNvidiaSmiCommand("linux"), "string");
  resetLocalGpuCacheForTests();
});

test("cancelActivePairingIntent unblocks creating a new pairing intent immediately", () => {
  const user = dbMod.createUser({
    id: "wave3-pairing-user",
    username: "wave3-pairing-user",
    passwordHash: authMod.hashPassword("wave3-pass-123"),
    role: "admin",
  });
  const scope = [{ type: "provider", id: "codex" }];
  const first = createPairingIntent(user.id, scope, 10_000);
  assert.equal(first.ok, true);
  const blocked = createPairingIntent(user.id, scope, 10_001);
  assert.equal(blocked.ok, false);
  assert.equal(cancelActivePairingIntent(user.id, 10_002), true);
  assert.equal(describeDevicePairing(user.id, 10_003).pending, null);
  const second = createPairingIntent(user.id, scope, 10_004);
  assert.equal(second.ok, true);
});

test("builtin pricing catalog covers current GPT-5.4/5.3, Claude 4.6, and Gemini 4/3 models", () => {
  for (const model of [
    "gpt-5.4",
    "gpt-5.4-codex",
    "gpt-5.3",
    "gpt-5.3-codex",
    "gpt-5.2-codex",
    "gpt-5.1-codex",
    "claude-opus-4-6",
    "claude-sonnet-4-6",
    "claude-opus-4-5",
    "gemini-4-helium",
    "gemini-3-pro",
    "gemini-3-flash",
  ]) {
    const resolved = resolveModelPrice(model);
    assert.equal(resolved.source, "builtin", `expected builtin price for ${model}`);
    assert.ok(resolved.price !== null && resolved.price.inputPer1M > 0);
  }
  // Truly unknown models stay honestly unpriced.
  assert.equal(resolveModelPrice("completely-unknown-xyz-999").source, "none");
});
