/**
 * Node-side lifecycle harness for the remote HMR fixture.
 *
 * It starts and stops `remote_hmr_fixture.py` on a selected target (local
 * process, WSL distro, or a dedicated SSH account), reads `server.json` from
 * the remote run root, and removes only a verified per-run root.
 *
 * The harness never talks to the Hub, never forwards ports, and never reads
 * the user's default SSH state for SSH targets: callers pass an explicit test
 * key and known_hosts file.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { spawnSyncCaptured } from "../../file-backed-process-capture.mjs";

export const REMOTE_RUN_PREFIX = "aiaw-ssh-service-hmr-";
export const REMOTE_RUN_ID_RE = /^[a-f0-9]{16}$/;
export const REMOTE_ROOT_RE =
  /^\/(?:[A-Za-z0-9._-]+\/)*aiaw-ssh-service-hmr-[a-f0-9]{16}$/;
export const REMOTE_BASE_RE = /^\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/;
export const FIXTURE_SUBPROTOCOL = "vite-hmr";
export const FIXTURE_WS_PATH = "/hmr";

const HOST_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const DISTRO_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_OUTPUT_BYTES = 16 * 1024;

export class HarnessError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "HarnessError";
    this.details = details;
  }
}

export function posixQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function remoteCommand(argv) {
  return argv.map((entry) => posixQuote(entry)).join(" ");
}

function tail(text, limit = MAX_OUTPUT_BYTES) {
  const value = String(text ?? "");
  return value.length > limit ? value.slice(-limit) : value;
}

function normalize(result) {
  return {
    status: result.status,
    signal: result.signal,
    stdout: String(result.stdout ?? ""),
    stderr: String(result.stderr ?? ""),
    error: result.error ?? null,
  };
}

function assertNoControlCharacters(value, label) {
  const text = String(value ?? "");
  if (!text || /[\u0000-\u001f\u007f\s]/.test(text)) {
    throw new HarnessError(`${label} must be a non-empty path without whitespace or control characters`);
  }
}

export function assertRemoteBase(baseDir) {
  const value = String(baseDir ?? "");
  if (!REMOTE_BASE_RE.test(value) || value.includes("..")) {
    throw new HarnessError("remote base must be an absolute POSIX path without '..'", { baseDir: value });
  }
  const segments = value.split("/").filter(Boolean);
  if (segments.some((segment) => segment === ".codex" || segment === ".ssh")) {
    throw new HarnessError("remote base must not point at .codex or .ssh", { baseDir: value });
  }
  return value;
}

export function assertRemoteRunRoot(runRoot) {
  const value = String(runRoot ?? "");
  if (!REMOTE_ROOT_RE.test(value) || value.includes("..")) {
    throw new HarnessError(
      `remote run root must end with ${REMOTE_RUN_PREFIX}<16 hex characters>`,
      { runRoot: value },
    );
  }
  return value;
}

export function resolveRemoteRunRoot({ runner, baseDir, runId } = {}) {
  assert.ok(runner?.posixPaths, "resolveRemoteRunRoot needs a POSIX runner");
  const id = runId ?? randomBytes(8).toString("hex");
  if (!REMOTE_RUN_ID_RE.test(String(id))) {
    throw new HarnessError("run id must be 16 lowercase hex characters", { runId: id });
  }
  let base = baseDir;
  if (!base) {
    const home = checkout(
      runner.run(["sh", "-c", 'printf "%s" "$HOME"'], { timeoutMs: 15_000 }),
      "reading the remote home directory",
    ).stdout.trim();
    if (!home.startsWith("/") || home.includes("\n")) {
      throw new HarnessError(`remote home is not an absolute POSIX path: ${JSON.stringify(home)}`);
    }
    base = `${home}/.cache`;
  }
  assertRemoteBase(base);
  const runRoot = `${base}/${REMOTE_RUN_PREFIX}${id}`;
  return assertRemoteRunRoot(runRoot);
}

function checkout(result, label) {
  if (result.error || result.status !== 0) {
    throw new HarnessError(
      `${label} failed (exit ${result.status ?? "unknown"})`,
      { stderr: tail(result.stderr), stdout: tail(result.stdout) },
    );
  }
  return result;
}

function attachOutput(child) {
  const output = { stdout: "", stderr: "" };
  child.stdout?.on("data", (chunk) => {
    output.stdout = tail(output.stdout + chunk.toString());
  });
  child.stderr?.on("data", (chunk) => {
    output.stderr = tail(output.stderr + chunk.toString());
  });
  return output;
}

export function createLocalRunner() {
  return {
    name: "local",
    posixPaths: false,
    run(argv, options = {}) {
      const result = spawnSync(argv[0], argv.slice(1), {
        encoding: "utf8",
        windowsHide: true,
        timeout: options.timeoutMs ?? 15_000,
        maxBuffer: MAX_FILE_BYTES,
      });
      return normalize(result);
    },
    spawn(argv, options = {}) {
      return spawn(argv[0], argv.slice(1), {
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        ...options,
      });
    },
    async readText(file) {
      return fs.promises.readFile(file, "utf8");
    },
  };
}

export function createWslRunner({ distro = "Ubuntu-24.04", user, wsl = "wsl.exe" } = {}) {
  if (!DISTRO_RE.test(String(distro))) {
    throw new HarnessError("WSL distro name contains unsupported characters", { distro });
  }
  if (user !== undefined && !USER_RE.test(String(user))) {
    throw new HarnessError("WSL user must be a plain lowercase account name", { user });
  }
  const base = ["-d", distro, ...(user ? ["-u", user] : []), "--"];
  return {
    name: `wsl:${distro}${user ? `@${user}` : ""}`,
    posixPaths: true,
    argv(argv) {
      return [wsl, ...base, ...argv];
    },
    run(argv, options = {}) {
      const command = argv[0] === "sh" && argv[1] === "-c" && typeof argv[2] === "string"
        ? [
            "sh",
            "-c",
            `printf '%s' ${Buffer.from(argv[2]).toString("base64")} | base64 -d | sh`,
          ]
        : argv;
      return normalize(spawnSync(wsl, [...base, ...command], {
        encoding: "utf8",
        windowsHide: true,
        timeout: options.timeoutMs ?? 15_000,
        maxBuffer: MAX_FILE_BYTES,
      }));
    },
    spawn(argv, options = {}) {
      return spawn(wsl, [...base, ...argv], {
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        ...options,
      });
    },
    async readText(file) {
      return checkout(this.run(["cat", file]), `reading ${file}`).stdout;
    },
  };
}

/**
 * Build an SSH runner for a dedicated test account. Default user SSH state is
 * refused: the caller must pass an explicit key and known_hosts file.
 */
