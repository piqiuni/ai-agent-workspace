import crypto from "node:crypto";

import type { TranscriptItem, TranscriptTurn } from "../../sessions/types.js";
import type {
  MobileSessionRichBlock,
  MobileSessionTranscriptItem,
  MobileWorkAttentionItem,
  MobileWorkHostGroup,
  MobileWorkSessionSummary,
  MobileWorkSnapshot,
  MobileWorkWireProvider,
  MobileWorkWorkspaceSummary,
} from "./sessionAdapter.js";

export const MOBILE_WORK_MAX_HOSTS = 100;
export const MOBILE_WORK_MAX_WORKSPACES = 500;
export const MOBILE_WORK_MAX_SESSIONS = 300;
export const MOBILE_WORK_MAX_ATTENTION = 100;
export const MOBILE_WORK_SNAPSHOT_MAX_BYTES = 48 * 1024;
export const MOBILE_TRANSCRIPT_MAX_ITEMS = 800;
export const MOBILE_TRANSCRIPT_INITIAL_ITEMS = 80;
export const MOBILE_TRANSCRIPT_PAGE_ITEMS = 80;
export const MOBILE_TRANSCRIPT_PAGE_MAX_BYTES = 48 * 1024;
export const MOBILE_TRANSCRIPT_MAX_BLOCKS = 32;
export const MOBILE_TRANSCRIPT_MAX_MEDIA = 4;
export const MOBILE_TRANSCRIPT_BLOCK_TEXT_LENGTH = 16 * 1024;
export const MOBILE_TRANSCRIPT_ITEM_TEXT_LENGTH = 32 * 1024;
export const MOBILE_PROJECTION_ID_LENGTH = 256;

const FALLBACK_HOST_NAME = "Host";
const FALLBACK_WORKSPACE_NAME = "Workspace";
const FALLBACK_SESSION_TITLE = "Untitled session";
const FALLBACK_MODEL_LABEL = "Model unavailable";
const MAX_TITLE_LENGTH = 240;
const MAX_LABEL_LENGTH = 120;
const MAX_BRANCH_LENGTH = 80;
const MAX_SHORT_LABEL_LENGTH = 48;
const MAX_TOOL_SUMMARY_LENGTH = 240;
const MAX_TOOL_OUTPUT_LENGTH = 8 * 1024;

const PROVIDER_LABELS: Readonly<Record<MobileWorkWireProvider, string>> = Object.freeze({
  codex: "Codex",
  "claude-code": "Claude Code",
  agy: "AGY",
});

export interface GatewayWorkHostRecord {
  readonly id: string;
  readonly name: string;
  readonly enabled?: boolean;
  readonly status?: "online" | "offline" | "degraded" | "unknown" | string;
}

export interface GatewayWorkWorkspaceRecord {
  readonly id: string;
  readonly hostId: string;
  readonly name: string;
  readonly kind: "checkout" | "worktree" | "workspace";
  readonly branch?: string | null;
}

export interface GatewayWorkSessionRecord {
  readonly hostId: string;
  readonly workspaceId: string | null;
  readonly provider: MobileWorkWireProvider;
  readonly nativeId: string;
  readonly title: string;
  readonly model?: string | null;
  readonly status?: string | null;
  readonly updatedAt?: number | null;
  readonly unread?: boolean;
}

export interface GatewayWorkAttentionRecord {
  readonly id: string;
  readonly hostId: string;
  readonly workspaceId?: string | null;
  readonly sessionId?: string | null;
  readonly kind: "approval" | "user-input" | "failure" | "completion" | "unknown";
  readonly createdAt?: number | null;
}

export interface GatewayWorkSourceData {
  readonly hosts: readonly GatewayWorkHostRecord[];
  readonly workspaces: readonly GatewayWorkWorkspaceRecord[];
  readonly sessions: readonly GatewayWorkSessionRecord[];
  readonly attention?: readonly GatewayWorkAttentionRecord[];
}

export interface ProjectedTranscript {
  readonly items: readonly MobileSessionTranscriptItem[];
  readonly truncated: boolean;
}

export function gatewaySessionId(
  hostId: string,
  provider: MobileWorkWireProvider,
  nativeId: string,
): string {
  return `sess:v1:${digestHex([hostId, provider, nativeId], 32)}`;
}

export function gatewayAttentionId(hostId: string, requestId: string): string {
  return `attn:v1:${digestHex([hostId, requestId], 24)}`;
}

