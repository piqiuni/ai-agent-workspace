import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { createConnection } from "node:net";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

export const TAURI_LIFECYCLE_ACCEPTANCE_VERSION = 1;
// Port owned by a normal user Gateway; this harness never uses it.
const USER_GATEWAY_PORT = 8060;
const PRODUCTION_IDENTIFIER = "com.piqiuni.aiagentworkspace";
const DEFAULT_HEALTH_TIMEOUT_MS = 30_000;
const MIN_HEALTH_TIMEOUT_MS = 5_000;
const MAX_HEALTH_TIMEOUT_MS = 120_000;
// Upper bound for Job Object cleanup after a forced kill.
const FORCED_CLEANUP_TIMEOUT_MS = 15_000;

function trimmed(value) {
  return String(value ?? "").trim();
}

function psLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

export function normalizePort(value) {
  if (value === undefined || value === null) return null;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1024 || port > 65_535) {
    throw new Error("port must be an integer between 1024 and 65535");
  }
  if (port === USER_GATEWAY_PORT) {
    throw new Error(
      `port ${USER_GATEWAY_PORT} belongs to the running user Gateway; choose an isolated port`,
    );
  }
  return port;
}

export function normalizeHealthTimeout(value) {
  if (value === undefined || value === null) return DEFAULT_HEALTH_TIMEOUT_MS;
  const timeoutMs = Number(value);
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs < MIN_HEALTH_TIMEOUT_MS ||
    timeoutMs > MAX_HEALTH_TIMEOUT_MS
  ) {
    throw new Error(
      `timeout must be an integer between ${MIN_HEALTH_TIMEOUT_MS} and ${MAX_HEALTH_TIMEOUT_MS} ms`,
    );
  }
  return timeoutMs;
}

export function normalizeIdentifier(value) {
  const identifier = trimmed(value);
  if (!identifier) throw new Error("--expect-identifier requires a value");
  if (identifier === PRODUCTION_IDENTIFIER) {
    throw new Error(
      "the production identifier is not isolated; build a variant with a distinct identifier",
    );
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{2,80}$/.test(identifier)) {
    throw new Error("--expect-identifier must look like a reverse-DNS application identifier");
  }
  return identifier;
}

export function parseAcceptanceArgs(argv) {
  const options = {
    exePath: null,
    appRoot: null,
    identifier: null,
    port: null,
    timeoutMs: DEFAULT_HEALTH_TIMEOUT_MS,
    json: false,
  };

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const take = () => {
      if (index + 1 >= argv.length || argv[index + 1] === "") {
        throw new Error(`${arg} requires a value`);
      }
      return argv[++index];
    };

    switch (arg) {
      case "--exe":
        options.exePath = take();
        break;
      case "--app-root":
        options.appRoot = take();
        break;
      case "--expect-identifier":
        options.identifier = normalizeIdentifier(take());
        break;
      case "--port":
        options.port = normalizePort(take());
        break;
      case "--timeout":
        options.timeoutMs = normalizeHealthTimeout(take());
        break;
      case "--json":
        options.json = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }

  if (!trimmed(options.exePath)) {
    throw new Error("--exe <path-to-exe> is required; the harness never guesses a build path");
  }
  if (!trimmed(options.appRoot)) {
    throw new Error(
      "--app-root <variant appDirectoriesOverride> is required; production app data is not a fixture",
    );
  }
  if (!options.identifier) {
    throw new Error("--expect-identifier <identifier> is required to prove the variant is isolated");
  }
  return options;
}

export function isWithin(child, parent) {
  const resolvedChild = path.resolve(child);
  const resolvedParent = path.resolve(parent);
  return (
    resolvedChild === resolvedParent ||
    resolvedChild.startsWith(resolvedParent + path.sep)
  );
}

export function validateIsolation({ exePath, appRoot, identifier, productionProfile }) {
  const absoluteExe = path.resolve(exePath);
  const absoluteRoot = path.resolve(appRoot);
  if (isWithin(absoluteRoot, productionProfile)) {
    throw new Error(
      `app root ${absoluteRoot} is inside the production profile ${productionProfile}`,
    );
  }
  if (isWithin(absoluteExe, productionProfile)) {
    throw new Error(`exe ${absoluteExe} is inside the production profile ${productionProfile}`);
  }
  return {
    exePath: absoluteExe,
    appRoot: absoluteRoot,
    identifier,
    productionProfile: path.resolve(productionProfile),
  };
}