export function createSshRunner({
  host,
  user,
  port,
  keyPath,
  knownHostsPath,
  connectTimeout = 8,
} = {}) {
  if (!HOST_RE.test(String(host ?? "")) || String(host).includes("@")) {
    throw new HarnessError("SSH host must be a plain hostname or IP without a user", { host });
  }
  if (!USER_RE.test(String(user ?? ""))) {
    throw new HarnessError("SSH user must be a plain lowercase test account", { user });
  }
  if (user === "root") {
    throw new HarnessError("root is not an isolated SSH test account", { user });
  }
  for (const [label, value] of [["SSH key", keyPath], ["known_hosts", knownHostsPath]]) {
    if (!value || !path.isAbsolute(String(value))) {
      throw new HarnessError(`${label} path must be absolute`, { path: value });
    }
    const resolved = path.resolve(String(value));
    const defaultSsh = path.join(os.homedir(), ".ssh");
    const relative = path.relative(defaultSsh, resolved);
    if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
      throw new HarnessError(`${label} must not live in the user's default ~/.ssh`, { path: value });
    }
  }
  if (!Number.isInteger(connectTimeout) || connectTimeout < 1 || connectTimeout > 60) {
    throw new HarnessError("connectTimeout must be an integer in 1..60 seconds");
  }

  const options = [
    "-F", process.platform === "win32" ? "NUL" : "/dev/null",
    "-T",
    "-o", "BatchMode=yes",
    "-o", `ConnectTimeout=${connectTimeout}`,
    "-o", "StrictHostKeyChecking=yes",
    "-o", `UserKnownHostsFile=${knownHostsPath}`,
    "-i", keyPath,
    "-o", "IdentitiesOnly=yes",
  ];
  if (port !== undefined && port !== null) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new HarnessError("SSH port must be an integer in 1..65535", { port });
    }
    options.push("-p", String(port));
  }
  const target = `${user}@${host}`;

  return {
    name: `ssh:${target}${port ? `:${port}` : ""}`,
    posixPaths: true,
    target,
    argv(argv) {
      return ["ssh", ...options, "--", target, remoteCommand(argv)];
    },
    run(argv, runOptions = {}) {
      const sshArgs = ["ssh", ...options, "--", target, remoteCommand(argv)];
      if (process.platform === "win32") {
        return normalize(spawnSyncCaptured(sshArgs[0], sshArgs.slice(1), {
          timeoutMs: runOptions.timeoutMs ?? 15_000,
          maxBuffer: MAX_FILE_BYTES,
        }));
      }
      return normalize(spawnSync(sshArgs[0], sshArgs.slice(1), {
        encoding: "utf8",
        windowsHide: true,
        timeout: runOptions.timeoutMs ?? 15_000,
        maxBuffer: MAX_FILE_BYTES,
      }));
    },
    spawn(argv, spawnOptions = {}) {
      return spawn("ssh", [...options, "--", target, remoteCommand(argv)], {
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        ...spawnOptions,
      });
    },
    async readText(file) {
      return checkout(this.run(["cat", file]), `reading ${file}`).stdout;
    },
  };
}

