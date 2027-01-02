#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import {
  ACCEPTANCE_RUN_GATE_ENV,
  NATIVE_ACCEPTANCE_MODES,
  NATIVE_ACCEPTANCE_VERSION,
  assessNativeAcceptanceConfiguration,
  formatNativeAcceptanceReport,
  parseNativeAcceptanceArgs,
  sanitizeDiagnosticText,
} from "./native-multimachine-acceptance-config.mjs";
import { AcceptanceApiError } from "./native-multimachine-api.mjs";
import { createDefaultAcceptanceRuntime } from "./native-multimachine-acceptance-runtime.mjs";

function errorCode(error) {
  if (error instanceof AcceptanceApiError) return error.code;
  if (error && typeof error === "object" && "code" in error) return String(error.code);
  return "internal_error";
}

function errorStage(error, fallback) {
  if (error instanceof AcceptanceApiError && error.stage) return error.stage;
  return fallback;
}

function sanitizeIssues(issues) {
  return (issues ?? []).map((entry) => ({
    code: String(entry.code ?? "issue"),
    field: entry.field ?? "config",
    message: sanitizeDiagnosticText(entry.message ?? ""),
  }));
}

function sanitizeTopology(topology) {
  if (!topology) return null;
  const clean = (entry) => entry ? {
    attempted: entry.attempted === true,
    ok: entry.ok === true,
    classification: entry.classification ?? (entry.ok ? "ok" : "failed"),
    seconds: typeof entry.seconds === "number" ? entry.seconds : null,
    markerMatched: entry.markerMatched === true,
    hops: entry.hops ?? (entry.name === "proxyjump" ? 2 : 1),
    transport: entry.transport ?? null,
  } : null;
  return {
    directTunnel: clean(topology.direct),
    chainedTunnel: clean(topology.chained),
    product: {
      oneHopOnly: topology.product?.oneHopOnly === true,
      multiHopSupported: topology.product?.multiHopSupported === true,
      declaredCapability: topology.product?.declaredCapability ?? "one-hop product routing",
      twoHopDelegationAttempted: false,
    },
  };
}

export function buildAcceptanceGates(report) {
  const gates = {
    nativeWindows: report.platform?.isNativeWindows === true,
    profileValid: report.configuration?.gates?.profileValid === true,
    chainProfileValid: report.configuration?.gates?.chainProfileValid === true,
    artifactsValid: report.configuration?.gates?.artifactsValid === true,
    packageValid: report.configuration?.gates?.packageValid === true,
    runGateOpen: report.configuration?.gates?.runGateOpen === true,
    networkGateOpen: report.configuration?.gates?.networkGateOpen === true,
    preflight: report.preflight?.ok === true,
    gatewayHealthy: report.gateway?.healthy === true,
    staticUi: report.gateway?.staticUi?.assets > 0
      && report.gateway?.staticUi?.assetFailures?.length === 0,
    unrelatedCwd: report.gateway?.launchedFromUnrelatedCwd === true,
    directTunnel: report.topology?.directTunnel?.ok === true,
    chainedTunnel: report.topology?.chainedTunnel?.ok === true,
    productOneHopDeclared: report.topology?.product?.oneHopOnly === true
      && report.topology?.product?.multiHopSupported === false,
    hostSshReady: report.host?.sshReachable === true,
    providerCompatible: report.host?.compatibility?.status === "compatible",
    telemetryFresh: report.host?.telemetry?.status === "fresh",
    workspaceVerified: report.workspace?.verified === true,
    sessionCreated: Boolean(report.session?.id),
    interruptRecovered: report.interruptRecovery?.recoveryProved === true,
    messageReceipt: report.api?.message?.checks?.receiptKnown === true,
    messageSettled: report.api?.message?.checks?.settlementTerminal === true
      && report.api?.message?.settlementState === "completed",
    finalTextConverged: report.api?.converged === true
      && report.ui?.sessionTextConverged === true
      && report.api?.message?.checks?.finalTextMatches === true,
    projectionOrdered: report.api?.projection?.checks?.orderedSequences === true,
    idleAfterFinal: report.api?.projection?.checks?.hasIdleSnapshot === true
      && report.api?.projection?.checks?.completedBeforeIdle === true,
    detailConverged: report.api?.detail?.ok === true && report.api?.sse?.ok === true,
    trustedTpsPresent: report.api?.tps?.present === true,
    trustedTpsAvailable:
      (report.api?.tps?.requiredAvailable ?? report.api?.tps?.available) === true,
    uiTpsLabels: report.ui?.tps?.labelsPresent === true && report.ui?.tps?.available === true,
    uiConsoleClean: report.ui?.consoleErrors?.length === 0
      && report.ui?.pageErrors?.length === 0
      && report.ui?.failedRequests?.length === 0,
    cleanupComplete: report.cleanup?.gatewayStopped === true
      && report.cleanup?.portReleased === true
      && report.cleanup?.tunnelsStopped === true,
  };
  return { gates, ok: Object.values(gates).every(Boolean) };
}

