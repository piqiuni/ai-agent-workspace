import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";

import {
  AcceptanceApiError,
  createAcceptanceApiClient,
  runHostFlow,
  runInterruptRecovery,
  verifyAcceptanceApi,
} from "./native-multimachine-api.mjs";
import {
  extractMsi,
  pickFreePort,
  portInUse,
  readExeVersion,
  resolveAdminInstallAppDir,
  startPackagedGateway,
  stopPackagedGateway,
  validatePayloadLayout,
  checkStaticUi,
} from "./windows-install-acceptance.mjs";
import { runRawSshTunnelChecks } from "./native-multimachine-tunnels.mjs";
import { runAcceptanceUi } from "./native-multimachine-ui.mjs";
import { runTier2Preflight } from "./tier2-preflight.mjs";
import { sanitizeDiagnosticText } from "./native-multimachine-acceptance-config.mjs";

function sshRunner(args, { timeoutMs }) {
  const result = spawnSync("ssh", args, {
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 256 * 1024,
  });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout,
    stderr: result.stderr,
    error: result.error ? { message: result.error.message, code: result.error.code } : null,
  };
}

function summarizePreflight(report) {
  const remote = report?.ssh?.report ?? {};
  return {
    ok: report?.ok === true,
    mode: report?.mode ?? "preflight",
    refusal: report?.refusal
      ? {
        code: report.refusal.code,
        message: sanitizeDiagnosticText(report.refusal.message),
      }
      : null,
    network: {
      allowed: report?.network?.allowed === true,
      connected: report?.network?.connected === true,
    },
    ssh: {
      attempted: report?.ssh?.attempted === true,
      exitStatus: report?.ssh?.exitStatus ?? null,
      error: report?.ssh?.error ? sanitizeDiagnosticText(report.ssh.error) : null,
      stderr: report?.ssh?.stderr ? sanitizeDiagnosticText(report.ssh.stderr) : null,
    },
    remote: remote.hostname ? {
      hostname: sanitizeDiagnosticText(remote.hostname),
      user: sanitizeDiagnosticText(remote.user),
      branch: report?.isolation?.branch ?? null,
      codexBinPresent: Boolean(remote.codex_bin),
      codexVersion: sanitizeDiagnosticText(remote.codex_version ?? ""),
    } : null,
    issues: (report?.issues ?? []).map((entry) => ({
      code: entry.code,
      field: entry.field,
      message: sanitizeDiagnosticText(entry.message),
    })),
  };
}