export function mobileSessionStreamId(sessionId: string): string {
  return `session.transcript:${sessionId}`;
}

export function projectGatewayWorkSnapshot(
  data: GatewayWorkSourceData,
  now: number,
): Omit<MobileWorkSnapshot, "streamId" | "epoch" | "seq"> {
  return projectWork(data, now);
}

function projectWork(
  data: GatewayWorkSourceData,
  now: number,
): Omit<MobileWorkSnapshot, "streamId" | "epoch" | "seq"> {
  const hostRecords = dedupe(data.hosts)
    .filter((host) => host.enabled !== false && isSafeId(host.id))
    .slice(0, MOBILE_WORK_MAX_HOSTS);
  const hostsById = new Map(hostRecords.map((host) => [host.id, host]));

  const workspaces = dedupe(data.workspaces)
    .filter(
      (workspace) =>
        isSafeId(workspace.id) &&
        isSafeId(workspace.hostId) &&
        hostsById.has(workspace.hostId),
    )
    .slice(0, MOBILE_WORK_MAX_WORKSPACES);
  const workspacesById = new Map(workspaces.map((workspace) => [workspace.id, workspace]));

  const sessions = dedupeSessions(data.sessions)
    .flatMap((session): Array<MobileWorkSessionSummary & {
      readonly rawSession: GatewayWorkSessionRecord;
      readonly updatedAt: number;
    }> => {
      if (
        !session.workspaceId ||
        !workspacesById.has(session.workspaceId) ||
        !isSupportedProvider(session.provider) ||
        !isSafeId(session.nativeId)
      ) {
        return [];
      }
      const workspace = workspacesById.get(session.workspaceId);
      const host = workspace ? hostsById.get(workspace.hostId) : undefined;
      if (!workspace || !host || workspace.hostId !== session.hostId) return [];
      const id = gatewaySessionId(session.hostId, session.provider, session.nativeId);
      const workspaceName = projectionText(workspace.name, MAX_LABEL_LENGTH, FALLBACK_WORKSPACE_NAME);
      const hostName = projectionText(host.name, MAX_LABEL_LENGTH, FALLBACK_HOST_NAME);
      const updatedAt = normalizeEpochMs(session.updatedAt);
      return [{
        id,
        title: projectionText(session.title, MAX_TITLE_LENGTH, FALLBACK_SESSION_TITLE),
        provider: session.provider,
        providerLabel: PROVIDER_LABELS[session.provider],
        modelLabel: projectionText(session.model, MAX_LABEL_LENGTH, FALLBACK_MODEL_LABEL),
        status: mobileSessionStatus(session.status),
        updatedLabel: relativeLabel(updatedAt, now),
        unread: session.unread === true,
        workspaceId: workspace.id,
        workspaceName,
        hostName,
        rawSession: session,
        updatedAt,
      }];
    })
    .sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id))
    .slice(0, MOBILE_WORK_MAX_SESSIONS);

  const attentionCandidates = projectAttention(data.attention ?? [], hostsById, workspacesById, sessions, now);
  const hostGroups = redactHostGroups(hostRecords, workspaces, sessions);
  const attention = attentionCandidates
    .slice(0, MOBILE_WORK_MAX_ATTENTION)
    .map((item) => Object.freeze({ ...item, allowedActions: Object.freeze([...item.allowedActions]) }));
  return fitWorkSnapshotBudget({
    hosts: Object.freeze(hostGroups),
    attention: Object.freeze(attention),
  });
}

function redactHostGroups(
  hostRecords: readonly GatewayWorkHostRecord[],
  workspaces: readonly GatewayWorkWorkspaceRecord[],
  sessions: readonly (MobileWorkSessionSummary & {
    readonly rawSession: GatewayWorkSessionRecord;
    readonly updatedAt: number;
  })[],
): MobileWorkHostGroup[] {
  return hostRecords.map((host) => {
    const hostName = projectionText(host.name, MAX_LABEL_LENGTH, FALLBACK_HOST_NAME);
    const hostWorkspaces = workspaces
      .filter((workspace) => workspace.hostId === host.id)
      .map((workspace) => projectWorkspace(workspace, sessions));
    return Object.freeze({
      id: host.id,
      name: hostName,
      health: mobileHostHealth(host.status),
      workspaces: Object.freeze(hostWorkspaces),
    });
  });
}

