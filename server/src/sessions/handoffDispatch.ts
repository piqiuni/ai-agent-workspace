import crypto from "node:crypto";
import type { ProviderId } from "../contracts.js";
import { getUserClaudeResumeMode, type HostRow } from "../db.js";
import { agySessionId, hostSupportsAgy, openAgyConversation, sendAgyMessage } from "../agy.js";
import { readClaudeTranscript } from "../claude.js";
import { registerManagedCodexInput, withCodexInput } from "../codexInput.js";
import { connectionFor, newClientMessageId } from "../hub.js";
import {
  acpSessionFor,
  acpSessionSnapshot,
  createAcpSession,
  hostSupportsAcp,
  startAcpPrompt,
} from "../providers/acp.js";
import { isLocalAgyResumeActive, sendLocalAgyResumeMessage } from "../providers/agy/localResume.js";
import {
  activeLocalClaudeTurns,
  createLocalClaudeSession,
  getPendingLocalClaudeSession,
  inspectLocalClaudeSessionOccupancy,
  isWithinLocalClaudeHubGrace,
  mapGenericPermissionToClaudeMode,
  normalizeClaudeSessionId,
  sendLocalClaudeResumeMessage,
} from "../providers/claude/localResume.js";
import {
  isLocalCodexThreadHubOwned,
  sendLocalCodexEphemeralMessage,
  startLocalEphemeralCodexThread,
} from "../providers/codex/ephemeralTurn.js";
import { inspectLocalCodexExternalBusy } from "../providers/codex/writerLock.js";
import { cachedSession, mapThread, readSession } from "../sessions.js";
import { rememberSummary } from "./cache.js";
import { inspectLocalAgyBusyState, readLocalAgySessionTranscript } from "./localAgySessions.js";
import { readRemoteAgySessionTranscript } from "./remoteAgySessions.js";
import type { TranscriptTurn } from "./types.js";

export class HandoffError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = "HandoffError";
  }
}

export interface SourceSessionContext {
  provider: ProviderId;
  title: string | null;
  cwd: string | null;
  turns: TranscriptTurn[];
}

export interface HandoffDispatchResult {
  sessionId: string;
  turnId: string | null;
  title?: string | null;
}

export interface HandoffSendExistingParams {
  userId: string;
  host: HostRow;
  provider: ProviderId;
  sessionId: string;
  text: string;
  cwd: string | null;
  model?: string | null;
  effort?: string | null;
  mode?: string | null;
  permission?: string | null;
}

export interface HandoffCreateAndSendParams {
  userId: string;
  host: HostRow;
  provider: ProviderId;
  text: string;
  cwd: string | null;
  model?: string | null;
  effort?: string | null;
  mode?: string | null;
  permission?: string | null;
}

function codexPermissionPolicies(permission: string | null | undefined) {
  if (permission === "full") {
    return {
      approvalPolicy: "never",
      sandboxPolicy: { type: "dangerFullAccess" },
      sandbox: "danger-full-access",
    };
  }
  if (permission === "workspace") {
    return {
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "workspaceWrite", networkAccess: false },
      sandbox: "workspace-write",
    };
  }
  if (permission === "readonly") {
    return {
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "readOnly" },
      sandbox: "read-only",
    };
  }
  return {};
}

export async function readSourceSessionContext(
  userId: string,
  host: HostRow,
  sessionId: string,
  provider: ProviderId,
  maxTurns = 500,
): Promise<SourceSessionContext> {
  try {
    if (provider === "agy") {
      const cid = sessionId.startsWith("agy:") ? sessionId.slice(4) : sessionId;
      const acp = acpSessionFor(userId, host.id, cid);
      if (acp) {
        const snap = acpSessionSnapshot(acp);
        return { provider, title: snap.session.title, cwd: snap.session.cwd, turns: snap.turns };
      }
      if (host.config.kind === "local") {
        const local = readLocalAgySessionTranscript(sessionId, { turns: maxTurns });
        return { provider, title: local.session.title, cwd: local.session.cwd, turns: local.turns };
      }
      if (host.config.kind === "ssh") {
        const remote = await readRemoteAgySessionTranscript(host.config, cid, { turns: maxTurns });
        if (remote) {
          return { provider, title: remote.session.title, cwd: remote.session.cwd, turns: remote.turns };
        }
      }
      if (hostSupportsAgy(host)) {
        const state = await openAgyConversation(userId, host, cid);
        return { provider, title: state.session.title, cwd: state.session.cwd, turns: state.turns };
      }
      return { provider, title: null, cwd: null, turns: [] };
    }
    if (provider === "claude-code") {
      const nativeId = sessionId.startsWith("claude:") ? sessionId.slice(7) : sessionId;
      const pending = getPendingLocalClaudeSession(sessionId);
      if (pending) {
        const active = activeLocalClaudeTurns.get(pending.nativeId);
        return { provider, title: pending.title, cwd: pending.cwd, turns: active ? [active.turn] : [] };
      }
      const res = await readClaudeTranscript(host.config, nativeId, { turns: maxTurns });
      return { provider, title: res.session.title, cwd: res.session.cwd, turns: res.turns };
    }
    const cached = cachedSession(host.id, sessionId);
    if (cached && cached.turns.length >= maxTurns) {
      return { provider, title: cached.session.title, cwd: cached.session.cwd, turns: cached.turns };
    }
    try {
      const connection = connectionFor(userId, host);
      const res = await readSession(connection, host.id, sessionId, { turns: maxTurns });
      return { provider, title: res.session.title, cwd: res.session.cwd, turns: res.turns };
    } catch {
      if (cached && cached.turns.length > 0) {
        return { provider, title: cached.session.title, cwd: cached.session.cwd, turns: cached.turns };
      }
      return { provider, title: null, cwd: null, turns: [] };
    }
  } catch {
    return { provider, title: null, cwd: null, turns: [] };
  }
}