function newReport(options, platform) {
  return {
    version: NATIVE_ACCEPTANCE_VERSION,
    mode: options.mode,
    ok: false,
    accepted: false,
    diagnosticOnly: options.mode !== "run",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    durationMs: null,
    platform: {
      name: platform,
      isNativeWindows: platform === "win32",
    },
    plan: null,
    configuration: null,
    preflight: null,
    gateway: null,
    topology: null,
    host: null,
    workspace: null,
    session: null,
    interruptRecovery: null,
    ui: null,
    api: null,
    cleanup: null,
    steps: [],
    gates: null,
    issues: [],
    warnings: [],
    evidence: null,
  };
}

function recordIssue(report, error, stage) {
  report.issues.push({
    stage: errorStage(error, stage),
    code: errorCode(error),
    message: sanitizeDiagnosticText(error?.message ?? error),
  });
}

async function runStep(report, name, fn) {
  const started = Date.now();
  try {
    const value = await fn();
    report.steps.push({ name, ok: true, durationMs: Date.now() - started });
    return value;
  } catch (error) {
    report.steps.push({
      name,
      ok: false,
      durationMs: Date.now() - started,
      code: errorCode(error),
    });
    throw error;
  }
}

function markPreflight(report, result) {
  report.preflight = result;
  for (const issue of result?.primary?.issues ?? []) {
    report.issues.push({ stage: "preflight-primary", ...issue });
  }
  for (const issue of result?.chain?.issues ?? []) {
    report.issues.push({ stage: "preflight-chain", ...issue });
  }
}

