import crypto from "node:crypto";
import path from "node:path";
import type { HostRow } from "../../db.js";
import { ensureHostEnabled } from "../../hostDisabled.js";
import {
  ACP_PROTOCOL_VERSION,
  MAX_ITEM_TEXT,
  MAX_TRANSCRIPT_TURNS,
  PROMPT_TIMEOUT_MS,
  AcpProviderError,
  type AcpConfigOption,
  type AcpPromptImage,
  type AcpTransportOptions,
  bounded,
  fail,
  text,
} from "./types.js";
import {
  buildAcpPromptBlocks,
  parsePromptCapabilities,
  parseSessionCapabilities,
} from "./prompt.js";
import { acpLaunchForHost, hostSupportsAcp } from "./registry.js";
import { AcpStdioClient } from "./stdio.js";
import {
  acpSessionFor,
  basenameOf,
  canonicalSessionId,
  notifyAcpSessionActivated,
  sessions,
  sessionKey,
  touchAcpSession,
  type AcpSessionState,
  type AcpTurnState,
} from "./sessionStore.js";
import {
  ensureAcpSessionCapacity,
  hasRemainingAdapterRef,
  isAcpSessionBusy,
  resolveAcpIdleDelayMs,
} from "./pool.js";
import {
  acpSessionSnapshot,
  ensureTurn,
  notify,
  pushTurnPatch,
  updateStatus,
} from "./projection.js";
import {
  applyConfigOptions,
  applyModels,
  isAcpModelOption,
  isAcpThinkingOption,
} from "./commands.js";
import { attachSession, handleSessionUpdate } from "./updates.js";
import { setLocalAgyHubTurnActive } from "../../sessions/localAgySessions.js";

export const DEFAULT_ACP_IDLE_RELEASE_MS = 15_000;

let configuredIdleReleaseMs: number | null = null;

export function getDefaultAcpIdleReleaseMs(): number {
  if (configuredIdleReleaseMs !== null) return configuredIdleReleaseMs;
  const raw = Number(process.env.CODEX_HUB_ACP_IDLE_RELEASE_MS);
  if (Number.isFinite(raw) && raw >= 0) return Math.trunc(raw);
  return DEFAULT_ACP_IDLE_RELEASE_MS;
}

export function setDefaultAcpIdleReleaseMs(ms: number | null): void {
  if (ms === null) {
    configuredIdleReleaseMs = null;
    return;
  }
  configuredIdleReleaseMs = Number.isFinite(ms) && ms >= 0 ? Math.trunc(ms) : DEFAULT_ACP_IDLE_RELEASE_MS;
}

function clearIdleReleaseTimer(state: AcpSessionState): void {
  if (state.idleReleaseTimer) {
    clearTimeout(state.idleReleaseTimer);
    state.idleReleaseTimer = null;
  }
}

export function releaseIdleAcpSession(state: AcpSessionState): boolean {
  clearIdleReleaseTimer(state);
  if (isAcpSessionBusy(state)) {
    return false;
  }
  const key = sessionKey(state.userId, state.hostId, state.canonicalId);
  if (sessions.get(key) === state) {
    sessions.delete(key);
  }
  setLocalAgyHubTurnActive(state.acpSessionId, false);
  notify(state, "handoff", {
    threadId: state.canonicalId,
    conversationId: state.acpSessionId,
    reason: "idle_release",
    target: "localAgyTail",
  });
  if (!hasRemainingAdapterRef(state.adapter)) state.adapter.close();
  state.listeners.clear();
  return true;
}

export function scheduleIdleRelease(state: AcpSessionState): void {
  clearIdleReleaseTimer(state);
  if (isAcpSessionBusy(state)) {
    return;
  }
  const delayMs = resolveAcpIdleDelayMs(state, getDefaultAcpIdleReleaseMs());
  if (delayMs <= 0) return;
  const timer = setTimeout(() => {
    releaseIdleAcpSession(state);
  }, delayMs);
  timer.unref?.();
  state.idleReleaseTimer = timer;
}

export function initializeParams(): Record<string, unknown> {
  return {
    protocolVersion: ACP_PROTOCOL_VERSION,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    },
    clientInfo: {
      name: "ai-agent-workspace",
      title: "AI Agent Workspace",
      version: process.env.CODEX_HUB_VERSION || "0.1.31",
    },
  };
}