function validateStartPaths({ runner, fixturePath, runRoot, allowedBase }) {
  assertNoControlCharacters(fixturePath, "fixture path");
  if (runner.posixPaths) {
    if (!String(fixturePath).startsWith("/")) {
      throw new HarnessError("fixture path must be an absolute POSIX path", { fixturePath });
    }
  } else if (!path.isAbsolute(String(fixturePath))) {
    throw new HarnessError("local fixture path must be absolute", { fixturePath });
  }
  if (runner.posixPaths) {
    assertRemoteRunRoot(runRoot);
    assertRemoteBase(allowedBase);
    if (runRoot === allowedBase || !runRoot.startsWith(`${allowedBase}/`)) {
      throw new HarnessError("run root must be a child of the allowed base", { runRoot, allowedBase });
    }
  } else {
    if (!path.isAbsolute(String(runRoot))) {
      throw new HarnessError("local run root must be absolute", { runRoot });
    }
    if (!path.basename(path.resolve(String(allowedBase))).startsWith(REMOTE_RUN_PREFIX)) {
      throw new HarnessError(
        `local allowed base basename must start with ${REMOTE_RUN_PREFIX}`,
        { runRoot },
      );
    }
    const relative = path.relative(path.resolve(String(allowedBase)), path.resolve(String(runRoot)));
    if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new HarnessError("local run root must be a child of the allowed base", { runRoot, allowedBase });
    }
  }
}

/**
 * Launch the fixture and wait for its ready line. The returned handle owns the
 * child process; call `stopRemoteHmrFixture` even on failure paths.
 */
