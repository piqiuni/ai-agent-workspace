import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

export const WINDOWS_ACCEPTANCE_VERSION = 1;
export const ACCEPTANCE_MODES = ["dry-run", "acceptance"];
const DEFAULT_HEALTH_TIMEOUT_MS = 30_000;
const MIN_HEALTH_TIMEOUT_MS = 5_000;
const MAX_HEALTH_TIMEOUT_MS = 120_000;
const EXTRACT_TIMEOUT_MS = 240_000;
const USER_GATEWAY_PORT = 8060;
const APP_DIR_NAME = "Sovrel";
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;
const STABLE_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function trimmed(value) {
  return String(value ?? "").trim();
}

function psLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function normalizeHealthTimeout(value) {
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

export function normalizeExpectedSha256(value) {
  const expectedSha256 = trimmed(value).toLowerCase();
  if (!SHA256_PATTERN.test(expectedSha256)) {
    throw new Error("--expected-sha256 must be a 64-character hexadecimal SHA-256");
  }
  return expectedSha256;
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

export function parseAcceptanceArgs(argv) {
  const options = {
    packagePath: null,
    mode: "acceptance",
    expectedSha256: null,
    port: null,
    timeoutMs: DEFAULT_HEALTH_TIMEOUT_MS,
    keep: false,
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
      case "--package":
        options.packagePath = take();
        break;
      case "--mode":
        options.mode = take();
        break;
      case "--expected-sha256":
        options.expectedSha256 = normalizeExpectedSha256(take());
        break;
      case "--port":
        options.port = normalizePort(take());
        break;
      case "--timeout":
        options.timeoutMs = normalizeHealthTimeout(take());
        break;
      case "--keep":
        options.keep = true;
        break;
      case "--json":
        options.json = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }

  if (!trimmed(options.packagePath)) {
    throw new Error("--package <path-to-msi> is required; the harness never guesses a build path");
  }
  if (!ACCEPTANCE_MODES.includes(options.mode)) {
    throw new Error(`mode must be one of ${ACCEPTANCE_MODES.join(", ")}`);
  }
  if (options.mode === "acceptance" && !options.expectedSha256) {
    throw new Error("--expected-sha256 <64hex> is required in acceptance mode");
  }
  return options;
}

function runPowerShell(script) {
  const shells = ["pwsh", "powershell.exe"];
  for (const shell of shells) {
    const result = spawnSync(
      shell,
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { encoding: "utf8", windowsHide: true, timeout: 30_000 },
    );
    if (result.error?.code === "ENOENT") continue;
    if (result.status !== 0) {
      throw new Error(`${shell} failed: ${trimmed(result.stderr) || trimmed(result.stdout)}`);
    }
    return trimmed(result.stdout);
  }
  throw new Error("PowerShell is unavailable; cannot inspect the Windows package");
}

function parseJson(text) {
  if (!text) return null;
  return JSON.parse(text);
}

async function fileSha256(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

export async function inspectPackage(packagePath) {
  const absolute = path.resolve(packagePath);
  const info = await stat(absolute).catch(() => null);
  if (!info?.isFile()) throw new Error(`package not found: ${absolute}`);
  if (path.extname(absolute).toLowerCase() !== ".msi") {
    throw new Error(
      "only an .msi with no-admin administrative extraction is supported; " +
        "an NSIS .exe or a registered install needs elevation and is outside this slice",
    );
  }
  const versionFromName = packageVersionFromName(absolute);
  if (!versionFromName) {
    const rawVersion = path.basename(absolute).match(/_([^_]+)_x64/i)?.[1];
    if (rawVersion) {
      throw new Error(
        `package version ${rawVersion} must be a stable x.y.z release; prerelease and non-stable versions are not accepted`,
      );
    }
    throw new Error(
      `cannot derive a version from ${path.basename(absolute)}; expected _<version>_x64 in the MSI name`,
    );
  }
  return {
    path: absolute,
    bytes: info.size,
    sha256: await fileSha256(absolute),
    versionFromName,
  };
}

export function isStableProductVersion(value) {
  return typeof value === "string" && STABLE_VERSION_PATTERN.test(value);
}

export function packageVersionFromName(packagePath) {
  const match = path.basename(packagePath).match(/_([^_]+)_x64/i);
  return match && isStableProductVersion(match[1]) ? match[1] : null;
}

export function authenticodeSignature(packagePath) {
  const script = [
    `$signature = Get-AuthenticodeSignature -LiteralPath ${psLiteral(packagePath)}`,
    `[pscustomobject]@{`,
    `  status = $signature.Status.ToString()`,
    `  signer = if ($signature.SignerCertificate) { $signature.SignerCertificate.Subject } else { $null }`,
    `} | ConvertTo-Json -Compress`,
  ].join("\n");
  return parseJson(runPowerShell(script));
}

export function listAppProcesses() {
  const script = [
    `$items = @(Get-Process -ErrorAction SilentlyContinue |`,
    `  Where-Object { $_.ProcessName -like '*ai-agent*' -or $_.ProcessName -like '*AI Agent*' -or $_.ProcessName -like '*Sovrel*' } |`,
    `  ForEach-Object { [pscustomobject]@{ id = $_.Id; name = $_.ProcessName; path = $_.Path } })`,
    `ConvertTo-Json -InputObject $items -Compress -Depth 3`,
  ].join("\n");
  const items = parseJson(runPowerShell(script));
  if (!items) return [];
  return Array.isArray(items) ? items : [items];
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

export async function pickFreePort() {
  for (let attempt = 0; attempt < 40; attempt++) {
    const port = 18_000 + Math.floor(Math.random() * 9_000);
    if (port === USER_GATEWAY_PORT) continue;
    if (!(await portInUse(port))) return port;
  }
  throw new Error("could not find a free isolated port");
}

export async function fetchHealth(port, timeoutMs = 1_000) {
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

export function resolveAdminInstallAppDir(extractRoot) {
  return path.join(extractRoot, "PFiles", APP_DIR_NAME);
}

export function validatePayloadLayout(appDir) {
  const gatewayDir = path.join(appDir, "gateway");
  const required = [
    path.join(appDir, "ai-agent-workspace.exe"),
    path.join(gatewayDir, "version.json"),
    path.join(gatewayDir, "runtime", "node.exe"),
    path.join(gatewayDir, "server", "dist", "index.js"),
    path.join(gatewayDir, "web", "index.html"),
    path.join(gatewayDir, "node_modules", "express", "package.json"),
  ];
  const missing = required.filter((file) => !existsSync(file));
  return { ok: missing.length === 0, appDir, gatewayDir, required, missing };
}

export function readExeVersion(exePath) {
  const script = [
    `$info = (Get-Item -LiteralPath ${psLiteral(exePath)}).VersionInfo`,
    `[pscustomobject]@{`,
    `  productVersion = $info.ProductVersion`,
    `  fileVersion = $info.FileVersion`,
    `} | ConvertTo-Json -Compress`,
  ].join("\n");
  return parseJson(runPowerShell(script));
}

export function extractMsi(packagePath, extractRoot, logPath) {
  const result = spawnSync(
    "msiexec.exe",
    ["/a", packagePath, "/qn", `TARGETDIR=${extractRoot}`, "/l*v", logPath],
    { windowsHide: true, timeout: EXTRACT_TIMEOUT_MS },
  );
  if (result.error) {
    throw new Error(`msiexec administrative extract failed to run: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `msiexec administrative extract exited ${result.status}; see ${logPath}`,
    );
  }
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve(true);
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

export function gatewayEnvironment(source, {
  gatewayDir,
  dataDir,
  port,
  codexHome,
  webDir,
  secret,
}) {
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    const normalizedKey = key.toUpperCase();
    if (
      normalizedKey.startsWith("CODEX_HUB_") ||
      normalizedKey === "NODE_OPTIONS" ||
      value === undefined
    ) {
      continue;
    }
    env[key] = value;
  }
  const resolved = {
    ...env,
    HOST: "127.0.0.1",
    PORT: String(port),
    CODEX_HUB_DATA: dataDir,
    CODEX_HUB_ALLOW_INITIAL_SETUP: "1",
    CODEX_HUB_MANAGED: "1",
  };
  if (webDir === undefined) {
    resolved.CODEX_HUB_WEB = path.join(gatewayDir, "web");
  } else if (webDir) {
    resolved.CODEX_HUB_WEB = webDir;
  }
  if (codexHome) resolved.CODEX_HOME = codexHome;
  if (secret) resolved.CODEX_HUB_SECRET = secret;
  return resolved;
}

export async function startPackagedGateway({
  gatewayDir,
  dataDir,
  port,
  timeoutMs,
  logDir,
  cwd,
  codexHome,
  webDir,
  secret,
}) {
  const nodeExe = path.join(gatewayDir, "runtime", "node.exe");
  const entry = path.join(gatewayDir, "server", "dist", "index.js");
  const env = gatewayEnvironment(process.env, {
    gatewayDir,
    dataDir,
    port,
    codexHome,
    webDir,
    secret,
  });

  const child = spawn(nodeExe, [entry], {
    cwd: cwd ?? gatewayDir,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  const output = [];
  const capture = (stream) => {
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      if (output.length < 400) output.push(chunk);
    });
  };
  capture(child.stdout);
  capture(child.stderr);

  const deadline = Date.now() + timeoutMs;
  let health = null;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    health = await fetchHealth(port, 1_000);
    if (health.reachable && health.ok) break;
    await delay(150);
  }

  if (!health?.reachable || !health.ok) {
    const exited = child.exitCode !== null;
    if (!exited) child.kill();
    await waitForExit(child, 5_000);
    const logPath = path.join(logDir, "gateway-output.log");
    await rm(logPath, { force: true });
    await writeFile(logPath, output.join(""));
    throw new Error(
      `packaged Gateway did not become healthy within ${timeoutMs} ms` +
        (exited ? ` (exited ${child.exitCode})` : "") +
        `; output: ${output.join("").slice(-2_000)}`,
    );
  }

  return {
    child,
    health,
    output,
    runtime: processIdentity(child.pid),
  };
}

export async function checkStaticUi(baseUrl) {
  const page = await fetch(`${baseUrl}/`, { signal: AbortSignal.timeout(5_000) });
  if (!page.ok) throw new Error(`GET / returned ${page.status}`);
  const html = await page.text();
  if (!/<div id="root"|id="root"/i.test(html)) {
    throw new Error("GET / did not return the React root document");
  }

  const assets = [...html.matchAll(/(?:src|href)="([^"]+)"/g)]
    .map((match) => match[1])
    .filter((url) => /\.(?:js|css)$/.test(url) && !/^https?:/i.test(url));
  const failures = [];
  for (const asset of assets) {
    const assetUrl = new URL(asset, baseUrl + "/").toString();
    const response = await fetch(assetUrl, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) failures.push({ asset: assetUrl, status: response.status });
  }
  return { htmlBytes: html.length, assets: assets.length, assetFailures: failures };
}

async function renderUi(baseUrl, { localOwnerMode = false } = {}) {
  const browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_CHANNEL || "msedge",
  });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 15_000 });
    const expectedSurface = localOwnerMode ? ".console" : ".login-card";
    await page.locator(expectedSurface).waitFor({ timeout: 15_000 });
    const loginVisible = await page.locator(".login-card").isVisible().catch(() => false);
    const consoleVisible = await page.locator(".console").isVisible().catch(() => false);
    const passwordInputs = await page.locator("input[type=password]").count();
    const title = await page.title();
    const bodyText = (await page.locator("body").innerText()).trim();
    const authMode = localOwnerMode ? "local-owner" : "session";
    const surfaceMatches = localOwnerMode
      ? consoleVisible && !loginVisible
      : loginVisible && passwordInputs > 0;
    return {
      ok: surfaceMatches && pageErrors.length === 0 && bodyText.length > 0,
      authMode,
      title,
      label: localOwnerMode
        ? null
        : await page.locator(".login-mark span").innerText().catch(() => null),
      passwordInputs,
      loginVisible,
      consoleVisible,
      bodyTextLength: bodyText.length,
      pageErrors,
    };
  } finally {
    await browser.close();
  }
}

export async function stopPackagedGateway(child) {
  if (child.exitCode !== null) return { graceful: true, forced: false };
  try {
    child.stdin.write("shutdown\n");
    child.stdin.end();
  } catch {
    // The Gateway may already have closed its stdin.
  }
  const graceful = await waitForExit(child, 15_000);
  if (graceful) return { graceful: true, forced: false };
  child.kill();
  const forced = await waitForExit(child, 5_000);
  return { graceful: false, forced };
}

export function processIdentity(processId) {
  const script = [
    `$item = Get-Process -Id ${Number(processId)} -ErrorAction SilentlyContinue | Select-Object -First 1`,
    `if ($item) {`,
    `  [pscustomobject]@{ id = $item.Id; name = $item.ProcessName; path = $item.Path } | ConvertTo-Json -Compress`,
    `}`,
  ].join("\n");
  return parseJson(runPowerShell(script));
}

export function acceptanceGates(report) {
  const setupStatus = report.gateway?.setupStatus?.body;
  const localOwnerMode = setupStatus?.localOwnerMode === true;
  const setupRequired = setupStatus?.required === true;
  const browserAuthMode = report.ui?.browser?.authMode;
  const authEntryValid = localOwnerMode
    ? setupRequired === false && browserAuthMode === "local-owner"
    : setupRequired === true && browserAuthMode === "session";
  const gates = {
    sha256Matches: report.package?.sha256MatchesExpected === true,
    payloadComplete: report.extraction?.layout?.ok === true,
    stableVersions:
      isStableProductVersion(report.package?.versionFromName) &&
      isStableProductVersion(report.payload?.executableVersion?.productVersion) &&
      isStableProductVersion(report.payload?.executableVersion?.fileVersion) &&
      isStableProductVersion(report.gateway?.health?.version),
    productVersionMatches: report.payload?.productVersionMatches === true,
    fileVersionMatches: report.payload?.fileVersionMatches === true,
    gatewayHealthy: report.gateway?.health?.ok === true,
    gatewayProduct: report.gateway?.health?.product === "ai-agent-workspace",
    gatewayVersionMatchesPackage:
      typeof report.package?.versionFromName === "string" &&
      report.gateway?.health?.version === report.package?.versionFromName,
    authEntryValid,
    staticAssets: report.ui?.static?.assets > 0 && report.ui?.static?.assetFailures?.length === 0,
    browserUi: report.ui?.browser?.ok === true,
    gracefulShutdown: report.gateway?.termination?.graceful === true,
    portReleased: report.gateway?.portReleased === true,
    cleanupRemoved: report.cleanup?.removed === true,
  };
  return { gates, ok: Object.values(gates).every(Boolean) };
}

export function acceptanceStatus(mode, report) {
  if (mode === "dry-run") {
    return { accepted: false, diagnosticOnly: true, exitCode: 0, gates: null };
  }
  const { gates, ok } = acceptanceGates(report);
  return { accepted: ok, diagnosticOnly: false, exitCode: ok ? 0 : 1, gates };
}

export async function runWindowsInstallAcceptance(options) {
  if (process.platform !== "win32") throw new Error("this acceptance slice only runs on Windows");

  const startedAt = new Date().toISOString();
  const report = {
    version: WINDOWS_ACCEPTANCE_VERSION,
    startedAt,
    mode: options.mode,
    ok: false,
    accepted: false,
    diagnosticOnly: options.mode === "dry-run",
    package: null,
    signature: null,
    environment: null,
    extraction: null,
    payload: null,
    gateway: null,
    ui: null,
    gates: null,
    cleanup: null,
    issues: [],
  };

  const packageInfo = await inspectPackage(options.packagePath);
  report.package = {
    ...packageInfo,
    expectedSha256: options.expectedSha256,
    sha256MatchesExpected:
      options.expectedSha256 === null ? null : packageInfo.sha256 === options.expectedSha256,
  };
  report.signature = authenticodeSignature(packageInfo.path);

  const appProcesses = listAppProcesses();
  const userGateway = await fetchHealth(USER_GATEWAY_PORT, 1_500);
  report.environment = {
    appProcesses,
    userGateway,
    shellLaunch: {
      supported: false,
      reason: "Tauri app_local_data_dir is fixed; shell launch cannot be isolated",
    },
  };

  if (options.mode === "dry-run") {
    const status = acceptanceStatus(options.mode, report);
    report.ok = status.accepted;
    report.accepted = status.accepted;
    report.diagnosticOnly = status.diagnosticOnly;
    report.cleanup = {
      attempted: false,
      removed: false,
      reason: "dry-run did not create a temp directory",
    };
    return report;
  }

  const tempBase = await realpath(tmpdir());
  const temp = await mkdtemp(path.join(tempBase, "agent-workspace-install-"));
  const extractRoot = path.join(temp, "unpacked");
  const dataDir = path.join(temp, "hub-data");
  const msiLog = path.join(temp, "msiexec.log");
  let gatewayChild = null;

  try {
    extractMsi(packageInfo.path, extractRoot, msiLog);
    const appDir = resolveAdminInstallAppDir(extractRoot);
    const layout = validatePayloadLayout(appDir);
    report.extraction = { extractRoot, msiLog, layout };
    if (!layout.ok) {
      report.issues.push({
        code: "payload-incomplete",
        message: `missing packaged files: ${layout.missing.join(", ")}`,
      });
    } else {
      report.payload = {
        executable: path.join(appDir, "ai-agent-workspace.exe"),
        executableVersion: readExeVersion(path.join(appDir, "ai-agent-workspace.exe")),
      };
      const productVersion = trimmed(report.payload.executableVersion?.productVersion);
      const fileVersion = trimmed(report.payload.executableVersion?.fileVersion);
      report.payload.productVersionMatches = productVersion === packageInfo.versionFromName;
      report.payload.fileVersionMatches = fileVersion === packageInfo.versionFromName;
      report.payload.versionMatches =
        report.payload.productVersionMatches && report.payload.fileVersionMatches;

      const port = options.port ?? await pickFreePort();
      if (await portInUse(port)) throw new Error(`isolated port ${port} is already in use`);
      report.gateway = { port, dataDir, health: null };

      const gateway = await startPackagedGateway({
        gatewayDir: layout.gatewayDir,
        dataDir,
        port,
        timeoutMs: options.timeoutMs,
        logDir: temp,
      });
      gatewayChild = gateway.child;
      report.gateway.health = gateway.health;
      report.gateway.spawned = true;
      report.gateway.process = gateway.runtime;

      const setupStatus = await fetch(`http://127.0.0.1:${port}/api/auth/setup-status`, {
        signal: AbortSignal.timeout(5_000),
      });
      report.gateway.setupStatus = {
        status: setupStatus.status,
        body: await setupStatus.json().catch(() => null),
      };

      const staticUi = await checkStaticUi(`http://127.0.0.1:${port}`);
      let browserUi;
      try {
        browserUi = await renderUi(`http://127.0.0.1:${port}`, {
          localOwnerMode: report.gateway.setupStatus?.body?.localOwnerMode === true,
        });
      } catch (error) {
        browserUi = { ok: false, error: error.message };
        report.issues.push({ code: "browser-unavailable", message: error.message });
      }
      report.ui = { static: staticUi, browser: browserUi };

      report.gateway.termination = await stopPackagedGateway(gateway.child);
    }
  } finally {
    if (gatewayChild && gatewayChild.exitCode === null) {
      report.gateway.termination = await stopPackagedGateway(gatewayChild);
    }
    if (report.gateway?.port) {
      report.gateway.portReleased = !(await portInUse(report.gateway.port));
    }
    if (options.keep) {
      report.cleanup = { attempted: false, kept: true, removed: false, tempDir: temp };
    } else {
      const resolved = path.resolve(temp);
      if (!resolved.startsWith(tempBase + path.sep)) {
        throw new Error(`refusing to delete ${resolved}: outside the temp base ${tempBase}`);
      }
      await rm(resolved, { recursive: true, force: true, maxRetries: 3 });
      report.cleanup = {
        attempted: true,
        removed: !existsSync(resolved),
        tempDir: resolved,
      };
    }
  }

  if (options.mode === "acceptance") {
    const status = acceptanceStatus(options.mode, report);
    report.gates = status.gates;
    report.ok = status.accepted;
    report.accepted = status.accepted;
    report.diagnosticOnly = status.diagnosticOnly;
    if (!status.accepted) {
      const failed = Object.entries(status.gates)
        .filter(([, passed]) => !passed)
        .map(([name]) => name);
      report.issues.push({ code: "acceptance-gates", message: `failed gates: ${failed.join(", ")}` });
    }
  }
  return report;
}

function printReport(report, json) {
  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  const headline = report.diagnosticOnly
    ? "windows install acceptance DIAGNOSTIC (dry-run; accepted=false)"
    : `windows install acceptance ${report.accepted ? "PASS" : "FAIL"}`;
  const lines = [
    headline,
    `package: ${report.package.path} (${report.package.bytes} bytes, sha256 ${report.package.sha256})`,
    `expected sha256: ${report.package.expectedSha256 ?? "not checked"}`,
    `sha256 match: ${
      report.package.sha256MatchesExpected === null
        ? "not checked"
        : report.package.sha256MatchesExpected
          ? "yes"
          : "no"
    }`,
    `signature: ${report.signature?.status ?? "unknown"}`,
    `existing app processes: ${report.environment.appProcesses.map((item) => item.id).join(", ") || "none"}`,
    `existing gateway: ${report.environment.userGateway.reachable ? `reachable (${report.environment.userGateway.product} ${report.environment.userGateway.version})` : "unreachable"}`,
    `shell launch: unsupported (${report.environment.shellLaunch.reason})`,
  ];
  if (report.extraction) {
    lines.push(`payload: ${report.extraction.layout.ok ? "complete" : "incomplete"}`);
    lines.push(
      `exe version: ${report.payload?.executableVersion?.productVersion ?? "unknown"}` +
        ` (package name ${report.package.versionFromName ?? "unknown"}, ` +
        `match ${report.payload?.versionMatches ? "yes" : "no"})`,
    );
  }
  if (report.gateway?.health) {
    lines.push(
      `gateway: port ${report.gateway.port}, health ${report.gateway.health.ok ? "ok" : "failed"}, ` +
        `product ${report.gateway.health.product}, version ${report.gateway.health.version}`,
    );
    lines.push(
      `gateway process: ${report.gateway.process?.id ?? "unknown"} ` +
        `${report.gateway.process?.path ?? ""} (spawned ${report.gateway.spawned ? "by harness" : "unknown"})`,
    );
    lines.push(`gateway shutdown: ${report.gateway.termination?.graceful ? "graceful" : "forced"}`);
    lines.push(`port released: ${report.gateway.portReleased ? "yes" : "no"}`);
  }
  if (report.ui) {
    lines.push(
      `ui: static assets ${report.ui.static.assets}, browser ${report.ui.browser.ok ? "ok" : "failed"}` +
        (report.ui.browser.label ? ` (${report.ui.browser.label})` : ""),
    );
  }
  if (report.cleanup) {
    lines.push(
      `cleanup: ${report.cleanup.kept
        ? `kept ${report.cleanup.tempDir} (removed=false)`
        : report.cleanup.attempted
          ? `temp removed=${report.cleanup.removed}`
          : report.cleanup.reason ?? "not needed"}`,
    );
  }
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
  const report = await runWindowsInstallAcceptance(options);
  printReport(report, options.json);
  process.exitCode = report.diagnosticOnly ? 0 : report.accepted ? 0 : 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    process.stderr.write(`windows install acceptance failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}