function projectWorkspace(
  workspace: GatewayWorkWorkspaceRecord,
  sessions: readonly (MobileWorkSessionSummary & {
    readonly rawSession: GatewayWorkSessionRecord;
    readonly updatedAt: number;
  })[],
): MobileWorkWorkspaceSummary {
  const workspaceSessions = sessions
    .filter((session) => session.workspaceId === workspace.id)
    .map(({ rawSession: _rawSession, updatedAt: _updatedAt, ...session }) =>
      Object.freeze({ ...session }),
    );
  const branchLabel = projectionText(workspace.branch, MAX_BRANCH_LENGTH, "");
  return Object.freeze({
    id: workspace.id,
    name: projectionText(workspace.name, MAX_LABEL_LENGTH, FALLBACK_WORKSPACE_NAME),
    kind: workspace.kind === "worktree" ? "worktree" : "workspace",
    ...(branchLabel ? { branchLabel } : {}),
    runningCount: workspaceSessions.filter((session) => session.status === "running").length,
    pendingCount: workspaceSessions.filter((session) => session.status === "waiting").length,
    sessions: Object.freeze(workspaceSessions),
  });
}

function projectAttention(
  attention: readonly GatewayWorkAttentionRecord[],
  hosts: ReadonlyMap<string, GatewayWorkHostRecord>,
  workspaces: ReadonlyMap<string, GatewayWorkWorkspaceRecord>,
  sessions: readonly (MobileWorkSessionSummary & { readonly rawSession: GatewayWorkSessionRecord })[],
  now: number,
): MobileWorkAttentionItem[] {
  const seenIds = new Set<string>();
  const sessionById = new Map(sessions.map((session) => [session.id, session]));
  const items: MobileWorkAttentionItem[] = [];
  for (const item of attention) {
    const host = hosts.get(item.hostId);
    if (!host) continue;
    const id = isSafeId(item.id) ? item.id : gatewayAttentionId(item.hostId, item.id);
    if (seenIds.has(id) || items.length >= MOBILE_WORK_MAX_ATTENTION) continue;
    seenIds.add(id);
    const session = item.sessionId ? sessionById.get(item.sessionId) : undefined;
    if (!session) continue;
    const workspace = workspaces.get(session.workspaceId);
    const hostLabel = projectionText(host.name, MAX_LABEL_LENGTH, FALLBACK_HOST_NAME);
    const workspaceLabel = projectionText(
      workspace?.name,
      MAX_LABEL_LENGTH,
      FALLBACK_WORKSPACE_NAME,
    );
    const kind = attentionKind(item.kind);
    const copy = attentionCopy(kind);
    items.push(Object.freeze({
      id,
      kind,
      sessionId: session.id,
      title: copy.title,
      summary: copy.summary,
      workspaceLabel: `${hostLabel} · ${workspaceLabel}`,
      hostLabel,
      createdLabel: relativeLabel(normalizeEpochMs(item.createdAt), now),
      severity: kind === "failure" ? "danger" : "warning",
      allowedActions: Object.freeze([]),
    }));
  }
  return items;
}

function fitWorkSnapshotBudget(
  body: Omit<MobileWorkSnapshot, "streamId" | "epoch" | "seq">,
): Omit<MobileWorkSnapshot, "streamId" | "epoch" | "seq"> {
  let candidate = body;
  while (jsonBytes(candidate) > MOBILE_WORK_SNAPSHOT_MAX_BYTES) {
    const nextHosts = removeOneSession(candidate.hosts) ??
      removeLastEmptyWorkspace(candidate.hosts);
    if (!nextHosts) {
      if (candidate.attention.length > 0) {
        candidate = {
          hosts: candidate.hosts,
          attention: Object.freeze(candidate.attention.slice(0, -1)),
        };
        continue;
      }
      if (candidate.hosts.length <= 1) break;
      candidate = {
        hosts: Object.freeze(candidate.hosts.slice(0, -1)),
        attention: candidate.attention,
      };
      continue;
    }
    candidate = {
      hosts: nextHosts,
      attention: Object.freeze(
        candidate.attention.filter((item) =>
          nextHosts.some((host) =>
            host.workspaces.some((workspace) =>
              workspace.sessions.some((session) => session.id === item.sessionId),
            ),
          ),
        ),
      ),
    };
  }
  return candidate;
}