export async function startRemoteHmrFixture({
  runner,
  fixturePath,
  runRoot,
  allowedBase,
  python = "python3",
  updateDelay = 0.25,
  safetySeconds = 300,
  readyTimeoutMs = 15_000,
} = {}) {
  assert.ok(runner?.spawn && runner?.readText, "a harness runner is required");
  validateStartPaths({ runner, fixturePath, runRoot, allowedBase });
  if (!String(python).trim() || /[\s]/.test(String(python))) {
    throw new HarnessError("python command must not contain whitespace", { python });
  }
  if (!Number.isFinite(updateDelay) || updateDelay < 0 || updateDelay > 10) {
    throw new HarnessError("updateDelay must be between 0 and 10 seconds");
  }
  if (!Number.isInteger(safetySeconds) || safetySeconds < 1 || safetySeconds > 3600) {
    throw new HarnessError("safetySeconds must be an integer in 1..3600");
  }

  const argv = [
    python,
    fixturePath,
    "--run-root", runRoot,
    "--allowed-base", allowedBase,
    "--shutdown-on-stdin",
    "--exit-after", String(safetySeconds),
    "--update-delay", String(updateDelay),
  ];
  const child = runner.spawn(argv, { env: process.env });
  const output = attachOutput(child);
  const handle = {
    runner,
    child,
    output,
    argv,
    fixturePath,
    runRoot,
    allowedBase,
    done: new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal }))),
  };

  const ready = await waitForReady(handle, readyTimeoutMs);
  if (!ready) {
    if (child.exitCode === null) child.kill();
    await handle.done.catch(() => {});
    throw new HarnessError(
      "fixture did not report ready before the timeout",
      { stdout: tail(output.stdout), stderr: tail(output.stderr) },
    );
  }

  let state;
  try {
    state = await readRemoteFixtureState({ runner, runRoot, expectStatus: "ready" });
  } catch (error) {
    if (child.exitCode === null) child.kill();
    if (runner.posixPaths && Number.isInteger(ready.pid)) {
      try {
        await stopVerifiedPid({ runner, pid: ready.pid, runRoot });
      } catch {}
    }
    await handle.done.catch(() => {});
    throw error;
  }
  if (state.run_root !== runRoot) {
    if (child.exitCode === null) child.kill();
    await handle.done.catch(() => {});
    throw new HarnessError("server.json run_root does not match the requested run root", {
      runRoot,
      reported: state.run_root,
    });
  }
  if (state.host !== "127.0.0.1") {
    if (child.exitCode === null) child.kill();
    await handle.done.catch(() => {});
    throw new HarnessError("fixture must bind loopback only", { host: state.host });
  }

  handle.ready = ready;
  handle.state = state;
  return handle;
}

async function waitForReady(handle, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const line of handle.output.stdout.split(/\r?\n/)) {
      if (!line.trim().startsWith("{")) continue;
      try {
        const frame = JSON.parse(line);
        if (frame?.status === "ready") return frame;
      } catch {
        // Partial or unrelated line; keep waiting.
      }
    }
    if (handle.child.exitCode !== null) return null;
    await delay(50);
  }
  return null;
}

export async function readRemoteFixtureState({ runner, runRoot, expectStatus } = {}) {
  assert.ok(runner?.readText, "a harness runner is required");
  const file = runner.posixPaths
    ? `${assertRemoteRunRoot(runRoot)}/server.json`
    : path.join(runRoot, "server.json");
  let text;
  try {
    text = await runner.readText(file);
  } catch (error) {
    throw new HarnessError(`could not read ${file}: ${error.message}`);
  }
  let state;
  try {
    state = JSON.parse(text);
  } catch (error) {
    throw new HarnessError(`server.json is not valid JSON: ${error.message}`);
  }
  if (state.fixture !== "ssh-service-remote-hmr") {
    throw new HarnessError("server.json belongs to a different fixture", { state });
  }
  if (runRoot && state.run_root !== runRoot) {
    throw new HarnessError("server.json run_root does not match the requested run root", {
      runRoot,
      reported: state.run_root,
    });
  }
  if (expectStatus && state.status !== expectStatus) {
    throw new HarnessError(`expected server.json status ${expectStatus}, got ${state.status}`, {
      state,
    });
  }
  if (state.host !== "127.0.0.1") {
    throw new HarnessError("server.json must report loopback host", { state });
  }
  if (!Number.isInteger(state.port) || state.port < 1 || state.port > 65535) {
    throw new HarnessError("server.json port is invalid", { state });
  }
  if (state.subprotocol !== FIXTURE_SUBPROTOCOL) {
    throw new HarnessError("server.json subprotocol is invalid", { state });
  }
  if (state.ws_path !== FIXTURE_WS_PATH) {
    throw new HarnessError("server.json ws_path is invalid", { state });
  }
  return state;
}