function runPowerShell(script, timeoutMs = 30_000) {
  const shells = ["pwsh", "powershell.exe"];
  for (const shell of shells) {
    const result = spawnSync(
      shell,
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { encoding: "utf8", windowsHide: true, timeout: timeoutMs },
    );
    if (result.error?.code === "ENOENT") continue;
    if (result.status !== 0) {
      throw new Error(`${shell} failed: ${trimmed(result.stderr) || trimmed(result.stdout)}`);
    }
    return trimmed(result.stdout);
  }
  throw new Error("PowerShell is unavailable; cannot inspect the Windows session");
}

function parseJson(text) {
  if (!text) return null;
  return JSON.parse(text);
}

async function fileContainsUtf8(filePath, needle) {
  const wanted = Buffer.from(needle, "utf8");
  let tail = Buffer.alloc(0);
  for await (const chunk of createReadStream(filePath, { highWaterMark: 1 << 20 })) {
    const window = Buffer.concat([tail, chunk]);
    if (window.includes(wanted)) return true;
    tail = window.subarray(Math.max(0, window.length - wanted.length + 1));
  }
  return false;
}

export async function inspectVariant({ exePath, identifier, appRoot }) {
  const info = await stat(exePath).catch(() => null);
  if (!info?.isFile()) throw new Error(`exe not found: ${exePath}`);
  const reportsIdentifier = await fileContainsUtf8(exePath, identifier);
  const reportsAppRoot = await fileContainsUtf8(exePath, path.resolve(appRoot));
  return {
    path: exePath,
    bytes: info.size,
    builtAt: info.mtime.toISOString(),
    embeddedIdentifier: reportsIdentifier,
    embeddedAppRoot: reportsAppRoot,
  };
}

export function portInUse(port) {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

async function pickFreePort() {
  for (let attempt = 0; attempt < 40; attempt++) {
    const port = 23_000 + Math.floor(Math.random() * 4_000);
    if (port === USER_GATEWAY_PORT) continue;
    if (!(await portInUse(port))) return port;
  }
  throw new Error("could not find a free isolated port");
}

async function fetchHealth(port, timeoutMs = 1_000) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return { reachable: false, status: response.status };
    const body = await response.json();
    return {
      reachable: true,
      status: response.status,
      ok: body.ok === true,
      product: body.product ?? null,
      version: body.version ?? null,
    };
  } catch (error) {
    return { reachable: false, error: error.message };
  }
}

// Strip inherited Hub configuration so the app and its Gateway only see the
// harness-provided isolation knobs.
export function isolatedEnvironment(source, { port }) {
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    const normalizedKey = key.toUpperCase();
    if (
      normalizedKey.startsWith("CODEX_HUB_") ||
      normalizedKey === "AI_AGENT_WORKSPACE_PORT" ||
      normalizedKey === "NODE_OPTIONS"
    ) {
      continue;
    }
    if (value === undefined) continue;
    env[key] = value;
  }
  return { ...env, AI_AGENT_WORKSPACE_PORT: String(port) };
}

export function processById(processId) {
  // Get-Process exits 1 on a missing PID even with -ErrorAction SilentlyContinue,
  // which the cleanup loop hits for every already-exited Gateway child.
  const script = [
    `$item = Get-CimInstance Win32_Process -Filter "ProcessId = ${Number(processId)}" | Select-Object -First 1`,
    `if ($item) {`,
    `  [pscustomobject]@{ id = $item.ProcessId; name = $item.Name; path = $item.ExecutablePath } | ConvertTo-Json -Compress`,
    `}`,
  ].join("\n");
  return parseJson(runPowerShell(script));
}

export function descendantsOf(processId) {
  const script = [
    `$items = @(Get-CimInstance Win32_Process |`,
    `  Where-Object { $_.ParentProcessId -eq ${Number(processId)} } |`,
    `  ForEach-Object { [pscustomobject]@{ id = $_.ProcessId; name = $_.Name; path = $_.ExecutablePath } })`,
    `ConvertTo-Json -InputObject $items -Compress -Depth 3`,
  ].join("\n");
  const items = parseJson(runPowerShell(script));
  if (!items) return [];
  return Array.isArray(items) ? items : [items];
}

export function processesByImage(exePath) {
  const script = [
    `$resolved = ${psLiteral(path.resolve(exePath))}`,
    `$items = @(Get-CimInstance Win32_Process |`,
    `  Where-Object { $_.ExecutablePath -and ($_.ExecutablePath -ieq $resolved) } |`,
    `  ForEach-Object { [pscustomobject]@{ id = $_.ProcessId; name = $_.Name; path = $_.ExecutablePath } })`,
    `ConvertTo-Json -InputObject $items -Compress -Depth 3`,
  ].join("\n");
  const items = parseJson(runPowerShell(script));
  if (!items) return [];
  return Array.isArray(items) ? items : [items];
}