function removeOneSession(
  hosts: readonly MobileWorkHostGroup[],
): readonly MobileWorkHostGroup[] | null {
  let targetHost = -1;
  let targetWorkspace = -1;
  for (let hostIndex = hosts.length - 1; hostIndex >= 0; hostIndex -= 1) {
    const host = hosts[hostIndex]!;
    for (let workspaceIndex = host.workspaces.length - 1; workspaceIndex >= 0; workspaceIndex -= 1) {
      const workspace = host.workspaces[workspaceIndex]!;
      if (workspace.sessions.length > 0) {
        targetHost = hostIndex;
        targetWorkspace = workspaceIndex;
        break;
      }
    }
    if (targetHost >= 0) break;
  }
  if (targetHost < 0) return null;
  return hosts.map((host, hostIndex) => {
    if (hostIndex !== targetHost) return host;
    return Object.freeze({
      ...host,
      workspaces: Object.freeze(host.workspaces.map((workspace, workspaceIndex) => {
        if (workspaceIndex !== targetWorkspace) return workspace;
        const sessions = workspace.sessions.slice(0, -1);
        return Object.freeze({
          ...workspace,
          runningCount: sessions.filter((session) => session.status === "running").length,
          pendingCount: sessions.filter((session) => session.status === "waiting").length,
          sessions: Object.freeze(sessions),
        });
      })),
    });
  });
}

function removeLastEmptyWorkspace(
  hosts: readonly MobileWorkHostGroup[],
): readonly MobileWorkHostGroup[] | null {
  for (let hostIndex = hosts.length - 1; hostIndex >= 0; hostIndex -= 1) {
    const host = hosts[hostIndex]!;
    for (let workspaceIndex = host.workspaces.length - 1; workspaceIndex >= 0; workspaceIndex -= 1) {
      const workspace = host.workspaces[workspaceIndex]!;
      if (workspace.sessions.length > 0) continue;
      return hosts.map((candidateHost, candidateHostIndex) => {
        if (candidateHostIndex !== hostIndex) return candidateHost;
        return Object.freeze({
          ...candidateHost,
          workspaces: Object.freeze(
            candidateHost.workspaces.filter((_workspace, index) => index !== workspaceIndex),
          ),
        });
      });
    }
  }
  return null;
}