export function openClient(options: {
  host: AcpTransportOptions["host"];
  command: string;
  args: string[];
  cwd: string | null;
}): AcpStdioClient {
  try {
    return new AcpStdioClient(options);
  } catch (error) {
    return fail(
      502,
      "upstream_failed",
      `AGY ACP failed to start: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

export async function createAcpSession(
  userId: string,
  host: HostRow,
  cwd: string,
  launchOverride?: { command: string; args: string[] },
  options?: { idleReleaseMs?: number },
): Promise<AcpSessionState> {
  ensureHostEnabled(host.config);
  if (!hostSupportsAcp(host)) {
    fail(409, "conflict", "ACP is available only on local and SSH Hosts");
  }
  const launch = launchOverride ?? acpLaunchForHost(host);
  if (!launch) fail(409, "conflict", "AGY ACP is not configured for this Host");
  if (!cwd || !path.isAbsolute(cwd)) {
    fail(409, "path_unverified", "verify a Workspace before creating an ACP session");
  }
  ensureAcpSessionCapacity(host.id, releaseIdleAcpSession);
  const adapter = openClient({
    host: host.config,
    command: launch.command,
    args: launch.args,
    cwd: host.config.kind === "local" ? cwd : null,
  });
  const earlyUpdates: Record<string, unknown>[] = [];
  let detachEarly = adapter.onMessage((message) => {
    if (message.method === "session/update" && message.params) {
      earlyUpdates.push(message.params);
    }
  });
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
    const result = (await adapter.request(
      "session/new",
      { cwd, mcpServers: [] },
      30_000,
    )) as Record<string, unknown>;
    const acpSessionId = text(result?.sessionId);
    if (!acpSessionId) fail(502, "upstream_failed", "ACP agent did not return a session ID");
    const now = Date.now();
    const canonicalId = canonicalSessionId(acpSessionId);
    const state: AcpSessionState = {
      userId,
      hostId: host.id,
      hostName: host.config.name,
      acpSessionId,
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
      sessionCapabilities: parseSessionCapabilities(init),
      promptCapabilities: parsePromptCapabilities(init),
      sharedAdapter: false,
      idleReleaseMs:
        typeof options?.idleReleaseMs === "number" && Number.isFinite(options.idleReleaseMs) && options.idleReleaseMs >= 0
          ? Math.trunc(options.idleReleaseMs)
          : getDefaultAcpIdleReleaseMs(),
      idleReleaseTimer: null,
    };
    applyConfigOptions(state, result?.configOptions);
    applyModels(state, result?.models);
    detachEarly();
    detachEarly = () => {};
    attachSession(state);
    for (const update of earlyUpdates) {
      if (String(update.sessionId ?? "") === acpSessionId) {
        handleSessionUpdate(state, update);
      }
    }
    sessions.set(sessionKey(userId, host.id, canonicalId), state);
    scheduleIdleRelease(state);
    notifyAcpSessionActivated(state);
    return state;
  } catch (error) {
    detachEarly();
    adapter.close();
    if (error instanceof AcpProviderError) throw error;
    const stderr = adapter.stderrSummary;
    fail(
      502,
      "upstream_failed",
      stderr
        ? `AGY ACP failed to start: ${bounded(stderr, 500)}`
        : `AGY ACP failed to start: ${(error as Error).message}`,
    );
  }
}

/**
 * Creates an ACP-native side chat only when the agent explicitly advertises
 * `sessionCapabilities.fork`. Unknown or older adapters fail closed; the
 * caller must not fall back to an ordinary `session/new` and call it native.
 */
export async function forkAcpSession(
  userId: string,
  host: HostRow,
  parentSessionId: string,
  cwd: string,
  options?: { idleReleaseMs?: number; launchOverride?: { command: string; args: string[] } },
): Promise<AcpSessionState> {
  ensureHostEnabled(host.config);
  if (!hostSupportsAcp(host)) {
    fail(409, "conflict", "ACP is available only on local and SSH Hosts");
  }
  const activeParent = acpSessionFor(userId, host.id, parentSessionId);
  if (activeParent) {
    const capabilities = activeParent.sessionCapabilities;
    if (!capabilities || !Object.hasOwn(capabilities, "fork") || !capabilities.fork) {
      fail(
        409,
        "platform_unsupported",
        "This AGY ACP adapter does not advertise native session/fork support",
      );
    }
    if (!cwd || !path.isAbsolute(cwd)) {
      fail(409, "path_unverified", "verify a Workspace before forking an ACP session");
    }
    ensureAcpSessionCapacity(host.id, releaseIdleAcpSession);
    const result = (await activeParent.adapter.request(
      "session/fork",
      {
        sessionId: activeParent.acpSessionId,
        cwd,
        mcpServers: [],
      },
      30_000,
    )) as Record<string, unknown>;
    const acpSessionId = text(result?.sessionId);
    if (!acpSessionId) fail(502, "upstream_failed", "ACP agent did not return a forked session ID");
    if (acpSessionId === activeParent.acpSessionId) {
      fail(502, "upstream_failed", "ACP agent returned the parent session as a fork");
    }
    const now = Date.now();
    const canonicalId = canonicalSessionId(acpSessionId);
    const state: AcpSessionState = {
      userId,
      hostId: host.id,
      hostName: host.config.name,
      acpSessionId,
      canonicalId,
      cwd,
      title: `AGY Side · ${basenameOf(cwd)}`,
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
      adapter: activeParent.adapter,
      turnCounter: 0,
      toolCallIds: new Set(),
      error: null,
      sessionCapabilities: capabilities,
      promptCapabilities: activeParent.promptCapabilities,
      sharedAdapter: true,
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
    attachSession(state);
    sessions.set(sessionKey(userId, host.id, canonicalId), state);
    scheduleIdleRelease(state);
    notifyAcpSessionActivated(state);
    return state;
  }
  const launch = options?.launchOverride ?? acpLaunchForHost(host);
  if (!launch) fail(409, "conflict", "AGY ACP is not configured for this Host");
  if (!cwd || !path.isAbsolute(cwd)) {
    fail(409, "path_unverified", "verify a Workspace before forking an ACP session");
  }
  ensureAcpSessionCapacity(host.id, releaseIdleAcpSession);
  const adapter = openClient({
    host: host.config,
    command: launch.command,
    args: launch.args,
    cwd: host.config.kind === "local" ? cwd : null,
  });
  const earlyUpdates: Record<string, unknown>[] = [];
  let detachEarly = adapter.onMessage((message) => {
    if (message.method === "session/update" && message.params) {
      earlyUpdates.push(message.params);
    }
  });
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
    const capabilities = parseSessionCapabilities(init);
    if (!capabilities || !Object.hasOwn(capabilities, "fork") || !capabilities.fork) {
      fail(
        409,
        "platform_unsupported",
        "This AGY ACP adapter does not advertise native session/fork support",
      );
    }
    const result = (await adapter.request(
      "session/fork",
      {
        sessionId: parentSessionId,
        cwd,
        mcpServers: [],
      },
      30_000,
    )) as Record<string, unknown>;
    const acpSessionId = text(result?.sessionId);
    if (!acpSessionId) fail(502, "upstream_failed", "ACP agent did not return a forked session ID");
    if (acpSessionId === parentSessionId) {
      fail(502, "upstream_failed", "ACP agent returned the parent session as a fork");
    }
    const now = Date.now();
    const canonicalId = canonicalSessionId(acpSessionId);
    const state: AcpSessionState = {
      userId,
      hostId: host.id,
      hostName: host.config.name,
      acpSessionId,
      canonicalId,
      cwd,
      title: `AGY Side · ${basenameOf(cwd)}`,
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
      sessionCapabilities: capabilities,
      promptCapabilities: parsePromptCapabilities(init),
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
    detachEarly();
    detachEarly = () => {};
    attachSession(state);
    for (const update of earlyUpdates) {
      if (String(update.sessionId ?? "") === acpSessionId) {
        handleSessionUpdate(state, update);
      }
    }
    sessions.set(sessionKey(userId, host.id, canonicalId), state);
    scheduleIdleRelease(state);
    notifyAcpSessionActivated(state);
    return state;
  } catch (error) {
    detachEarly();
    adapter.close();
    if (error instanceof AcpProviderError) throw error;
    const stderr = adapter.stderrSummary;
    fail(
      502,
      "upstream_failed",
      stderr
        ? `AGY ACP side chat failed: ${bounded(stderr, 500)}`
        : `AGY ACP side chat failed: ${(error as Error).message}`,
    );
  }
}

export async function startAcpPrompt(
  userId: string,
  hostId: string,
  canonicalId: string,
  prompt: string,
  options: { images?: readonly AcpPromptImage[] } = {},
): Promise<{ ok: true; mode: string; turnId: string }> {
  const state = acpSessionFor(userId, hostId, canonicalId);
  if (!state) fail(404, "not_found", "ACP session not found");
  const images = options.images ?? [];
  if (!prompt.trim() && images.length === 0) fail(400, "validation_failed", "message is empty");
  if (images.length > 0 && state.promptCapabilities?.image !== true) {
    fail(
      409,
      "image_input_unsupported",
      "This ACP agent does not advertise image prompt support",
    );
  }
  const promptBlocks =
    images.length > 0
      ? buildAcpPromptBlocks(prompt, images)
      : [{ type: "text", text: prompt }];
  if (state.status === "running" || state.status === "waiting") {
    fail(409, "conflict", "ACP session is still answering");
  }
  if (!state.adapter.alive) {
    fail(502, "upstream_failed", state.error ?? "ACP agent is not running");
  }
  clearIdleReleaseTimer(state);
  touchAcpSession(state);
  state.turnCounter += 1;
  const now = Date.now();
  const turnId = `${state.canonicalId}:turn:${state.turnCounter}`;
  const userItemId = `${turnId}:user:${crypto.randomUUID()}`;
  const turn: AcpTurnState = {
    id: turnId,
    status: "running",
    startedAt: now,
    completedAt: null,
    items: new Map([
      [
        userItemId,
        {
          id: userItemId,
          type: "userMessage",
          text: bounded(prompt, MAX_ITEM_TEXT),
          media: images.flatMap((image) => (image.media ? [image.media] : [])),
          raw: null,
        },
      ],
    ]),
    messageItems: new Map(),
    error: null,
  };
  state.turns.push(turn);
  if (state.turns.length > MAX_TRANSCRIPT_TURNS) state.turns.shift();
  state.currentTurnId = turnId;
  state.updatedAt = now;
  updateStatus(state, "running");
  setLocalAgyHubTurnActive(state.acpSessionId, true);
  notify(state, "snapshot", acpSessionSnapshot(state));

  void state.adapter
    .request(
      "session/prompt",
      {
        sessionId: state.acpSessionId,
        prompt: promptBlocks,
      },
      PROMPT_TIMEOUT_MS,
    )
    .then((result) => {
      const response =
        result && typeof result === "object"
          ? (result as Record<string, unknown>)
          : {};
      const stopReason = text(response.stopReason) || "end_turn";
      turn.status =
        stopReason === "cancelled"
          ? "cancelled"
          : stopReason === "max_tokens" ||
              stopReason === "max_turn_requests" ||
              stopReason === "refusal"
            ? "failed"
            : "completed";
      turn.completedAt = Date.now();
      turn.error =
        turn.status === "failed" ? `ACP stopped: ${stopReason}` : null;
      state.updatedAt = Date.now();
      state.currentTurnId = null;
      updateStatus(state, turn.status === "failed" ? "error" : "idle");
      pushTurnPatch(state, turn);
      setLocalAgyHubTurnActive(state.acpSessionId, false);
      scheduleIdleRelease(state);
    })
    .catch((error: Error) => {
      turn.status = "failed";
      turn.completedAt = Date.now();
      turn.error = bounded(error.message, 2_000);
      state.error = turn.error;
      state.updatedAt = Date.now();
      state.currentTurnId = null;
      updateStatus(state, "error");
      pushTurnPatch(state, turn);
      notify(state, "warning", { message: turn.error });
      setLocalAgyHubTurnActive(state.acpSessionId, false);
      scheduleIdleRelease(state);
    });
  return { ok: true, mode: "start", turnId };
}

export function cancelAcpPrompt(
  userId: string,
  hostId: string,
  canonicalId: string,
): { ok: true } | { ok: false; outcomeUnknown: true } {
  const state = acpSessionFor(userId, hostId, canonicalId);
  if (!state) fail(404, "not_found", "ACP session not found");
  if (!state.adapter.notify("session/cancel", { sessionId: state.acpSessionId })) {
    return { ok: false, outcomeUnknown: true };
  }
  for (const pending of state.pendingPermissions.values()) {
    state.adapter.respond(pending.agentRequestId, {
      outcome: { outcome: "cancelled" },
    });
    notify(state, "request-invalidated", { id: pending.requestId });
  }
  state.pendingPermissions.clear();
  const turn = ensureTurn(state);
  if (turn && turn.completedAt === null) {
    turn.status = "cancelled";
    turn.completedAt = Date.now();
    turn.error = null;
    pushTurnPatch(state, turn);
  }
  state.currentTurnId = null;
  state.updatedAt = Date.now();
  updateStatus(state, "idle");
  scheduleIdleRelease(state);
  return { ok: true };
}

export async function setAcpConfigOption(
  userId: string,
  hostId: string,
  canonicalId: string,
  configId: string,
  value: string | boolean,
): Promise<AcpConfigOption[]> {
  const state = acpSessionFor(userId, hostId, canonicalId);
  if (!state) fail(404, "not_found", "ACP session not found");
  const option = state.configOptions.find((entry) => entry.id === configId);
  if (!option) fail(404, "not_found", "ACP config option not found");
  if (option.type === "select" && typeof value !== "string") {
    fail(400, "validation_failed", "ACP select option requires a string value");
  }
  if (option.type === "boolean" && typeof value !== "boolean") {
    fail(400, "validation_failed", "ACP boolean option requires a boolean value");
  }
  if (option.type === "select" && !option.options?.some((entry) => entry.value === value)) {
    fail(400, "validation_failed", "ACP config value is not available");
  }
  clearIdleReleaseTimer(state);
  touchAcpSession(state);
  try {
    const switchingModel = isAcpModelOption(option) && option.currentValue !== value;
    const result = (await state.adapter.request(
      "session/set_config_option",
      {
        sessionId: state.acpSessionId,
        configId,
        value,
        ...(option.type === "boolean" ? { type: "boolean" } : {}),
      },
      20_000,
    )) as Record<string, unknown>;
    if (Array.isArray(result?.configOptions)) {
      applyConfigOptions(state, result.configOptions, { forceThinkingReset: switchingModel });
    } else if (switchingModel) {
      // Adapter omitted updated configOptions on model switch: update model value
      // and drop stale thinking-level metadata so old options cannot break turns.
      const next = state.configOptions
        .filter((entry) => !isAcpThinkingOption(entry))
        .map((entry) => (entry.id === configId ? { ...entry, currentValue: value } : entry));
      state.configOptions = next;
      notify(state, "config", { configOptions: next, thinkingReset: true });
    }
    return state.configOptions;
  } finally {
    scheduleIdleRelease(state);
  }
}

/** Closes a Hub-owned side-chat session without touching the parent session. */
export function closeAcpSession(
  userId: string,
  hostId: string,
  canonicalId: string,
): boolean {
  const state = acpSessionFor(userId, hostId, canonicalId);
  if (!state) return false;
  clearIdleReleaseTimer(state);
  if (state.status === "running" || state.status === "waiting") {
    try {
      cancelAcpPrompt(userId, hostId, canonicalId);
    } catch {
      /* adapter may already be gone */
    }
  }
  const capabilities = state.sessionCapabilities;
  if (capabilities && Object.hasOwn(capabilities, "close") && capabilities.close) {
    void state.adapter
      .request("session/close", { sessionId: state.acpSessionId }, 10_000)
      .catch(() => undefined);
  }
  sessions.delete(sessionKey(userId, hostId, state.canonicalId));
  state.listeners.clear();
  if (!hasRemainingAdapterRef(state.adapter)) state.adapter.close();
  return true;
}

export function closeAllAcpSessions(): void {
  const adapters = new Set<AcpStdioClient>();
  for (const state of sessions.values()) {
    clearIdleReleaseTimer(state);
    adapters.add(state.adapter);
    state.listeners.clear();
  }
  sessions.clear();
  for (const adapter of adapters) adapter.close();
}