async function writeEvidence(report, evidenceDir) {
  if (!evidenceDir) return;
  await mkdir(evidenceDir, { recursive: true });
  const file = path.join(evidenceDir, "report.json");
  const payload = {
    ...report,
    evidence: {
      ...report.evidence,
      dirBasename: path.basename(evidenceDir),
      reportFile: "report.json",
    },
  };
  await writeFile(file, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  report.evidence = payload.evidence;
}

export async function runNativeMultimachineAcceptance(options, {
  env = process.env,
  cwd = process.cwd(),
  platform = process.platform,
  runtime = null,
  now = Date.now,
} = {}) {
  const startedMs = now();
  const report = newReport(options, platform);
  let configuration = null;
  let workspace = null;
  let gateway = null;
  let tunnels = null;
  let runtimeImpl = runtime;
  let runtimeStarted = false;

  try {
    configuration = await assessNativeAcceptanceConfiguration(options, { env, cwd, platform });
    report.plan = configuration.plan;
    report.configuration = { gates: configuration.gates };
    report.issues.push(...sanitizeIssues(configuration.issues));
    report.warnings.push(...(configuration.warnings ?? []).map((entry) => sanitizeDiagnosticText(entry)));

    if (options.mode === "dry-run") {
      report.ok = configuration.ready;
      report.diagnosticOnly = true;
      return report;
    }

    if (configuration.issues.length > 0) {
      report.ok = false;
      return report;
    }
    runtimeImpl = runtimeImpl ?? createDefaultAcceptanceRuntime({ env });
    runtimeStarted = true;
    if (options.mode === "preflight") {
      const preflight = await runStep(report, "preflight", () => runtimeImpl.assessPreflight({
        mode: "preflight",
        primaryEnv: configuration.primaryEnv,
        chainEnv: configuration.chainEnv,
        timeoutMs: options.timeoutMs,
        sshTimeoutMs: options.sshTimeoutMs,
      }));
      markPreflight(report, preflight);
      report.ok = preflight?.ok === true;
      report.diagnosticOnly = true;
      return report;
    }

    const preflight = await runStep(report, "preflight", () => runtimeImpl.assessPreflight({
      mode: "run",
      primaryEnv: configuration.primaryEnv,
      chainEnv: configuration.chainEnv,
      timeoutMs: options.timeoutMs,
      sshTimeoutMs: options.sshTimeoutMs,
    }));
    markPreflight(report, preflight);
    if (!preflight?.ok) throw new AcceptanceApiError("SSH/provider preflight did not pass", {
      stage: "preflight",
      code: "preflight_failed",
    });

    workspace = await runStep(report, "package", () => runtimeImpl.prepareGateway({
      packageInfo: configuration.packageInfo,
      evidenceDir: configuration.context.evidenceDir,
      secretFile: configuration.context.secretFile,
      options: { ...options, platform },
      runId: configuration.context.runId,
    }));

    gateway = await runStep(report, "gateway", () => runtimeImpl.startGateway({
      workspace,
      options: { ...options, platform },
      runId: configuration.context.runId,
    }));
    report.gateway = {
      port: gateway.port,
      healthy: gateway.health?.ok === true,
      product: gateway.health?.product ?? null,
      version: gateway.health?.version ?? null,
      launchedFromUnrelatedCwd: true,
      explicitWebOverride: false,
      staticUi: gateway.staticUi,
      setupRequired: gateway.auth?.setupRequired === true,
      authMode: gateway.auth?.authMode ?? "session",
      processId: gateway.process?.id ?? null,
    };

    tunnels = await runStep(report, "topology", () => runtimeImpl.runTunnels({
      config: configuration.config,
      chainConfig: configuration.chainConfig,
      workspace,
      options: { ...options, platform },
    }));
    report.topology = sanitizeTopology(tunnels);

    const hostState = await runStep(report, "host", () => runtimeImpl.runHost({
      client: gateway.client,
      config: configuration.config,
      runId: configuration.context.runId,
      timeoutMs: options.timeoutMs,
    }));
    report.host = {
      id: hostState.hostId,
      sshReachable: hostState.sshReachable === true,
      status: hostState.hostStatus ?? null,
      compatibility: hostState.compatibility,
      telemetry: hostState.telemetry,
    };
    report.workspace = {
      id: hostState.workspaceId,
      verified: hostState.workspaceVerified === true,
    };
    report.session = {
      id: hostState.sessionId,
      targetHostId: hostState.target?.identity?.hostId ?? null,
      targetProviderId: hostState.target?.identity?.providerId ?? null,
      targetGenerationPresent: Boolean(hostState.target?.identity?.agentGeneration),
    };

    report.interruptRecovery = await runStep(report, "interrupt-recovery", () =>
      runtimeImpl.runInterrupt({
        client: gateway.client,
        state: hostState,
        timeoutMs: options.timeoutMs,
      }));

    const ui = await runStep(report, "ui", () => runtimeImpl.runUi({
      gateway,
      state: hostState,
      evidenceDir: configuration.context.evidenceDir,
      options: { ...options, platform },
    }));
    report.ui = {
      ok: ui.ok,
      authMode: ui.authMode ?? null,
      messageId: ui.messageId,
      finalTextBytes: ui.finalTextBytes,
      receipt: ui.receipt,
      initialSettlement: ui.initialSettlement,
      tps: {
        labelsPresent: ui.tps?.labelsPresent === true,
        available: ui.tps?.available === true,
      },
      sessionTextConverged: ui.sessionTextConverged === true,
      pageErrors: ui.pageErrors ?? [],
      consoleErrors: ui.consoleErrors ?? [],
      failedRequests: ui.failedRequests ?? [],
      screenshots: (ui.screenshots ?? []).map((entry) => path.basename(entry)),
    };

    const api = await runStep(report, "api-verification", () => runtimeImpl.verifyApi({
      client: gateway.client,
      state: hostState,
      ui,
      timeoutMs: options.timeoutMs,
    }));
    report.api = {
      ...api,
      message: api.message
        ? { ...api.message, finalText: undefined }
        : null,
      projection: api.projection
        ? { ...api.projection, finalText: undefined }
        : null,
    };

    report.gates = buildAcceptanceGates(report).gates;
    report.ok = Object.values(report.gates).every(Boolean);
    report.accepted = report.ok;
  } catch (error) {
    recordIssue(report, error, report.steps.at(-1)?.name ?? "workflow");
    report.ok = false;
    report.accepted = false;
    report.gates = buildAcceptanceGates(report).gates;
  } finally {
    if (options.mode === "run" && runtimeImpl && runtimeStarted) {
      try {
        report.cleanup = await runtimeImpl.cleanup({
          workspace,
          gateway,
          tunnels,
          options: { ...options, platform },
        });
      } catch (error) {
        recordIssue(report, error, "cleanup");
        report.cleanup = {
          gatewayStopped: false,
          portReleased: false,
          tunnelsStopped: false,
          runtimeRootRemoved: false,
        };
      }
      if (report.gates) {
        report.gates.cleanupComplete = report.cleanup?.gatewayStopped === true
          && report.cleanup?.portReleased === true
          && report.cleanup?.tunnelsStopped === true;
        report.ok = Object.values(report.gates).every(Boolean);
        report.accepted = report.ok && report.mode === "run";
      }
      try {
        await writeEvidence(report, configuration?.context?.evidenceDir ?? workspace?.evidenceDir ?? null);
      } catch (error) {
        recordIssue(report, error, "evidence-write");
        report.ok = false;
        report.accepted = false;
      }
    }
    report.finishedAt = new Date().toISOString();
    report.durationMs = Math.max(0, now() - startedMs);
  }
  return report;
}

function usage() {
  return [
    "Usage:",
    "  node scripts/native-multimachine-acceptance.mjs --profile <path-or-alias> \\",
    "    --chain-profile <path-or-alias> --package <Sovrel_x.y.z_x64.msi> \\",
    "    --expected-sha256 <64hex> --evidence-dir <path> --mode dry-run|preflight|run [--json]",
    "",
    "Required inputs:",
    "  --profile <path|alias>        primary isolated Tier-2 SSH profile",
    "  --chain-profile <path|alias>  isolated second-hop profile for raw ProxyJump proof",
    "  --package <path>              packaged Windows MSI (never guessed)",
    "  --expected-sha256 <64hex>     required for preflight and run",
    "  --evidence-dir <path>         required for run; stores sanitized report + screenshots",
    "",
    "Optional:",
    "  --env-file <path>             allowlisted KEY=VALUE env file; process env wins",
    "  --gateway-secret-file <path>  secret by reference; omitted -> ephemeral random secret",
    "  --run-id <8-32hex>            expands {runId} in both profiles",
    "  --gateway-port <1024..65535>  isolated port; 8060 is always rejected",
    "  --browser-channel <name>      Playwright channel (default: Edge on native Windows)",
    "  --keep                        keep the isolated runtime temp directory on completion",
    "",
    "Run gate: --run plus SOVREL_MULTIMACHINE_ACCEPTANCE_ALLOW_RUN=1 and ",
    "CODEX_SSH_TIER2_ALLOW_NETWORK=1. Dry-run is the default and never opens a socket.",
    "Secrets are accepted only as file paths/references and are never printed.",
  ].join("\n");
}

async function main(argv) {
  let options;
  try {
    options = parseNativeAcceptanceArgs(argv, process.env);
  } catch (error) {
    console.error(`${error.message}\n\n${usage()}`);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    console.log(usage());
    return;
  }
  if (!NATIVE_ACCEPTANCE_MODES.includes(options.mode)) {
    throw new Error(`unsupported acceptance mode: ${options.mode}`);
  }
  const report = await runNativeMultimachineAcceptance(options);
  console.log(options.json ? JSON.stringify(report, null, 2) : formatNativeAcceptanceReport(report));
  process.exitCode = options.mode === "run"
    ? (report.accepted ? 0 : 1)
    : (report.ok ? 0 : 1);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(`native-multimachine-acceptance: ${sanitizeDiagnosticText(error?.message ?? error)}`);
    process.exitCode = 1;
  }
}