export function isProviderSessionIdle(
  userId: string,
  host: HostRow,
  provider: ProviderId,
  sessionId: string,
): boolean {
  try {
    if (provider === "codex") {
      if (host.config.kind !== "local") return true;
      if (isLocalCodexThreadHubOwned(host.id, sessionId)) return false;
      const lock = inspectLocalCodexExternalBusy(sessionId, {
        hubOwned: false,
        codexHome: host.config.codexHome,
      });
      return !lock.externalBusy;
    }
    if (provider === "agy") {
      const cid = sessionId.startsWith("agy:") ? sessionId.slice(4) : sessionId;
      const acp = acpSessionFor(userId, host.id, cid);
      if (acp) return acp.status !== "running" && acp.status !== "waiting";
      if (host.config.kind === "local") {
        if (isLocalAgyResumeActive(cid)) return false;
        return !inspectLocalAgyBusyState(cid).busy;
      }
      return true;
    }
    const nativeId = normalizeClaudeSessionId(sessionId);
    if (!nativeId || activeLocalClaudeTurns.has(nativeId)) return false;
    const occ = inspectLocalClaudeSessionOccupancy({
      claudeHome: host.config.claudeHome || "~/.claude",
      rawId: nativeId,
      inHubGrace: isWithinLocalClaudeHubGrace(nativeId),
    });
    return occ.exists && !occ.externalBusy;
  } catch {
    return false;
  }
}

export async function dispatchToExistingSession(
  params: HandoffSendExistingParams,
): Promise<HandoffDispatchResult> {
  const { userId, host, provider, sessionId, text, cwd, model, effort, mode, permission } = params;
  if (provider === "claude-code") {
    if (getUserClaudeResumeMode(userId) === "pty-only") {
      throw new HandoffError(
        "Claude Code is configured in pty-only mode; switch to turn-resume to hand off turns",
        409,
        "conflict",
      );
    }
    const permMode = mode || (permission ? mapGenericPermissionToClaudeMode(permission) : null);
    const result = await sendLocalClaudeResumeMessage({
      userId, host, sessionId, cwd, text,
      model: model ?? null, effort: effort ?? null, permissionMode: permMode,
    });
    return { sessionId, turnId: result.turnId };
  }
  if (provider === "agy") {
    const cid = sessionId.startsWith("agy:") ? sessionId.slice(4) : sessionId;
    if (acpSessionFor(userId, host.id, cid)) {
      const res = await startAcpPrompt(userId, host.id, cid, text);
      return { sessionId: agySessionId(cid), turnId: res.turnId ?? null };
    }
    if (host.config.kind === "local") {
      await sendLocalAgyResumeMessage({
        userId, host, conversationId: cid, text,
        model: model ?? null, effort: effort ?? null, mode: mode ?? null,
      });
      return { sessionId: agySessionId(cid), turnId: null };
    }
    if (hostSupportsAgy(host)) {
      await sendAgyMessage(userId, host, cid, text);
      return { sessionId: agySessionId(cid), turnId: null };
    }
    throw new HandoffError("AGY is not available on this host", 409, "conflict");
  }
  const policies = codexPermissionPolicies(permission);
  const clientId = newClientMessageId();
  const items = [{ type: "text", text }];
  if (host.config.kind === "local") {
    const outcome = await withCodexInput(host, sessionId, "structured", (dispatch) =>
      sendLocalCodexEphemeralMessage({
        userId, host, threadId: sessionId, clientId, items, mode: "auto",
        model: model ?? null, effort: effort ?? null,
        approvalPolicy: policies.approvalPolicy, sandboxPolicy: policies.sandboxPolicy,
        cwd, dispatch,
      }),
    );
    return { sessionId, turnId: outcome.turnId };
  }
  const connection = connectionFor(userId, host);
  await connection.request("thread/resume", { threadId: sessionId }, 30_000);
  const turnParams: Record<string, unknown> = { threadId: sessionId, clientUserMessageId: clientId, input: items };
  if (model) turnParams.model = model;
  if (effort) turnParams.effort = effort;
  if (policies.approvalPolicy) turnParams.approvalPolicy = policies.approvalPolicy;
  if (policies.sandboxPolicy) turnParams.sandboxPolicy = policies.sandboxPolicy;
  const turn = await connection.request<{ turn?: { id?: string } }>("turn/start", turnParams, 180_000);
  return { sessionId, turnId: turn?.turn?.id ?? null };
}