export function windowProbe(processId) {
  const script = [
    `Add-Type -TypeDefinition @'`,
    `using System;`,
    `using System.Text;`,
    `using System.Collections.Generic;`,
    `using System.Runtime.InteropServices;`,
    `public static class TauriWindowProbe {`,
    `  delegate bool EnumProc(IntPtr hwnd, IntPtr lparam);`,
    `  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc callback, IntPtr lparam);`,
    `  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder text, int count);`,
    `  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr hwnd, StringBuilder text, int count);`,
    `  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);`,
    `  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);`,
    `  public static List<string> List(uint wanted) {`,
    `    var found = new List<string>();`,
    `    EnumWindows((hwnd, lparam) => {`,
    `      uint pid = 0;`,
    `      GetWindowThreadProcessId(hwnd, out pid);`,
    `      if (pid != wanted) return true;`,
    `      var cls = new StringBuilder(256);`,
    `      GetClassName(hwnd, cls, 256);`,
    `      var title = new StringBuilder(512);`,
    `      GetWindowTextW(hwnd, title, 512);`,
    `      found.Add(cls.ToString() + "\\u0001" + title.ToString() + "\\u0001" + (IsWindowVisible(hwnd) ? "1" : "0"));`,
    `      return true;`,
    `    }, IntPtr.Zero);`,
    `    return found;`,
    `  }`,
    `  [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr hwnd, int id, uint modifiers, uint key);`,
    `  [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr hwnd, int id);`,
    `  [DllImport("kernel32.dll")] static extern uint GetLastError();`,
    `  public static uint HotkeyProbe() {`,
    `    bool claimed = RegisterHotKey(IntPtr.Zero, 0x7A11, 0x0002 | 0x0004, 0x20);`,
    `    if (claimed) { UnregisterHotKey(IntPtr.Zero, 0x7A11); return 0; }`,
    `    return GetLastError();`,
    `  }`,
    `}`,
    `'@`,
    `$windows = @([TauriWindowProbe]::List(${Number(processId)}))`,
    `$hotkeyError = [TauriWindowProbe]::HotkeyProbe()`,
    `[pscustomobject]@{`,
    `  windows = $windows`,
    `  hotkeyError = $hotkeyError`,
    `} | ConvertTo-Json -Compress -Depth 4`,
  ].join("\n");
  const probe = parseJson(runPowerShell(script, 45_000));
  const windows = (probe?.windows ?? [])
    .filter((item) => typeof item === "string")
    .map((item) => {
      const [className, title, visible] = item.split("\u0001");
      return { className, title, visible: visible === "1" };
    });
  return { windows, hotkeyError: Number(probe?.hotkeyError ?? 0) };
}

export function profileDigest(root) {
  const script = [
    `$root = ${psLiteral(path.resolve(root))}`,
    `if (Test-Path -LiteralPath $root) {`,
    `  Get-ChildItem -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue |`,
    `    Sort-Object FullName |`,
    `    ForEach-Object { "$($_.FullName)|$($_.Length)|$($_.LastWriteTimeUtc.ToString('o'))" }`,
    `}`,
  ].join("\n");
  const listing = runPowerShell(script, 60_000);
  const hash = createHash("sha256").update(listing).digest("hex");
  return { entries: listing ? listing.split("\n").length : 0, sha256: hash };
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      return resolve({ exited: true, code: child.exitCode, signal: child.signalCode });
    }
    const timer = setTimeout(
      () => resolve({ exited: false, code: null, signal: null }),
      timeoutMs,
    );
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ exited: true, code, signal });
    });
  });
}

async function launchApp({ exePath, port }) {
  const child = spawn(exePath, [], {
    cwd: path.dirname(exePath),
    env: isolatedEnvironment(process.env, { port }),
    stdio: ["ignore", "ignore", "ignore"],
    windowsHide: true,
  });
  return child;
}

async function waitForHealthyGateway({ port, timeoutMs, child }) {
  const deadline = Date.now() + timeoutMs;
  let health = null;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    health = await fetchHealth(port, 1_000);
    if (health.reachable && health.ok) return health;
    await delay(200);
  }
  return health;
}

async function stopForced(processId) {
  const script = [
    `Stop-Process -Id ${Number(processId)} -Force -ErrorAction SilentlyContinue`,
    `'done'`,
  ].join("\n");
  runPowerShell(script, 20_000);
}