/**
 * Stop through stdin, then fall back to a PID kill only when the PID's
 * /proc/<pid>/cmdline still names this run root.
 */
export async function stopRemoteHmrFixture(handle, { timeoutMs = 12_000 } = {}) {
  assert.ok(handle?.child, "a fixture handle is required");
  const { child, runner, runRoot, state } = handle;
  let stoppedBy = "already-exited";

  if (child.exitCode === null) {
    try {
      child.stdin?.end("shutdown\n");
    } catch {}
    const exited = await Promise.race([
      handle.done.then(() => true),
      delay(timeoutMs, false, { ref: false }),
    ]);
    if (exited) {
      stoppedBy = "stdin";
    } else {
      stoppedBy = "kill-fallback";
      try {
        child.kill();
      } catch {}
    }
  }

  let stoppedState = null;
  let error = null;
  try {
    stoppedState = await readRemoteFixtureState({ runner, runRoot, expectStatus: "stopped" });
  } catch (readError) {
    error = readError.message;
  }

  if (!stoppedState && runner.posixPaths && Number.isInteger(state?.pid)) {
    const result = await stopVerifiedPid({ runner, pid: state.pid, runRoot });
    if (result.status !== 0) {
      error = `verified PID stop failed (exit ${result.status}): ${tail(result.stderr, 4000)}`;
    } else {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        try {
          stoppedState = await readRemoteFixtureState({ runner, runRoot, expectStatus: "stopped" });
          error = null;
          break;
        } catch (readError) {
          error = readError.message;
        }
        await delay(100);
      }
    }
  }

  return {
    stopped: Boolean(stoppedState),
    stoppedBy,
    state: stoppedState,
    error,
    exitCode: child.exitCode,
  };
}

export async function stopVerifiedPid({ runner, pid, runRoot } = {}) {
  assert.ok(runner?.posixPaths, "verified PID stop needs a POSIX runner");
  assertRemoteRunRoot(runRoot);
  if (!Number.isInteger(pid) || pid < 1 || pid > 2 ** 31) {
    throw new HarnessError("pid must be a positive integer", { pid });
  }
  const script = [
    "set -eu",
    `pid=${posixQuote(pid)}`,
    `root=${posixQuote(runRoot)}`,
    'test -r "/proc/$pid/cmdline" || exit 0',
    'args=$(tr "\\0" " " < "/proc/$pid/cmdline")',
    `case "$args" in *"$root"*) ;; *) printf 'Refusing to stop unexpected process %s\\n' "$pid" >&2; exit 1 ;; esac`,
    'kill -TERM "$pid" 2>/dev/null || exit 0',
    'for _ in 1 2 3 4 5; do kill -0 "$pid" 2>/dev/null || break; sleep 1; done',
    'if kill -0 "$pid" 2>/dev/null; then',
    '  args=$(tr "\\0" " " < "/proc/$pid/cmdline" 2>/dev/null || true)',
    `  case "$args" in *"$root"*) kill -KILL "$pid" 2>/dev/null || true ;; esac`,
    "fi",
  ].join("\n");
  return runner.run(["sh", "-c", script], { timeoutMs: 15_000 });
}

