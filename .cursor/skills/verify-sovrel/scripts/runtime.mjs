import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { promises as fsp } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { currentCommit } from "./build-stamp.mjs";
import { LOOPBACK_HOST } from "./ownership.mjs";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
export const loopbackHost = LOOPBACK_HOST;

export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function freePort() {
  const server = createServer();
  server.listen(0, loopbackHost);
  await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise((resolve) => server.close(resolve));
  assert.ok(port > 0, "could not reserve a loopback port");
  return port;
}

export async function http(url, options = {}, timeoutMs = 8_000) {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // Non-JSON bodies are retained for the caller to diagnose.
  }
  return { response, status: response.status, text, json };
}

export async function gitHead() {
  return currentCommit(repoRoot);
}

export async function packageVersion() {
  const pkg = JSON.parse(await fsp.readFile(path.join(repoRoot, "package.json"), "utf8"));
  return String(pkg.version);
}

export async function processCommandLine(pid) {
  if (process.platform === "win32") {
    const script = [
      `Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"`,
      "| Select-Object -ExpandProperty CommandLine",
    ].join(" ");
    const { stdout } = await execFileAsync(
      "pwsh",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true },
    );
    return stdout.trim();
  }
  const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "command="], {
    windowsHide: true,
  });
  return stdout.trim();
}

export async function fileTail(filePath, maxBytes = 8_192) {
  try {
    const stat = await fsp.stat(filePath);
    const length = Math.min(stat.size, maxBytes);
    const handle = await fsp.open(filePath, "r");
    try {
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, stat.size - length);
      return buffer.toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return "";
  }
}

export async function waitForHealth(state) {
  let lastError = "";
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (state.pid && !processAlive(state.pid)) {
      lastError = "Gateway process exited before becoming ready";
      break;
    }
    try {
      const result = await http(`${state.url}/api/health`, {}, 1_500);
      if (
        result.status === 200 &&
        result.json?.ok === true &&
        result.json?.product === "ai-agent-workspace"
      ) {
        return result.json;
      }
      lastError = `health returned ${result.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await delay(200);
  }
  const tail = await fileTail(path.join(state.dataDir, "gateway.log"));
  throw new Error(`Gateway did not become ready: ${lastError}\n${tail}`);
}

export async function loginApi(state, password = state.adminPassword) {
  const result = await http(`${state.url}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: state.adminUser, password }),
  });
  assert.equal(result.status, 200, `isolated API login returned ${result.status}`);
  const setCookie = result.response.headers.get("set-cookie") ?? "";
  const cookie = setCookie.split(";", 1)[0];
  assert.ok(cookie.startsWith("ch_session="), "Gateway did not issue an isolated session");
  return cookie;
}

export async function removeOwnedScratch(state) {
  const tempRoot = await fsp.realpath(os.tmpdir());
  for (const [dir, expected] of [
    [state.dataDir, "sovrel-verify-data-"],
    [state.workspaceRoot, "sovrel-verify-workspace-"],
    [state.homeDir, "sovrel-verify-home-"],
  ]) {
    const target = await fsp.realpath(dir);
    assert.equal(path.dirname(target), tempRoot, "temporary directory escaped the OS temp root");
    assert.ok(
      path.basename(target).startsWith(expected),
      "temporary directory prefix does not match the verification helper",
    );
    await fsp.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