async function waitForCleanup({ gatewayIds, port, timeoutMs }) {
  const deadline = Date.now() + timeoutMs;
  let remaining = gatewayIds;
  while (Date.now() < deadline) {
    remaining = gatewayIds.filter((id) => processById(id) !== null);
    const released = !(await portInUse(port));
    if (remaining.length === 0 && released) {
      return { ok: true, remaining, portReleased: true };
    }
    await delay(250);
  }
  return {
    ok: remaining.length === 0 && !(await portInUse(port)),
    remaining,
    portReleased: !(await portInUse(port)),
  };
}

export function acceptanceGates(report) {
  const gates = {
    variantExe: report.variant?.embeddedIdentifier === true,
    variantProfile: report.variant?.embeddedAppRoot === true,
    isolatedPort: Number.isInteger(report.gateway?.port) && report.gateway.port !== USER_GATEWAY_PORT,
    gatewayHealthy: report.gateway?.health?.ok === true,
    gatewayProduct: report.gateway?.health?.product === "ai-agent-workspace",
    trayWindowPresent: report.windows?.trayPresent === true,
    hotkeyWindowPresent: report.windows?.hotkeyPresent === true,
    hotkeyOwnedByApp: report.windows?.hotkeyError === 1409,
    singleInstanceForwarded: report.singleInstance?.forwarded === true,
    singleAppProcess: report.singleInstance?.appProcesses === 1,
    forcedKillCleanedUp: report.forcedKill?.cleanedUp === true,
    gatewayPortReleased: report.forcedKill?.portReleased === true,
    userGatewayUntouched:
      report.environment?.userGatewayBefore?.reachable ===
        report.environment?.userGatewayAfter?.reachable &&
      report.environment?.userGatewayBefore?.version ===
        report.environment?.userGatewayAfter?.version,
  };
  return { gates, ok: Object.values(gates).every(Boolean) };
}

export function acceptanceStatus(report) {
  const { gates, ok } = acceptanceGates(report);
  return { accepted: ok, exitCode: ok ? 0 : 1, gates };
}

export async function runTauriLifecycleAcceptance(options) {
  if (process.platform !== "win32") throw new Error("this acceptance slice only runs on Windows");

  const productionProfile =
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, PRODUCTION_IDENTIFIER)
      : path.join("C:\\Users\\Public", PRODUCTION_IDENTIFIER);
  const isolation = validateIsolation({
    exePath: options.exePath,
    appRoot: options.appRoot,
    identifier: options.identifier,
    productionProfile,
  });

  const report = {
    version: TAURI_LIFECYCLE_ACCEPTANCE_VERSION,
    startedAt: new Date().toISOString(),
    ok: false,
    accepted: false,
    isolation,
    variant: null,
    environment: null,
    gateway: null,
    windows: null,
    singleInstance: null,
    forcedKill: null,
    trayQuit: {
      automated: false,
      reason:
        "graceful tray Quit needs an interactive tray menu click; this harness never fakes it",
    },
    gates: null,
    issues: [],
  };

  const userGatewayBefore = await fetchHealth(USER_GATEWAY_PORT, 1_500);
  const productionBefore = profileDigest(productionProfile);
  report.variant = await inspectVariant(isolation);
  const port = options.port ?? await pickFreePort();
  if (await portInUse(port)) throw new Error(`isolated port ${port} is already in use`);
  const appRootBefore = profileDigest(isolation.appRoot);
  report.environment = {
    port,
    productionProfile: productionProfile,
    productionProfileBefore: productionBefore,
    appRootBefore,
    userGatewayBefore,
  };
  report.gateway = { port, health: null, appProcess: null };

  const child = await launchApp({ exePath: isolation.exePath, port });
  const appPid = child.pid;
  let gatewayIds = [];
  try {
    const health = await waitForHealthyGateway({
      port,
      timeoutMs: options.timeoutMs,
      child,
    });
    report.gateway.health = health;
    if (!health?.reachable || !health.ok) {
      throw new Error(
        `isolated app did not expose a healthy Gateway on ${port} within ${options.timeoutMs} ms`,
      );
    }
    report.gateway.appProcess = processById(appPid);
    const descendants = descendantsOf(appPid);
    gatewayIds = descendants.map((item) => item.id);
    report.gateway.descendants = descendants;

    const probe = windowProbe(appPid);
    report.windows = {
      items: probe.windows,
      trayPresent: probe.windows.some((item) => item.className === "tray_icon_app"),
      hotkeyPresent: probe.windows.some((item) => item.className === "global_hotkey_app"),
      hotkeyError: probe.hotkeyError,
    };

    const second = spawn(isolation.exePath, [], {
      cwd: path.dirname(isolation.exePath),
      env: isolatedEnvironment(process.env, { port }),
      stdio: ["ignore", "ignore", "ignore"],
      windowsHide: true,
    });
    const secondExit = await waitForExit(second, 15_000);
    if (!secondExit.exited) {
      second.kill();
      await waitForExit(second, 5_000);
    }
    const appProcesses = processesByImage(isolation.exePath);
    report.singleInstance = {
      secondExited: secondExit.exited,
      secondExitCode: secondExit.code,
      forwarded: secondExit.exited && secondExit.code === 0,
      appProcesses: appProcesses.length,
      processes: appProcesses,
    };
  } finally {
    if (child.exitCode === null) await stopForced(appPid);
    const cleanup = await waitForCleanup({
      gatewayIds,
      port,
      timeoutMs: FORCED_CLEANUP_TIMEOUT_MS,
    });
    report.forcedKill = {
      appProcessId: appPid,
      gatewayProcessIds: gatewayIds,
      cleanedUp: cleanup.ok,
      remaining: cleanup.remaining,
      portReleased: cleanup.portReleased,
    };
    report.environment.userGatewayAfter = await fetchHealth(USER_GATEWAY_PORT, 1_500);
    report.environment.productionProfileAfter = profileDigest(productionProfile);
    report.environment.productionProfileChanged =
      report.environment.productionProfileBefore.sha256 !==
      report.environment.productionProfileAfter.sha256;
    report.environment.appRootAfter = profileDigest(isolation.appRoot);
    report.environment.appRootChanged =
      report.environment.appRootBefore.sha256 !== report.environment.appRootAfter.sha256;
    report.environment.appRootWrittenByRun =
      existsSync(path.join(isolation.appRoot, "logs", "gateway.log"));
  }

  const status = acceptanceStatus(report);
  report.gates = status.gates;
  report.ok = status.accepted;
  report.accepted = status.accepted;
  if (!status.accepted) {
    const failed = Object.entries(status.gates)
      .filter(([, passed]) => !passed)
      .map(([name]) => name);
    report.issues.push({ code: "acceptance-gates", message: `failed gates: ${failed.join(", ")}` });
  }
  return report;
}

