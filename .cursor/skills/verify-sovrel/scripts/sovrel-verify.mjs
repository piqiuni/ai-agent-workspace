#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import { buildAndStamp, validateBuildStamp } from "./build-stamp.mjs";
import { sanitizeText, sanitizedWrite } from "./evidence.mjs";
import { classifyCleanupOwnership, LAUNCH_FLAG, listeningPids } from "./ownership.mjs";
import { createExclusiveEvidenceDirectory, validateRunId } from "./run-files.mjs";
import {
  freePort,
  gitHead,
  http,
  loginApi,
  loopbackHost,
  packageVersion,
  processAlive,
  processCommandLine,
  removeOwnedScratch,
  waitForHealth,
} from "./runtime.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "../../../..");
const stateSchema = 1;

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    const key = token.slice(2);
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      flags[key] = true;
    } else {
      flags[key] = next;
      index += 1;
    }
  }
  return { positional, flags };
}

function defaultRunId() {
  return `run-${Date.now()}-${randomBytes(4).toString("hex")}`;
}

function runIdOf(flags, required = true) {
  const value = flags["run-id"];
  if (!required && value === undefined) return defaultRunId();
  assert.equal(typeof value, "string", "Pass --run-id <id>.");
  return validateRunId(value);
}

function evidenceDirOf(runId) {
  const root = path.resolve(repoRoot, "artifacts", "verify-sovrel");
  const target = path.resolve(root, runId);
  assert.ok(target.startsWith(`${root}${path.sep}`), "evidence path escaped the artifact root");
  return target;
}

function statePathOf(runId) {
  return path.join(evidenceDirOf(runId), ".state.json");
}

async function writeJson(filePath, value, mode) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, { mode });
}

async function loadState(runId) {
  const statePath = statePathOf(runId);
  const state = JSON.parse(await fsp.readFile(statePath, "utf8"));
  assert.equal(state.schemaVersion, stateSchema, "unsupported verification state schema");
  assert.equal(state.runId, runId, "verification state belongs to another run");
  assert.equal(new URL(state.url).hostname, loopbackHost, "refusing a non-loopback instance");
  return state;
}