export function projectTranscriptItems(
  turns: readonly TranscriptTurn[],
  now: number,
): ProjectedTranscript {
  const projected: MobileSessionTranscriptItem[] = [];
  const seenIds = new Set<string>();
  let ordinal = 0;
  for (const turn of turns) {
    for (let itemIndex = 0; itemIndex < turn.items.length; itemIndex += 1) {
      const sourceItem = turn.items[itemIndex]!;
      const item = projectTranscriptItem(turn, sourceItem, itemIndex, ordinal, now);
      ordinal += 1;
      if (!item || seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      projected.push(item);
    }
    if (turn.error && turn.items.length === 0) {
      const id = transcriptItemId(turn.id, "turn-error", 0);
      if (!seenIds.has(id)) {
        seenIds.add(id);
        projected.push(Object.freeze({
          id,
          kind: "notice",
          text: projectionText(turn.error, MAX_LABEL_LENGTH, "The turn failed."),
          tone: "danger",
        }));
      }
    }
  }
  const truncated = projected.length > MOBILE_TRANSCRIPT_MAX_ITEMS;
  return {
    items: Object.freeze(projected.slice(-MOBILE_TRANSCRIPT_MAX_ITEMS)),
    truncated,
  };
}

function projectTranscriptItem(
  turn: TranscriptTurn,
  item: TranscriptItem,
  itemIndex: number,
  ordinal: number,
  now: number,
): MobileSessionTranscriptItem | null {
  const id = transcriptItemId(turn.id, item.id, ordinal);
  const timeLabel = relativeLabel(
    normalizeEpochMs(turn.startedAt ?? turn.completedAt),
    now,
  );
  if (item.tool) {
    const summary = projectionText(
      item.tool.command ?? item.tool.name ?? item.text,
      MAX_TOOL_SUMMARY_LENGTH,
      "Tool call",
    );
    const outputText = projectionText(
      item.tool.output ?? item.tool.stdout ?? item.tool.stderr ?? item.tool.error,
      MAX_TOOL_OUTPUT_LENGTH,
      "",
    );
    const output: readonly MobileSessionRichBlock[] = outputText
      ? Object.freeze([{ kind: "text" as const, text: outputText }])
      : Object.freeze([]);
    return Object.freeze({
      id,
      kind: "tool",
      authorLabel: "Assistant",
      timeLabel,
      toolName: projectionText(item.tool.name ?? item.type, MAX_LABEL_LENGTH, "tool"),
      summary,
      status: toolStatus(item.tool.status),
      output,
    });
  }
  const type = item.type.toLowerCase();
  if (type === "reasoning" || type.includes("reasoning")) {
    const text = projectionText(item.text, MOBILE_TRANSCRIPT_BLOCK_TEXT_LENGTH, "");
    if (!text) return null;
    return Object.freeze({
      id,
      kind: "reasoning",
      authorLabel: "Assistant",
      timeLabel,
      title: "Reasoning",
      blocks: Object.freeze([{ kind: "text" as const, text }]),
    });
  }
  const isUser = type === "usermessage" || type === "user";
  const isAssistant =
    type === "agentmessage" ||
    type === "assistant" ||
    type === "assistantmessage" ||
    type === "message";
  if (isUser || isAssistant) {
    const blocks = projectMessageBlocks(item);
    if (blocks.length === 0) return null;
    return Object.freeze({
      id,
      kind: "message",
      role: isUser ? "user" : "assistant",
      authorLabel: isUser ? "You" : "Assistant",
      timeLabel,
      blocks: Object.freeze(blocks),
    });
  }
  const text = projectionText(item.text, MAX_TOOL_SUMMARY_LENGTH, "");
  if (!text) return null;
  return Object.freeze({
    id,
    kind: "notice",
    text: `${projectionText(item.type, MAX_SHORT_LABEL_LENGTH, "Activity")}: ${text}`,
    tone: "info",
  });
}

function projectMessageBlocks(item: TranscriptItem): MobileSessionRichBlock[] {
  const blocks: MobileSessionRichBlock[] = [];
  let totalText = 0;
  const text = projectionText(item.text, MOBILE_TRANSCRIPT_BLOCK_TEXT_LENGTH, "");
  if (text) {
    blocks.push(Object.freeze({ kind: "text", text }));
    totalText += text.length;
  }
  for (let index = 0; index < item.media.length && blocks.length < MOBILE_TRANSCRIPT_MAX_BLOCKS; index += 1) {
    const media = item.media[index]!;
    const detailParts: string[] = [];
    if (media.mime) detailParts.push(projectionText(media.mime, MAX_SHORT_LABEL_LENGTH, ""));
    if (typeof media.bytes === "number" && Number.isSafeInteger(media.bytes) && media.bytes >= 0) {
      detailParts.push(`${media.bytes} bytes`);
    }
    const detail = detailParts.filter(Boolean).join(" · ").slice(0, MAX_LABEL_LENGTH);
    if (totalText + detail.length > MOBILE_TRANSCRIPT_ITEM_TEXT_LENGTH - 2_048) break;
    const label = projectionText(media.name, MAX_LABEL_LENGTH, "Attachment");
    const mediaId =
      typeof media.media === "string" && isSafeId(media.media)
        ? media.media
        : `media:v1:${digestHex([item.id, String(index)], 24)}`;
    blocks.push(Object.freeze({
      kind: "media",
      mediaId,
      mediaKind: media.kind,
      label,
      detail,
    }));
    totalText += label.length + detail.length;
  }
  return blocks.slice(0, MOBILE_TRANSCRIPT_MAX_BLOCKS);
}

function transcriptItemId(turnId: string, itemId: string, ordinal: number): string {
  return `item:v1:${digestHex([turnId, itemId, String(ordinal)], 32)}`;
}

export function projectionText(
  value: unknown,
  maxLength: number,
  fallback: string,
): string {
  if (typeof value !== "string") return fallback;
  let text = toWellFormed(value)
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gi, "[redacted-key]")
    .replace(/\b(?:Bearer\s+)[^\s,;]+/gi, "Bearer [redacted]")
    .replace(
      /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|secret|cookie|set-cookie)\s*[:=]\s*[^\s,;]+/gi,
      "[redacted-secret]",
    )
    .replace(/\b(?:sk-[A-Za-z0-9._-]{6,}|gh[pousr]_[A-Za-z0-9_]{8,})\b/g, "[redacted-key]")
    .replace(/\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'`<>]+/g, "[redacted-url]")
    .replace(/(?:[A-Za-z]:\\|\\\\)[^\s"'`<>]+/g, "[redacted-path]")
    .replace(/(^|[\s("'`])\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]*/g, "$1[redacted-path]")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return fallback;
  if (text.length > maxLength) {
    text = truncateWellFormed(text, maxLength);
    text = text.trimEnd() || fallback;
  }
  return text;
}

function truncateWellFormed(value: string, maxLength: number): string {
  let output = "";
  for (const char of value) {
    if (output.length + char.length > maxLength) break;
    output += char;
  }
  return output;
}

function toWellFormed(value: string): string {
  let output = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        output += value[index]! + value[index + 1]!;
        index += 1;
        continue;
      }
      output += "\ufffd";
      continue;
    }
    output += code >= 0xdc00 && code <= 0xdfff ? "\ufffd" : value[index]!;
  }
  return output;
}

function relativeLabel(timestamp: number, now: number): string {
  if (timestamp <= 0) return "recent";
  const delta = Math.max(0, now - timestamp);
  if (delta < 60_000) return "now";
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)}m`;
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)}h`;
  return `${Math.floor(delta / 86_400_000)}d`;
}

function normalizeEpochMs(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return parsed < 1e11 ? Math.round(parsed * 1000) : Math.round(parsed);
}

function mobileHostHealth(value: GatewayWorkHostRecord["status"]): "online" | "offline" | "degraded" {
  if (value === "online") return "online";
  if (value === "degraded" || value === "auth-required") return "degraded";
  return "offline";
}

export function mobileSessionStatus(
  value: string | null | undefined,
): "running" | "waiting" | "completed" | "failed" | "idle" | "outcome-unknown" {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (/inprogress|in_progress|running|active/.test(normalized)) return "running";
  if (/wait|approval|pending/.test(normalized)) return "waiting";
  if (/error|fail/.test(normalized)) return "failed";
  if (/complete|done|success/.test(normalized)) return "completed";
  if (/idle|stopped|notloaded|cancel/.test(normalized)) return "idle";
  return "outcome-unknown";
}

function toolStatus(value: string | null): "running" | "completed" | "failed" {
  const normalized = String(value ?? "").toLowerCase();
  if (/run|progress|active/.test(normalized)) return "running";
  if (/fail|error/.test(normalized)) return "failed";
  return "completed";
}

function attentionKind(value: unknown): MobileWorkAttentionItem["kind"] {
  return value === "approval" ||
    value === "user-input" ||
    value === "failure" ||
    value === "completion"
    ? value
    : "unknown";
}

function attentionCopy(kind: MobileWorkAttentionItem["kind"]): { title: string; summary: string } {
  switch (kind) {
    case "approval":
      return {
        title: "Approval needed",
        summary: "This session is waiting for a decision on Windows.",
      };
    case "user-input":
      return {
        title: "Input requested",
        summary: "This session is waiting for input on Windows.",
      };
    case "failure":
      return {
        title: "Session failed",
        summary: "Open the original session on Windows to inspect the failure.",
      };
    case "completion":
      return {
        title: "Session completed",
        summary: "The session reported a completed turn.",
      };
    default:
      return {
        title: "Needs attention",
        summary: "Open the original session on Windows to inspect its state.",
      };
  }
}

function isSupportedProvider(value: string): value is MobileWorkWireProvider {
  return value === "codex" || value === "claude-code" || value === "agy";
}

function isSafeId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= MOBILE_PROJECTION_ID_LENGTH &&
    !hasLoneSurrogate(value) &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

function dedupe<T extends { readonly id: string }>(values: readonly T[]): T[] {
  const seen = new Set<string>();
  const output: T[] = [];
  for (const value of values) {
    if (!isSafeId(value.id) || seen.has(value.id)) continue;
    seen.add(value.id);
    output.push(value);
  }
  return output;
}

function dedupeSessions(values: readonly GatewayWorkSessionRecord[]): GatewayWorkSessionRecord[] {
  const seen = new Set<string>();
  const output: GatewayWorkSessionRecord[] = [];
  for (const value of values) {
    if (!isSafeId(value.hostId) || !isSafeId(value.nativeId) || !isSupportedProvider(value.provider)) {
      continue;
    }
    const id = gatewaySessionId(value.hostId, value.provider, value.nativeId);
    if (seen.has(id)) continue;
    seen.add(id);
    output.push(value);
  }
  return output;
}

function digestHex(parts: readonly string[], length: number): string {
  return crypto
    .createHash("sha256")
    .update(parts.join("\u0000"), "utf8")
    .digest("hex")
    .slice(0, length);
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}
