import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  createWslRunner,
} from "./fixtures/ssh-service/remote-harness.mjs";
import {
  startWslSshdFixture,
  stopWslSshdFixture,
} from "./fixtures/ssh-service/wsl-sshd-fixture.mjs";
import {
  acpSessionSnapshot,
  cancelAcpPrompt,
  closeAllAcpSessions,
  createAcpSession,
  pendingAcpPermissionsFor,
  respondAcpPermission,
  setAcpConfigOption,
  startAcpPrompt,
} from "../server/dist/providers/acp.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, "fixtures/acp/agent-fixture.py");
const distro = process.env.AIAW_WSL_DISTRO || "Ubuntu-24.04";

function hasDistro() {
  if (process.platform !== "win32") return false;
  const result = spawnSync("wsl.exe", ["-l", "-q"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
  });
  if (result.error || result.status !== 0) return false;
  return String(result.stdout ?? "")
    .replaceAll("\u0000", "")
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .includes(distro);
}

async function waitFor(check, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(40);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

if (!hasDistro()) {
  console.log(`ACP SSH smoke skipped: WSL distro ${distro} is unavailable.`);
  process.exit(0);
}

let fixtureState = null;
try {
  fixtureState = await startWslSshdFixture({
    distro,
    allowTcpForwarding: false,
    timeoutMs: 60_000,
  });
  const runner = createWslRunner({ distro, user: "root" });
  const source = await readFile(fixture, "utf8");
  const encoded = Buffer.from(source).toString("base64");
  const target = `${fixtureState.remoteRoot}/acp_fixture.py`;
  const installed = runner.run([
    "sh",
    "-c",
    `printf '%s' '${encoded}' | base64 -d > '${target}' && chmod 0644 '${target}'`,
  ], { timeoutMs: 20_000 });
  assert.equal(installed.status, 0, String(installed.stderr ?? ""));

  process.env.CODEX_HUB_AGY_ACP_ARGS = JSON.stringify([target]);
  const userId = "acp-ssh-smoke";
  const host = {
    id: "acp-ssh-fixture-host",
    userId,
    config: {
      name: "ACP SSH fixture host",
      kind: "ssh",
      sshTarget: `${fixtureState.sshUser}@127.0.0.1`,
      sshPort: fixtureState.port,
      sshKeyPath: fixtureState.privateKeyPath,
      sshKnownHostsPath: fixtureState.knownHostsPath,
      agyBin: "python3",
      enabled: true,
    },
    createdAt: 0,
    updatedAt: 0,
  };

  const state = await createAcpSession(userId, host, fixtureState.remoteRoot);
  assert.match(state.acpSessionId, /^ssh-fixture-\d+$/);
  assert.equal(
    state.configOptions.find((entry) => entry.id === "thought_level")?.currentValue,
    "medium",
  );

  await startAcpPrompt(userId, host.id, state.canonicalId, "Run the SSH ACP smoke");
  try {
    await waitFor(
      () => pendingAcpPermissionsFor(userId, host.id).length === 1,
      "SSH ACP permission",
    );
  } catch (error) {
    console.log("SSH ACP debug:", {
      stderr: state.adapter.stderrSummary,
      status: acpSessionSnapshot(state).session.status,
      turns: acpSessionSnapshot(state).turns,
    });
    throw error;
  }
  const pending = pendingAcpPermissionsFor(userId, host.id)[0];
  assert.equal(
    await respondAcpPermission(userId, host.id, pending.requestId, "approved"),
    "ok",
  );
  await waitFor(
    () => acpSessionSnapshot(state).session.status === "idle",
    "SSH ACP completion",
  );
  const snapshot = acpSessionSnapshot(state);
  assert.equal(snapshot.usage?.used, 61_000);
  assert.equal(snapshot.usage?.steps, 1);
  assert.equal(
    snapshot.turns[0]?.items.some(
      (entry) => entry.type === "agentMessage" && entry.text?.includes("SSH ACP"),
    ),
    true,
  );

  const options = await setAcpConfigOption(
    userId,
    host.id,
    state.canonicalId,
    "thought_level",
    "high",
  );
  assert.equal(
    options.find((entry) => entry.id === "thought_level")?.currentValue,
    "high",
  );

  await startAcpPrompt(userId, host.id, state.canonicalId, "/long remote cancel");
  assert.deepEqual(cancelAcpPrompt(userId, host.id, state.canonicalId), { ok: true });
  await waitFor(
    () => acpSessionSnapshot(state).turns.at(-1)?.status === "cancelled",
    "SSH ACP cancellation",
  );
  console.log("ACP SSH smoke passed: real ssh stdio, approval, usage, config and cancel.");
} finally {
  delete process.env.CODEX_HUB_AGY_ACP_ARGS;
  closeAllAcpSessions();
  if (fixtureState) await stopWslSshdFixture(fixtureState);
}