export async function installFixtureSource({ runner, remoteRoot, sourcePath } = {}) {
  assert.ok(runner?.posixPaths !== undefined, "a harness runner is required");
  const source = await fs.promises.readFile(sourcePath, "utf8");
  if (Buffer.byteLength(source) > MAX_FILE_BYTES) {
    throw new HarnessError("fixture source is unexpectedly large");
  }
  if (!runner.posixPaths) {
    if (!path.isAbsolute(String(remoteRoot))) {
      throw new HarnessError("local fixture root must be absolute", { remoteRoot });
    }
    if (!path.basename(path.resolve(String(remoteRoot))).startsWith(REMOTE_RUN_PREFIX)) {
      throw new HarnessError(
        `local fixture root basename must start with ${REMOTE_RUN_PREFIX}`,
        { remoteRoot },
      );
    }
    if (fs.existsSync(remoteRoot)) {
      throw new HarnessError("local fixture root already exists", { remoteRoot });
    }
    const bin = path.join(remoteRoot, "bin");
    await fs.promises.mkdir(bin, { recursive: true, mode: 0o700 });
    const target = path.join(bin, "remote_hmr_fixture.py");
    await fs.promises.writeFile(target, source, { mode: 0o600 });
    return target;
  }

  assertRemoteRunRoot(remoteRoot);
  const target = `${remoteRoot}/bin/remote_hmr_fixture.py`;
  const encoded = Buffer.from(source).toString("base64");
  const script = [
    "set -eu",
    `root=${posixQuote(remoteRoot)}`,
    `source=${posixQuote(target)}`,
    `test ! -e "$root" || { printf 'remote fixture root already exists\\n' >&2; exit 3; }`,
    'install -d -m 0700 "$root" "$root/bin"',
    `printf '%s' ${posixQuote(encoded)} | base64 -d > "$source"`,
    'chmod 0600 "$source"',
    'printf "%s\\n" "$source"',
  ].join("\n");
  checkout(runner.run(["sh", "-c", script], { timeoutMs: 30_000 }), "installing the fixture");
  return target;
}

export async function removeRemoteRunRoot({ runner, runRoot } = {}) {
  assert.ok(runner?.posixPaths !== undefined, "a harness runner is required");
  if (!runner.posixPaths) {
    if (!path.isAbsolute(String(runRoot))) {
      throw new HarnessError("local run root must be absolute", { runRoot });
    }
    await fs.promises.rm(runRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    return;
  }
  assertRemoteRunRoot(runRoot);
  const script = [
    "set -eu",
    `root=${posixQuote(runRoot)}`,
    'test -e "$root" || exit 0',
    `test -d "$root" || { printf 'refusing to remove a non-directory run root\\n' >&2; exit 2; }`,
    `test ! -L "$root" || { printf 'refusing to remove a symlinked run root\\n' >&2; exit 2; }`,
    'rm -rf -- "$root"',
  ].join("\n");
  checkout(runner.run(["sh", "-c", script], { timeoutMs: 30_000 }), "removing the run root");
}

/**
 * Stop the fixture, then remove the run root only when the caller proved the
 * acceptance result (`verified: true`). Failed runs keep their artifacts.
 */
export async function cleanupRemoteFixture(
  handle,
  { verified = false, timeoutMs = 12_000, fixtureRoot } = {},
) {
  const stop = await stopRemoteHmrFixture(handle, { timeoutMs });
  if (!verified || !stop.stopped) {
    return {
      preserved: true,
      removed: false,
      stop,
      paths: { runRoot: handle.runRoot, fixturePath: handle.fixturePath },
    };
  }
  await removeRemoteRunRoot({ runner: handle.runner, runRoot: handle.runRoot });
  if (fixtureRoot) {
    if (handle.runner.posixPaths) {
      assertRemoteRunRoot(fixtureRoot);
    }
    if (!handle.runRoot.startsWith(`${fixtureRoot}${handle.runner.posixPaths ? "/" : path.sep}`)) {
      throw new HarnessError("run root is not inside the fixture root", {
        fixtureRoot,
        runRoot: handle.runRoot,
      });
    }
    await removeRemoteRunRoot({ runner: handle.runner, runRoot: fixtureRoot });
  }
  return { preserved: false, removed: true, stop, fixtureRoot: fixtureRoot ?? null };
}