async function startInstance(flags) {
  const build = await validateBuildStamp(repoRoot);
  const runId = runIdOf(flags, false);
  const evidenceDir = evidenceDirOf(runId);
  const statePath = statePathOf(runId);
  try {
    await createExclusiveEvidenceDirectory(repoRoot, runId);
  } catch (error) {
    if (error?.code === "EEXIST") throw new Error(`run-id was already used: ${runId}`);
    throw error;
  }

  const tempRoot = await fsp.realpath(os.tmpdir());
  const dataDir = await fsp.mkdtemp(path.join(tempRoot, "sovrel-verify-data-"));
  const workspaceRoot = await fsp.mkdtemp(path.join(tempRoot, "sovrel-verify-workspace-"));
  const homeDir = await fsp.mkdtemp(path.join(tempRoot, "sovrel-verify-home-"));
  const workspaceDir = path.join(workspaceRoot, "alpha");
  await fsp.mkdir(workspaceDir);
  const instanceToken = randomUUID();
  const launchId = randomUUID();
  await fsp.writeFile(path.join(dataDir, ".verify-sovrel-instance"), `${instanceToken}\n`, {
    mode: 0o600,
  });
  const port = await freePort();
  const adminUser = `verify-${randomBytes(5).toString("hex")}`;
  const adminPassword = randomBytes(24).toString("base64url");
  const logFd = fs.openSync(path.join(dataDir, "gateway.log"), "a");
  const missingProviders = path.join(homeDir, "missing-provider");
  const gatewayEntry = path.join(repoRoot, "server", "dist", "index.js");
  const child = spawn(process.execPath, [gatewayEntry, `${LAUNCH_FLAG}=${launchId}`], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOST: loopbackHost,
      PORT: String(port),
      CODEX_HUB_DATA: dataDir,
      CODEX_HUB_ADMIN_USER: adminUser,
      CODEX_HUB_ADMIN_PASSWORD: adminPassword,
      CODEX_HUB_SECRET: randomBytes(32).toString("base64url"),
      CODEX_HUB_ALLOW_INITIAL_SETUP: "0",
      CODEX_HUB_REMOTE_SECURITY_MODE: "loopback-dev",
      CODEX_HUB_CODEX_BIN: `${missingProviders}-codex`,
      CODEX_HUB_CLAUDE_BIN: `${missingProviders}-claude`,
      CODEX_HUB_AGY_BIN: `${missingProviders}-agy`,
      HOME: homeDir,
      USERPROFILE: homeDir,
      APPDATA: path.join(homeDir, "AppData", "Roaming"),
      LOCALAPPDATA: path.join(homeDir, "AppData", "Local"),
      CODEX_HOME: path.join(homeDir, ".codex"),
      CLAUDE_CONFIG_DIR: path.join(homeDir, ".claude"),
      PASEO_HOME: path.join(homeDir, ".paseo"),
      XDG_CONFIG_HOME: path.join(homeDir, ".config"),
    },
    detached: true,
    windowsHide: true,
    stdio: ["ignore", logFd, logFd],
  });
  fs.closeSync(logFd);
  assert.ok(child.pid, "Gateway did not start");
  child.unref();

  const state = {
    schemaVersion: stateSchema,
    runId,
    pid: child.pid,
    port,
    url: `http://${loopbackHost}:${port}`,
    dataDir,
    workspaceRoot,
    workspaceDir,
    homeDir,
    repoRoot,
    gitSha: await gitHead(),
    sourceFingerprint: build.source.sha256,
    artifactTreeSha256: build.artifacts.treeSha256,
    buildStampBuiltAt: build.stamp.builtAt,
    expectedVersion: await packageVersion(),
    adminUser,
    adminPassword,
    sessionCookie: "",
    instanceToken,
    launchId,
    initialDoctorEvidence: "",
    browserRunIds: [],
    createdAt: new Date().toISOString(),
  };
  await writeJson(statePath, state, 0o600);

  try {
    const health = await waitForHealth(state);
    assert.equal(health.version, state.expectedVersion, "Gateway version differs from package.json");
    state.sessionCookie = await loginApi(state);
    const initialDoctor = await doctorState(state, "initial-start");
    state.initialDoctorEvidence = initialDoctor.evidenceFile;
    await writeJson(statePath, state, 0o600);
    console.log(
      sanitizeText(
        `Started Sovrel verification run ${runId}\nURL: ${state.url}\nEvidence: ${evidenceDir}\nPID: ${state.pid}\n`,
        state,
      ).trim(),
    );
  } catch (error) {
    const stopped = await stopOwnedInstance(state);
    if (stopped.portReleased) {
      await removeOwnedScratch(state);
      await fsp.rm(statePath, { force: true });
    }
    await sanitizedWrite(
      path.join(evidenceDir, "start-failure.json"),
      {
        schemaVersion: 1,
        feature: "launch",
        level: "V4",
        commitSha: state.gitSha,
        exitCode: 1,
        error: sanitizeText(error instanceof Error ? error.message : String(error), state),
        cleanup: stopped,
      },
      state,
    );
    throw new Error(sanitizeText(error instanceof Error ? error.message : String(error), state));
  }
}

async function sentinelMatchesRun(state) {
  try {
    const sentinel = await fsp.readFile(path.join(state.dataDir, ".verify-sovrel-instance"), "utf8");
    return sentinel.trim() === state.instanceToken;
  } catch {
    return false;
  }
}

async function ownershipCheck(state) {
  const processWasAlive = processAlive(state.pid);
  let portOwners = [];
  let portQueryError = "";
  try {
    portOwners = await listeningPids(state.port);
  } catch (error) {
    portQueryError = error instanceof Error ? error.message : String(error);
  }
  let commandLine = "";
  if (processWasAlive) {
    try {
      commandLine = await processCommandLine(state.pid);
    } catch {
      commandLine = "";
    }
  }
  const decision = classifyCleanupOwnership({
    pid: state.pid,
    processWasAlive,
    portOwners,
    commandLine,
    launchId: state.launchId,
    sentinelMatches: processWasAlive && (await sentinelMatchesRun(state)),
  });
  if (portQueryError) {
    return {
      ...decision,
      action: "refuse",
      processOwnedByVerification: false,
      portReleased: false,
      refusedReason: `cannot prove Port ownership: ${portQueryError}`,
    };
  }
  return { ...decision, processWasAlive };
}