export async function createAndDispatchSession(
  params: HandoffCreateAndSendParams,
): Promise<HandoffDispatchResult> {
  const { userId, host, provider, text, cwd, model, effort, mode, permission } = params;
  if (provider === "claude-code") {
    if (getUserClaudeResumeMode(userId) === "pty-only") {
      throw new HandoffError(
        "Claude Code is configured in pty-only mode; switch to turn-resume to hand off turns",
        409,
        "conflict",
      );
    }
    if (!cwd) throw new HandoffError("Workspace directory is required to hand off to Claude Code", 400, "validation_failed");
    const permMode = mode || (permission ? mapGenericPermissionToClaudeMode(permission) : null);
    const created = await createLocalClaudeSession({
      userId, host, cwd, model: model ?? null, effort: effort ?? null,
      permissionMode: permMode, initialPrompt: text,
    });
    return { sessionId: created.sessionId, turnId: null, title: created.session.title };
  }
  if (provider === "agy") {
    if (hostSupportsAcp(host) && host.config.kind !== "agent") {
      if (!cwd) throw new HandoffError("Workspace directory is required to hand off to AGY", 400, "validation_failed");
      const state = await createAcpSession(userId, host, cwd);
      const res = await startAcpPrompt(userId, host.id, state.acpSessionId, text);
      return { sessionId: state.canonicalId, turnId: res.turnId ?? null, title: state.title };
    }
    if (hostSupportsAgy(host)) {
      const conversationId = crypto.randomUUID();
      await openAgyConversation(userId, host, conversationId, { cwd, create: true });
      await sendAgyMessage(userId, host, conversationId, text);
      return { sessionId: agySessionId(conversationId), turnId: null };
    }
    throw new HandoffError("AGY is not available on this host", 409, "conflict");
  }
  const policies = codexPermissionPolicies(permission);
  const startParams: Record<string, unknown> = {};
  if (cwd) startParams.cwd = cwd;
  if (model) startParams.model = model;
  if (policies.approvalPolicy) startParams.approvalPolicy = policies.approvalPolicy;
  if (policies.sandbox) startParams.sandbox = policies.sandbox;

  let sessionId: string;
  let title: string | null = null;
  if (host.config.kind === "local") {
    const started = await startLocalEphemeralCodexThread({ userId, host, params: startParams });
    sessionId = started.sessionId?.trim() ?? "";
    if (!sessionId) throw new HandoffError("Codex did not return a new thread ID", 502, "upstream_failed");
    const mapped = mapThread(started.thread);
    title = mapped.title;
    rememberSummary(host.id, sessionId, { ...mapped, id: sessionId, cwd: cwd ?? mapped.cwd });
    registerManagedCodexInput(host, sessionId);
  } else {
    const connection = connectionFor(userId, host);
    const created = await connection.request<{ thread?: unknown }>("thread/start", startParams, 90_000);
    const mapped = mapThread(created?.thread);
    sessionId = mapped.id?.trim() ?? "";
    title = mapped.title;
    if (!sessionId) throw new HandoffError("Codex did not return a new thread ID", 502, "upstream_failed");
    rememberSummary(host.id, sessionId, { ...mapped, id: sessionId, cwd: cwd ?? mapped.cwd });
    registerManagedCodexInput(host, sessionId);
  }
  const sent = await dispatchToExistingSession({
    userId, host, provider: "codex", sessionId, text, cwd, model, effort, permission,
  });
  return { sessionId, turnId: sent.turnId, title };
}
