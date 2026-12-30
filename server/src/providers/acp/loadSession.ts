import path from "node:path";
import type { HostRow } from "../../db.js";
import { ensureHostEnabled } from "../../hostDisabled.js";
import {
  ACP_PROTOCOL_VERSION,
  AcpProviderError,
  bounded,
  fail,
} from "./types.js";
import {
  parsePromptCapabilities,
  parseSessionCapabilities,
} from "./prompt.js";
import { acpLaunchForHost, hostSupportsAcp } from "./registry.js";
import {
  acpSessionFor,
  basenameOf,
  canonicalSessionId,
  notifyAcpSessionActivated,
  sessions,
  sessionKey,
  type AcpSessionState,
} from "./sessionStore.js";
import { applyConfigOptions, applyModels } from "./commands.js";
import { attachSession } from "./updates.js";
import {
  getDefaultAcpIdleReleaseMs,
  initializeParams,
  openClient,
  releaseIdleAcpSession,
  scheduleIdleRelease,
} from "./session.js";
import { ensureAcpSessionCapacity } from "./pool.js";

function isAbsoluteForHost(host: HostRow, cwd: string): boolean {
  if (!cwd) return false;
  if (host.config.kind === "ssh") {
    return cwd.startsWith("/") || path.posix.isAbsolute(cwd);
  }
  return path.isAbsolute(cwd);
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Hydrates an idle-released or historical AGY session through ACP
 * `session/load` (falling back to `session/resume` when advertised) so
 * existing conversations can keep accepting image attachments and SSH sends.
 */
export async function loadAcpSession(
  userId: string,
  host: HostRow,
  conversationId: string,
  cwd: string,
  options?: {
    idleReleaseMs?: number;
    launchOverride?: { command: string; args: string[] };
    requireImageInput?: boolean;
  },
): Promise<AcpSessionState> {
  const bareId = conversationId.trim().replace(/^agy:/, "");
  if (!bareId) {
    fail(400, "validation_failed", "invalid AGY conversation id");
  }
  const existing = acpSessionFor(userId, host.id, bareId);
  if (existing) {
    if (options?.requireImageInput && existing.promptCapabilities?.image !== true) {
      fail(
        409,
        "image_input_unsupported",
        "This AGY ACP session does not advertise image prompt support",
      );
    }
    return existing;
  }

  ensureHostEnabled(host.config);
  if (!hostSupportsAcp(host)) {
    fail(409, "conflict", "ACP is available only on local and SSH Hosts");
  }
  const launch = options?.launchOverride ?? acpLaunchForHost(host);
  if (!launch) fail(409, "conflict", "AGY ACP is not configured for this Host");
  if (!isAbsoluteForHost(host, cwd)) {
    fail(409, "path_unverified", "verify a Workspace before loading an ACP session");
  }
  ensureAcpSessionCapacity(host.id, releaseIdleAcpSession);

  const adapter = openClient({
    host: host.config,
    command: launch.command,
    args: launch.args,
    cwd: host.config.kind === "local" ? cwd : null,
  });
  // Ignore historical replay notifications emitted while session/load hydrates.
  let detachReplay = adapter.onMessage(() => {});
  try {
    const init = (await adapter.request("initialize", initializeParams(), 20_000)) as Record<
      string,
      unknown
    >;
    const version = Number(init?.protocolVersion);
    if (version !== ACP_PROTOCOL_VERSION) {
      fail(
        502,
        "upstream_failed",
        `ACP protocol version ${String(init?.protocolVersion ?? "unknown")} is not supported`,
      );
    }
    const sessionCapabilities = parseSessionCapabilities(init);
    const promptCapabilities = parsePromptCapabilities(init);
    const agentCaps = recordOf(init?.agentCapabilities ?? init?.agent_capabilities);
    const canLoad = Boolean(
      agentCaps?.loadSession === true ||
        agentCaps?.load_session === true ||
        (sessionCapabilities && Object.hasOwn(sessionCapabilities, "load") && sessionCapabilities.load),
    );
    const canResume = Boolean(
      sessionCapabilities && Object.hasOwn(sessionCapabilities, "resume") && sessionCapabilities.resume,
    );

    if (options?.requireImageInput && promptCapabilities?.image !== true) {
      fail(
        409,
        "image_input_unsupported",
        "This AGY ACP adapter does not advertise image prompt support",
      );
    }
    if (!canLoad && !canResume) {
      fail(
        409,
        "image_input_unsupported",
        "This AGY ACP adapter does not support loading existing sessions",
      );
    }

    let result: Record<string, unknown>;
    if (canLoad) {
      try {
        result = (await adapter.request(
          "session/load",
          { sessionId: bareId, cwd, mcpServers: [] },
          30_000,
        )) as Record<string, unknown>;
      } catch (loadError) {
        if (!canResume) throw loadError;
        result = (await adapter.request(
          "session/resume",
          { sessionId: bareId, cwd, mcpServers: [] },
          30_000,
        )) as Record<string, unknown>;
      }
    } else {
      result = (await adapter.request(
        "session/resume",
        { sessionId: bareId, cwd, mcpServers: [] },
        30_000,
      )) as Record<string, unknown>;
    }

    const now = Date.now();
    const canonicalId = canonicalSessionId(bareId);
    const state: AcpSessionState = {
      userId,
      hostId: host.id,
      hostName: host.config.name,
      acpSessionId: bareId,
      canonicalId,
      cwd,
      title: `AGY · ${basenameOf(cwd)}`,
      status: "idle",
      createdAt: now,
      updatedAt: now,
      lastAccessedAt: now,
      turns: [],
      currentTurnId: null,
      usage: null,
      configOptions: [],
      availableCommands: [],
      pendingPermissions: new Map(),
      listeners: new Set(),
      adapter,
      turnCounter: 0,
      toolCallIds: new Set(),
      error: null,
      sessionCapabilities,
      promptCapabilities,
      sharedAdapter: false,
      idleReleaseMs:
        typeof options?.idleReleaseMs === "number" &&
        Number.isFinite(options.idleReleaseMs) &&
        options.idleReleaseMs >= 0
          ? Math.trunc(options.idleReleaseMs)
          : getDefaultAcpIdleReleaseMs(),
      idleReleaseTimer: null,
    };
    applyConfigOptions(state, result?.configOptions);
    applyModels(state, result?.models);
    detachReplay();
    detachReplay = () => {};
    attachSession(state);
    sessions.set(sessionKey(userId, host.id, canonicalId), state);
    scheduleIdleRelease(state);
    notifyAcpSessionActivated(state);
    return state;
  } catch (error) {
    detachReplay();
    adapter.close();
    if (error instanceof AcpProviderError) throw error;
    const stderr = adapter.stderrSummary;
    fail(
      502,
      "upstream_failed",
      stderr
        ? `AGY ACP failed to load session: ${bounded(stderr, 500)}`
        : `AGY ACP failed to load session: ${(error as Error).message}`,
    );
  }
}