function relativeInside(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function randomPassword() {
  return randomBytes(24).toString("hex");
}

export function createDefaultAcceptanceRuntime({ env = process.env, deps = {} } = {}) {
  return {
    async assessPreflight({ mode, primaryEnv, chainEnv, timeoutMs = 20_000, sshTimeoutMs = 20_000 }) {
      const runner = deps.sshRunner ?? sshRunner;
      if (mode === "dry-run") {
        return { ok: true, skipped: true, primary: null, chain: null };
      }
      const primary = await runTier2Preflight({
        mode: "preflight",
        env: primaryEnv,
        timeoutMs: sshTimeoutMs,
        sshRunner: runner,
      });
      const chain = await runTier2Preflight({
        mode: "preflight",
        env: chainEnv,
        timeoutMs: sshTimeoutMs,
        sshRunner: runner,
      });
      const summary = {
        ok: primary.ok === true && chain.ok === true,
        skipped: false,
        primary: summarizePreflight(primary),
        chain: summarizePreflight(chain),
      };
      return summary;
    },

    async prepareGateway({ packageInfo, evidenceDir, secretFile, options, runId }) {
      if ((options.platform ?? process.platform) !== "win32") {
        throw new AcceptanceApiError("packaged Gateway acceptance requires native Windows", {
          stage: "package",
          code: "native_windows_required",
        });
      }
      const tempBase = await realpath(os.tmpdir());
      const runtimeRoot = await mkdtemp(path.join(tempBase, `sovrel-native-multimachine-${runId}-`));
      const extractRoot = path.join(runtimeRoot, "unpacked");
      const dataDir = path.join(runtimeRoot, "hub-data");
      const localCodexHome = path.join(runtimeRoot, "local-codex-home");
      const unrelatedCwd = path.join(runtimeRoot, "unrelated-cwd");
      const msiLog = path.join(runtimeRoot, "msiexec.log");
      await Promise.all([
        mkdir(dataDir, { recursive: true, mode: 0o700 }),
        mkdir(localCodexHome, { recursive: true, mode: 0o700 }),
        mkdir(unrelatedCwd, { recursive: true, mode: 0o700 }),
        mkdir(evidenceDir, { recursive: true }),
      ]);
      const extraction = deps.extractMsi ?? extractMsi;
      extraction(packageInfo.path, extractRoot, msiLog);
      const appDir = resolveAdminInstallAppDir(extractRoot);
      const layout = validatePayloadLayout(appDir);
      if (!layout.ok) {
        throw new AcceptanceApiError(
          `packaged payload is incomplete: ${layout.missing.map((entry) => path.basename(entry)).join(", ")}`,
          { stage: "package", code: "payload_incomplete" },
        );
      }
      const exePath = path.join(appDir, "ai-agent-workspace.exe");
      const executableVersion = process.platform === "win32"
        ? readExeVersion(exePath)
        : null;
      const secret = secretFile
        ? (await readFile(secretFile, "utf8")).trim()
        : randomBytes(32).toString("hex");
      if (!secret || secret.length > 4096 || /[\u0000-\u001f\u007f]/.test(secret)) {
        throw new AcceptanceApiError("gateway secret reference is invalid", {
          stage: "package",
          code: "secret_reference_invalid",
        });
      }
      return {
        runtimeRoot,
        tempBase,
        extractRoot,
        gatewayDir: layout.gatewayDir,
        dataDir,
        localCodexHome,
        unrelatedCwd,
        evidenceDir,
        secret,
        packageVersion: packageInfo.versionFromName,
        executableVersion,
      };
    },

    async startGateway({ workspace, options, runId }) {
      const port = options.gatewayPort ?? await pickFreePort();
      if (await portInUse(port)) {
        throw new AcceptanceApiError(`isolated port ${port} is already in use`, {
          stage: "gateway",
          code: "port_in_use",
        });
      }
      const gateway = await startPackagedGateway({
        gatewayDir: workspace.gatewayDir,
        dataDir: workspace.dataDir,
        port,
        timeoutMs: options.timeoutMs,
        logDir: workspace.runtimeRoot,
        cwd: workspace.unrelatedCwd,
        codexHome: workspace.localCodexHome,
        webDir: null,
        secret: workspace.secret,
      });
      const baseUrl = `http://127.0.0.1:${port}`;
      const staticUi = await checkStaticUi(baseUrl);
      if (staticUi.assetFailures?.length) {
        await stopPackagedGateway(gateway.child);
        throw new AcceptanceApiError("packaged UI static assets failed from unrelated cwd", {
          stage: "gateway-ui",
          code: "static_assets_failed",
        });
      }
      const client = createAcceptanceApiClient(baseUrl, { fetcher: deps.fetch });
      const username = `acceptance-${runId}`;
      const password = deps.gatewayPassword ?? randomPassword();
      const auth = await client.setupAndLogin({ username, password });
      return {
        baseUrl,
        port,
        child: gateway.child,
        health: gateway.health,
        process: gateway.runtime,
        staticUi,
        client,
        auth: {
          username,
          password,
          setupRequired: auth.setupRequired,
          authMode: auth.authMode,
        },
        stop: async () => stopPackagedGateway(gateway.child),
      };
    },

    async runTunnels({ config, chainConfig, workspace, options }) {
      if (deps.runTunnels) return deps.runTunnels({ config, chainConfig, workspace, options });
      return runRawSshTunnelChecks({
        primary: config,
        chain: chainConfig,
        runtimeRoot: workspace.runtimeRoot,
        timeoutMs: options.sshTimeoutMs,
        sshTimeoutMs: options.sshTimeoutMs,
        deps: deps.tunnelDeps,
      });
    },

    async runHost({ client, config, runId, timeoutMs }) {
      return runHostFlow(client, { config, runId, timeoutMs });
    },

    async runInterrupt({ client, state, timeoutMs }) {
      return runInterruptRecovery(client, {
        hostId: state.hostId,
        sessionId: state.sessionId,
        timeoutMs,
      });
    },

    async runUi({ gateway, state, evidenceDir, options }) {
      return runAcceptanceUi({
        baseUrl: gateway.baseUrl,
        hostId: state.hostId,
        sessionId: state.sessionId,
        auth: gateway.auth,
        evidenceDir,
        browserChannel: options.browserChannel,
        timeoutMs: options.timeoutMs,
        deps: deps.uiDeps,
      });
    },

    async verifyApi({ client, state, ui, timeoutMs }) {
      return verifyAcceptanceApi(client, {
        hostId: state.hostId,
        sessionId: state.sessionId,
        messageId: ui.messageId,
        expectedFinalText: ui.finalText,
        timeoutMs,
      });
    },

    async cleanup({ workspace, gateway, tunnels, options }) {
      const result = {
        gatewayStopped: false,
        gatewayGraceful: false,
        portReleased: false,
        tunnelsStopped: true,
        remoteFixturesRemoved: null,
        runtimeRootRemoved: false,
      };
      if (gateway) {
        try {
          const stopped = gateway.stop
            ? await gateway.stop()
            : await stopPackagedGateway(gateway.child);
          result.gatewayStopped = Boolean(stopped?.graceful || stopped?.forced);
          result.gatewayGraceful = stopped?.graceful === true;
          for (let attempt = 0; attempt < 20 && gateway.port; attempt += 1) {
            if (!(await portInUse(gateway.port))) {
              result.portReleased = true;
              break;
            }
            await delay(150);
          }
        } catch {
          result.portReleased = gateway.port ? !(await portInUse(gateway.port)) : false;
        }
      } else {
        result.portReleased = true;
      }
      if (tunnels?.direct?.stop) {
        result.tunnelsStopped = result.tunnelsStopped && tunnels.direct.stop.stopped !== false;
      }
      if (tunnels?.chained?.stop) {
        result.tunnelsStopped = result.tunnelsStopped && tunnels.chained.stop.stopped !== false;
      }
      result.remoteFixturesRemoved = result.tunnelsStopped;
      if (workspace && !options.keep && !relativeInside(workspace.runtimeRoot, workspace.evidenceDir)) {
        const resolved = path.resolve(workspace.runtimeRoot);
        if (relativeInside(workspace.tempBase, resolved) && existsSync(resolved)) {
          await rm(resolved, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
          result.runtimeRootRemoved = !existsSync(resolved);
        }
      }
      return result;
    },
  };
}