async function stopOwnedInstance(state) {
  const first = await ownershipCheck(state);
  if (first.action !== "kill") return { ...first, processWasAlive: processAlive(state.pid) };
  const second = await ownershipCheck(state);
  if (second.action !== "kill") {
    return {
      ...second,
      refusedReason: `ownership changed before stop: ${second.refusedReason || "process state changed"}`,
    };
  }
  try {
    process.kill(state.pid);
  } catch (error) {
    const current = await ownershipCheck(state);
    if (current.action === "none") return current;
    return {
      ...current,
      refusedReason: `stop signal was not delivered safely: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  for (let attempt = 0; attempt < 50 && processAlive(state.pid); attempt += 1) {
    await delay(100);
  }
  if (processAlive(state.pid) && process.platform !== "win32") {
    process.kill(state.pid, "SIGKILL");
    for (let attempt = 0; attempt < 20 && processAlive(state.pid); attempt += 1) await delay(100);
  }
  if (processAlive(state.pid)) {
    return {
      ...second,
      action: "refuse",
      portReleased: false,
      refusedReason: "verified Gateway PID did not exit after a bounded stop attempt",
    };
  }
  let after;
  try {
    after = await listeningPids(state.port);
  } catch (error) {
    return {
      ...second,
      action: "killed",
      portReleased: false,
      refusedReason: `could not verify port release: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (after.length > 0) {
    return {
      ...second,
      action: "killed",
      portReleased: false,
      portOwners: after,
      refusedReason: "isolated port was rebound by another process during cleanup",
    };
  }
  return { ...second, action: "killed", portReleased: true, portOwners: [] };
}

async function doctorState(state, label = "manual") {
  const build = await validateBuildStamp(repoRoot);
  assert.equal(build.stamp.commitSha, state.gitSha, "build stamp commit differs from the run source");
  assert.equal(build.source.sha256, state.sourceFingerprint, "build source fingerprint changed since launch");
  assert.equal(
    build.artifacts.treeSha256,
    state.artifactTreeSha256,
    "build artifacts changed since launch",
  );
  const identity = await ownershipCheck(state);
  assert.equal(identity.action, "kill", identity.refusedReason || "Gateway ownership is not verified");
  assert.equal(await gitHead(), state.gitSha, "checkout HEAD changed since launch; rebuild and relaunch");
  assert.equal(await packageVersion(), state.expectedVersion, "package version changed since launch");
  const health = await waitForHealth(state);
  assert.equal(health.version, state.expectedVersion, "Gateway health version does not match package.json");
  const me = await http(`${state.url}/api/me`, {
    headers: { cookie: state.sessionCookie },
  });
  assert.equal(me.status, 200, "stored authenticated session is not readable");
  assert.equal(me.json?.user?.username, state.adminUser, "authenticated user identity does not match");
  const workspaces = await http(`${state.url}/api/workspaces`, {
    headers: { cookie: state.sessionCookie },
  });
  assert.equal(workspaces.status, 200, "Workspace read model is unavailable");
  const projects = await http(`${state.url}/api/projects`, {
    headers: { cookie: state.sessionCookie },
  });
  assert.equal(projects.status, 200, "Project read model is unavailable");
  const safeLabel = /^[a-z0-9-]+$/.test(label) ? label : "manual";
  const evidenceFile = `doctor-${safeLabel}-${Date.now()}-${randomBytes(3).toString("hex")}.json`;
  const summary = {
    schemaVersion: 1,
    evidenceFile,
    runId: state.runId,
    checkedAt: new Date().toISOString(),
    commitSha: state.gitSha,
    environment: { platform: process.platform, arch: process.arch, node: process.version },
    url: state.url,
    pid: state.pid,
    portOwnerVerified: true,
    launchIdentityVerified: true,
    build: {
      sourceFingerprint: state.sourceFingerprint,
      artifactTreeSha256: state.artifactTreeSha256,
      builtAt: state.buildStampBuiltAt,
    },
    product: health.product,
    version: health.version,
    authenticated: true,
    workspaceCount: Array.isArray(workspaces.json?.workspaces) ? workspaces.json.workspaces.length : null,
    projectCount: Array.isArray(projects.json?.projects) ? projects.json.projects.length : null,
    dataIsolation: { sentinelVerified: true, dataDir: "$VERIFY_DATA" },
  };
  await sanitizedWrite(path.join(evidenceDirOf(state.runId), evidenceFile), summary, state);
  return summary;
}

async function doctorCommand(flags) {
  const runId = runIdOf(flags);
  const state = await loadState(runId);
  const summary = await doctorState(state, "manual");
  console.log(
    sanitizeText(
      `Doctor passed for ${runId}: ${summary.product} ${summary.version}, pid ${summary.pid}, authenticated, ${summary.workspaceCount} workspaces / ${summary.projectCount} projects. Snapshot: ${summary.evidenceFile}`,
      state,
    ),
  );
}

async function launchBrowser() {
  const requested = process.env.PLAYWRIGHT_CHANNEL || process.env.SOVREL_VERIFY_BROWSER;
  const channels = [...new Set([requested, "msedge", "chrome"].filter(Boolean))];
  const errors = [];
  for (const channel of channels) {
    try {
      const browser = await chromium.launch({
        channel,
        headless: process.env.SOVREL_VERIFY_HEADED !== "1",
      });
      return { browser, channel };
    } catch (error) {
      errors.push(`${channel}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(
    `Could not launch an installed Chromium browser. Set PLAYWRIGHT_CHANNEL to msedge or chrome.\n${errors.join("\n")}`,
  );
}

async function driveWorkspace(flags) {
  const runId = runIdOf(flags);
  const state = await loadState(runId);
  const evidenceDir = evidenceDirOf(runId);
  const evidenceFile = path.join(evidenceDir, "workspace-evidence.json");
  const browserRunId = randomUUID();
  state.browserRunIds.push(browserRunId);
  const evidence = {
    schemaVersion: 1,
    feature: "workspaces",
    level: "V4",
    runId,
    runMarker: browserRunId,
    commitSha: state.gitSha,
    environment: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
    },
    commands: [
      `node .cursor/skills/verify-sovrel/scripts/sovrel-verify.mjs doctor --run-id ${runId}`,
      `node .cursor/skills/verify-sovrel/scripts/sovrel-verify.mjs drive workspace --run-id ${runId}`,
    ],
    userActions: [
      "Submit the isolated admin credentials through the rendered Login form.",
      "Seed one local Host through an independent authenticated production Hosts API request before opening the browser.",
      "Open Settings, select Projects, open Add folder manually.",
      "Enter the logical Project name and real temporary absolute folder, then choose Add to list.",
      "Choose Verify path and wait for the persisted Verified badge.",
    ],
    observed: {},
    sideEffects: {},
    doctorSnapshots: {
      initialStart: state.initialDoctorEvidence || null,
      preDrive: null,
      postDrive: null,
    },
    mockBoundaries: "None for browser, Gateway, SQLite, authentication, Host path report, or Workspace UI. No external provider was called.",
    evidenceFiles: {},
    unverified: [
      "Remote SSH/Agent/WebSocket Host behavior",
      "Installed Tauri desktop behavior",
      "Real Provider sessions and paid model calls",
      "Mobile/native-device behavior",
    ],
    exitCode: 1,
  };

  let browser;
  let browserChannel = "";
  try {
    const doctor = await doctorState(state, "pre-drive");
    evidence.doctorSnapshots.preDrive = doctor.evidenceFile;
    evidence.environment.gatewayVersion = doctor.version;
    const hostSeed = await http(`${state.url}/api/hosts`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: state.sessionCookie,
      },
      body: JSON.stringify({ name: "Verification local", kind: "local" }),
    });
    assert.equal(hostSeed.status, 200, `Host seed returned ${hostSeed.status}`);
    const hostId = hostSeed.json?.host?.id;
    assert.equal(typeof hostId, "string", "Host seed did not return an ID");

    const launched = await launchBrowser();
    browser = launched.browser;
    browserChannel = launched.channel;
    evidence.environment.browserChannel = browserChannel;

    const context = await browser.newContext({
      locale: "en-US",
      viewport: { width: 1440, height: 900 },
    });
    await context.addInitScript(() => {
      localStorage.setItem("codex.prefs.locale", "en-US");
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(state.url, { waitUntil: "domcontentloaded" });
    await page.locator("form.login-form input[name=username]").waitFor();
    await page.locator("input[name=username]").fill(state.adminUser);
    await page.locator("input[name=password]").fill(state.adminPassword);
    await page.locator("form.login-form button[type=submit]").click();
    await page.locator('[data-activity-action="settings"]').waitFor();

    await page.locator('[data-activity-action="settings"]').click();
    const dialog = page.getByRole("dialog", { name: "Settings" });
    await dialog.waitFor();
    await page.locator("#settings-group-projects").click();
    await page.locator('[data-project-action="manual-add"]').click();
    const manualForm = page.locator('[data-testid="manual-add-form"]');
    await manualForm.waitFor();
    await manualForm.locator('select[aria-label="Workspace host"]').selectOption(hostId);
    await manualForm.locator('input[aria-label="Project"]').fill("Verify workspace");
    await manualForm.locator('input[aria-label="Workspace path"]').fill(state.workspaceDir);
    await page.locator('[data-project-action="manual-add"]').scrollIntoViewIfNeeded();
    const createResponsePromise = page.waitForResponse((response) => {
      const request = response.request();
      return request.method() === "POST" && new URL(response.url()).pathname === "/api/workspaces";
    });
    await manualForm.getByRole("button", { name: "Add to list", exact: true }).click();
    const createResponse = await createResponsePromise;
    assert.equal(createResponse.status(), 201, "Workspace creation did not return 201");
    const created = await createResponse.json();
    const workspaceId = created?.workspace?.id;
    const projectId = created?.workspace?.projectId;
    assert.equal(typeof workspaceId, "string", "Workspace creation did not return an ID");
    assert.equal(typeof projectId, "string", "Workspace was not grouped under the created Project");

    const row = page.locator(".project-workspace-row").filter({ hasText: "Verify workspace" });
    await row.waitFor();
    const pathMask = [
      page.locator(".project-workspace-row__path"),
      page.locator(".project-status-banner"),
    ];
    await row.screenshot({ path: path.join(evidenceDir, "workspace-before.png"), mask: pathMask, maskColor: "#111827" });
    const verifyResponsePromise = page.waitForResponse((response) => {
      const request = response.request();
      return (
        request.method() === "POST" &&
        /^\/api\/workspaces\/[^/]+\/verify$/.test(new URL(response.url()).pathname)
      );
    });
    await row.locator("[data-workspace-verify]").click();
    const verifyResponse = await verifyResponsePromise;
    const verifyBody = await verifyResponse.json();
    assert.equal(verifyResponse.status(), 200, "Host path verification did not return 200");
    assert.equal(verifyBody?.verification?.state, "verified", "Host path report was not verified");
    await row.locator(".chip--ok").filter({ hasText: "Verified" }).waitFor();
    await dialog.screenshot({ path: path.join(evidenceDir, "workspace-verified.png"), mask: pathMask, maskColor: "#111827" });
    const aria = sanitizeText(
      await page.locator(".settings-drawer").ariaSnapshot(),
      state,
    );
    await fsp.writeFile(path.join(evidenceDir, "workspace-verified.aria.txt"), `${aria}\n`);

    const workspaces = await http(`${state.url}/api/workspaces`, {
      headers: { cookie: state.sessionCookie },
    });
    assert.equal(workspaces.status, 200, "independent Workspace read-back failed");
    const persisted = workspaces.json?.workspaces?.find((entry) => entry.id === workspaceId);
    assert.ok(persisted, "created Workspace was not present in the independent read-back");
    assert.equal(persisted.projectId, projectId, "independent Project assignment disagrees");
    assert.equal(persisted.verification?.state, "verified", "independent verification state disagrees");
    const projects = await http(`${state.url}/api/projects`, {
      headers: { cookie: state.sessionCookie },
    });
    assert.equal(projects.status, 200, "independent Project read-back failed");
    const persistedProject = projects.json?.projects?.find((entry) => entry.id === projectId);
    assert.equal(persistedProject?.name, "Verify workspace", "independent Project name disagrees");
    assert.equal(
      workspaces.json?.workspaces?.length,
      1,
      "isolated verification discovered workspace state outside the helper-created folder",
    );
    assert.equal(
      projects.json?.projects?.length,
      1,
      "isolated verification discovered Project state outside the helper-created Project",
    );
    const hosts = await http(`${state.url}/api/hosts`, {
      headers: { cookie: state.sessionCookie },
    });
    assert.equal(hosts.status, 200, "independent Host read-back failed");
    assert.equal(hosts.json?.hosts?.length, 1, "isolated verification contains unexpected Host rows");
    assert.deepEqual(pageErrors, [], `browser emitted page errors: ${pageErrors.join("; ")}`);
    const postDoctor = await doctorState(state, "post-drive");
    assert.equal(postDoctor.workspaceCount, 1, "post-drive Doctor observed unexpected Workspace rows");
    assert.equal(postDoctor.projectCount, 1, "post-drive Doctor observed unexpected Project rows");
    evidence.doctorSnapshots.postDrive = postDoctor.evidenceFile;

    evidence.observed = {
      loginRendered: true,
      hostSeededThroughAuthenticatedProductionApi: true,
      workspaceCreatedThroughBrowserUi: true,
      createResponseStatus: createResponse.status(),
      verifyResponseStatus: verifyResponse.status(),
      verificationState: persisted.verification.state,
      verifiedBadgeVisible: true,
      screenTextAssertions: ["Verify workspace", "Verified"],
      absolutePathRedactedInScreenshots: true,
      readOnlyRecheck: true,
      independentSessionUsedForRecheck: true,
      isolatedRowCounts: { hosts: 1, projects: 1, workspaces: 1 },
    };
    evidence.sideEffects = {
      hostRowsCreated: 1,
      projectRowsCreated: 1,
      workspaceRowsCreated: 1,
      verificationRows: 1,
      underlyingWorkspaceFolderCreated: true,
      browserMocksInstalled: 0,
      externalProviderCalls: 0,
    };
    evidence.evidenceFiles = {
      screenshotBefore: "workspace-before.png",
      screenshotVerified: "workspace-verified.png",
      ariaSnapshot: "workspace-verified.aria.txt",
      doctorSnapshots: evidence.doctorSnapshots,
    };
    evidence.exitCode = 0;
    await sanitizedWrite(evidenceFile, evidence, state);
    console.log(
      sanitizeText(
        `Workspace V4 journey passed for ${runId}. Evidence: ${evidenceFile}`,
        state,
      ),
    );
  } catch (error) {
    evidence.error = sanitizeText(error instanceof Error ? error.message : String(error), state);
    evidence.environment.browserChannel = browserChannel || evidence.environment.browserChannel;
    await sanitizedWrite(evidenceFile, evidence, state);
    throw new Error(evidence.error);
  } finally {
    try {
      await browser?.close();
    } finally {
      await writeJson(statePathOf(runId), state, 0o600);
    }
  }
}

async function inspectGet(flags, positional) {
  const runId = runIdOf(flags);
  assert.equal(positional[0], "get", "Usage: inspect get /api/<read-only-path> --run-id <id>");
  const apiPath = positional[1];
  assert.equal(typeof apiPath, "string", "Provide an API path.");
  assert.ok(apiPath.startsWith("/api/"), "inspect only accepts /api/ paths");
  const parsed = new URL(apiPath, "http://localhost");
  assert.equal(parsed.origin, "http://localhost", "path must be relative to the isolated Gateway");
  assert.equal(parsed.pathname.startsWith("/api/"), true, "inspect only accepts /api/ paths");
  const state = await loadState(runId);
  await doctorState(state, "pre-inspect");
  const result = await http(`${state.url}${parsed.pathname}${parsed.search}`, {
    headers: { cookie: state.sessionCookie },
  });
  assert.ok(result.status >= 200 && result.status < 300, `GET ${parsed.pathname} returned ${result.status}`);
  const sanitized = sanitizeText(result.text, state);
  const save = flags.save;
  if (save !== undefined) {
    assert.equal(typeof save, "string", "--save requires a file name");
    assert.equal(path.basename(save), save, "--save must be a plain evidence file name");
    assert.match(save, /^[A-Za-z0-9._-]+$/, "--save contains unsupported characters");
    await fsp.mkdir(evidenceDirOf(runId), { recursive: true });
    await fsp.writeFile(path.join(evidenceDirOf(runId), save), `${sanitized}\n`);
    console.log(`Saved sanitized GET receipt to artifacts/verify-sovrel/${runId}/${save}`);
  }
  console.log(sanitized);
}

async function cleanupRun(flags) {
  const runId = runIdOf(flags);
  const state = await loadState(runId);
  const evidenceDir = evidenceDirOf(runId);
  const initiallyAlive = processAlive(state.pid);
  const result = {
    schemaVersion: 1,
    runId,
    cleanedAt: new Date().toISOString(),
    processWasAlive: initiallyAlive,
    processOwnedByVerification: false,
    portReleased: false,
    portOwners: [],
    scratchRemoved: false,
    stateRemoved: false,
    evidencePreserved: [],
    refusedReason: null,
  };

  const stopped = await stopOwnedInstance(state);
  result.processWasAlive = stopped.processWasAlive ?? initiallyAlive;
  result.processOwnedByVerification = stopped.processOwnedByVerification === true;
  result.portReleased = stopped.portReleased === true;
  result.portOwners = stopped.portOwners ?? [];
  result.evidencePreserved = (await fsp.readdir(evidenceDir)).filter((name) => name !== ".state.json");
  if (stopped.action === "refuse" || !result.portReleased) {
    result.refusedReason = stopped.refusedReason || "cleanup ownership could not be proven";
    await sanitizedWrite(path.join(evidenceDir, "cleanup.json"), result, state);
    throw new Error(`Cleanup refused: ${result.refusedReason}`);
  }

  await removeOwnedScratch(state);
  result.scratchRemoved = true;
  await fsp.rm(statePathOf(runId), { force: true });
  result.stateRemoved = !fs.existsSync(statePathOf(runId));
  await sanitizedWrite(path.join(evidenceDir, "cleanup.json"), result, state);
  console.log(
    sanitizeText(
      `Cleaned verification run ${runId}. Preserved ${result.evidencePreserved.length} evidence files.`,
      state,
    ),
  );
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const command = positional.shift();
  if (command === "build") {
    const stamp = await buildAndStamp(repoRoot);
    console.log(
      `Build stamped: source ${stamp.sourceFingerprint.sha256}, artifacts ${stamp.artifactTreeSha256} (${stamp.artifactFileCount} files).`,
    );
    return;
  }
  if (command === "start") return startInstance(flags);
  if (command === "doctor") return doctorCommand(flags);
  if (command === "drive") {
    assert.equal(positional[0], "workspace", "Only 'drive workspace' is built in.");
    return driveWorkspace(flags);
  }
  if (command === "inspect") return inspectGet(flags, positional);
  if (command === "cleanup") return cleanupRun(flags);
  throw new Error(
    "Usage: sovrel-verify.mjs <build|start|doctor|drive workspace|inspect get <path>|cleanup> --run-id <id>",
  );
}

main().catch(async (error) => {
  const message = error instanceof Error ? error.message : String(error);
  const { flags } = parseArgs(process.argv.slice(2));
  let state = null;
  if (typeof flags["run-id"] === "string") {
    try {
      state = await loadState(flags["run-id"]);
    } catch {
      state = null;
    }
  }
  console.error(sanitizeText(message, state));
  process.exitCode = 1;
});