function printReport(report, json) {
  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  const lines = [
    `tauri lifecycle acceptance ${report.accepted ? "PASS" : "FAIL"}`,
    `exe: ${report.variant?.path} (${report.variant?.bytes ?? "?"} bytes)`,
    `variant: identifier embedded=${report.variant?.embeddedIdentifier}, app root embedded=${report.variant?.embeddedAppRoot}`,
    `app root: ${report.isolation.appRoot}`,
    `gateway: port ${report.gateway?.port}, health ${report.gateway?.health?.ok ? "ok" : "failed"}, product ${report.gateway?.health?.product}, version ${report.gateway?.health?.version}`,
    `windows: ${report.windows?.items?.map((item) => item.className).join(", ") || "none"}`,
    `tray window: ${report.windows?.trayPresent ? "present" : "missing"}, hotkey window: ${report.windows?.hotkeyPresent ? "present" : "missing"}, hotkey error: ${report.windows?.hotkeyError}`,
    `single instance: forwarded=${report.singleInstance?.forwarded}, app processes=${report.singleInstance?.appProcesses}, second exit=${report.singleInstance?.secondExitCode}`,
    `forced kill: cleaned up=${report.forcedKill?.cleanedUp}, remaining=${report.forcedKill?.remaining?.join(", ") || "none"}, port released=${report.forcedKill?.portReleased}`,
    `production profile changed: ${report.environment?.productionProfileChanged ? "yes (isolation broken)" : "no"}`,
    `app root written by run: ${report.environment?.appRootWrittenByRun ? "yes" : "no"}`,
    `tray quit: not automated (${report.trayQuit.reason})`,
  ];
  if (report.gates) {
    const failed = Object.entries(report.gates)
      .filter(([, passed]) => !passed)
      .map(([name]) => name);
    lines.push(`gates: ${failed.length ? `failed ${failed.join(", ")}` : "all passed"}`);
  }
  for (const issue of report.issues) lines.push(`issue: ${issue.code}: ${issue.message}`);
  process.stdout.write(`${lines.join("\n")}\n`);
}

async function main() {
  const options = parseAcceptanceArgs(process.argv.slice(2));
  const report = await runTauriLifecycleAcceptance(options);
  printReport(report, options.json);
  process.exitCode = report.accepted ? 0 : 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    process.stderr.write(`tauri lifecycle acceptance failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}
