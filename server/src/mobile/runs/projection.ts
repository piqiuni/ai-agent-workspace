import { createHash } from "node:crypto";
import {
  parseConversationIdentityKey,
  PROVIDER_IDS,
} from "../../contracts.js";
import type { TaskItem } from "../../taskProjection.js";
import { sanitizeProjectionText } from "../protocol/projectionSanitizer.js";
import { gatewaySessionId } from "../protocol/sessionProjection.js";
import type {
  MobileRunsCapabilities,
  MobileRunsDelegation,
  MobileRunsOmittedCounts,
  MobileRunsSourceData,
  MobileRunsSourceDelegation,
  MobileRunsSourceSwarm,
  MobileRunsSwarm,
  MobileRunsTask,
} from "./types.js";

export interface MobileRunsSnapshotBody {
  readonly capturedAt: number;
  readonly capabilities: MobileRunsCapabilities;
  readonly tasks: readonly MobileRunsTask[];
  readonly delegations: readonly MobileRunsDelegation[];
  readonly swarms: readonly MobileRunsSwarm[];
  readonly truncated: boolean;
  readonly omitted: MobileRunsOmittedCounts;
}

const MAX_TASKS = 500;
const MAX_DELEGATIONS = 200;
const MAX_SWARMS = 64;
const MAX_SWARM_MEMBERS = 64;
export const MAX_CHANGES = 400;
export const MAX_ARTIFACTS = 200;
export const MAX_SERVICES = 100;
export const MAX_PAGE_BYTES = 48 * 1024;
export const MAX_PATCH_PER_FILE_BYTES = 12 * 1024;
export const MAX_PATCH_TOTAL_BYTES = 48 * 1024;
export const MAX_INLINE_TEXT_BYTES = 12 * 1024;
const MAX_TIMESTAMP = 8_640_000_000_000_000;
export const SAFE_TOKEN = /^[A-Za-z0-9_-]{12,128}$/;
const SAFE_ERROR_CODE = /^[A-Za-z0-9._-]{1,128}$/;
export const SAFE_FAILURE_CODE = /^[a-z0-9][a-z0-9._-]{0,79}$/;
export const ANSI_PATTERN = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\))/g;
const FORMAT_CONTROL_PATTERN = /[\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g;
const PATCH_CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const SENSITIVE_SEGMENTS = new Set([
  ".env",
  ".git",
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  "credentials",
  "credential",
  "secrets",
  "secret",
  "private-key",
  "private_key",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "token",
  "tokens",
  "password",
  "passwd",
]);
const SENSITIVE_FILE_REFERENCE =
  /[A-Za-z0-9_.~@-]+(?:[\\/][A-Za-z0-9_.~@+-]+)*/g;
const TASK_KINDS = new Set([
  "turn",
  "queued_message",
  "delegation_run",
  "host_operation",
  "unknown",
]);
const TASK_STATES = new Set([
  "queued",
  "running",
  "waiting_approval",
  "cancel_requested",
  "succeeded",
  "failed",
  "stopped",
  "outcome_unknown",
]);
const AVAILABILITIES = new Set(["reachable", "offline", "unknown"]);
const PROVIDERS = new Set(["codex", "claude-code", "agy", "direct"]);
const TASK_SOURCES = new Set([
  "turn_activity",
  "turn_failure",
  "approval_request",
  "queue_intent",
  "delegation_runtime",
  "host_event",
  "unknown",
]);
const FRESHNESS = new Set(["live", "recent", "stale", "unknown"]);
const PLAN_STATES = new Set(["planned", "canceled", "expired", "unknown"]);
const QUEUE_STATES = new Set([
  "blocked_by_dependencies",
  "ready",
  "active",
  "unknown",
  "terminal",
]);
const EXECUTION_STATES = new Set([
  "queued",
  "dispatching",
  "running",
  "cancel_requested",
  "succeeded",
  "failed",
  "canceled",
  "outcome_unknown",
  "completed_with_diff",
  "unknown",
]);
const SUMMARY_STATES = new Set([
  "available",
  "unavailable",
  "blocked",
  "not_generated",
  "unknown",
]);
const PERMISSIONS = new Set(["readonly", "workspace", "full"]);
const ROUND_STATES = new Set([
  "pending_confirmation",
  "confirmed",
  "round_ready",
  "blocked",
  "unknown",
]);
const SWARM_STATUSES = new Set(["running", "waiting", "idle", "error", "unknown"]);
const SWARM_ROLES = new Set(["coordinator", "worker", "unknown"]);
const SWARM_MEMBER_STATES = new Set(["working", "waiting", "stopped", "killed", "unknown"]);
const SWARM_WORKSPACE_MODES = new Set(["inherit", "share", "branch", "unknown"]);

export function hash(value: string, length = 24): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, length);
}

export function replaceLoneSurrogates(value: string): string {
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

export function truncateCharacters(value: string, max: number): string {
  if (value.length <= max) return value;
  let count = 0;
  let end = 0;
  for (const character of value) {
    if (count >= max) break;
    count += 1;
    end += character.length;
  }
  return value.slice(0, end);
}

export function truncateBytes(
  value: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const buffer = Buffer.from(value, "utf8");
  if (buffer.byteLength <= maxBytes) return { text: value, truncated: false };
  let end = Math.max(0, maxBytes);
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end -= 1;
  const text = buffer.subarray(0, end).toString("utf8");
  return { text, truncated: true };
}

function isSensitiveFileName(segment: string): boolean {
  const normalized = segment.toLowerCase();
  return (
    normalized === ".env" ||
    normalized.startsWith(".env.") ||
    /^\.(?:bash|zsh|python|node_repl)_history$/.test(normalized) ||
    /^secrets?\.(?:json|ya?ml|toml|ini|conf|env|txt|properties)$/.test(normalized) ||
    /\.(?:pem|key|p12|pfx)$/.test(normalized) ||
    /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.[^.]+)?$/.test(normalized) ||
    normalized === ".netrc" ||
    normalized === ".npmrc" ||
    normalized === ".pypirc" ||
    normalized === ".git-credentials" ||
    normalized === "private-key" ||
    normalized === "private_key"
  );
}

function isSensitiveSegment(segment: string): boolean {
  return SENSITIVE_SEGMENTS.has(segment.toLowerCase()) || isSensitiveFileName(segment);
}

function isSensitivePathToken(token: string): boolean {
  const segments = token.split(/[\\/]+/).filter(Boolean).map((segment) =>
    segment.toLowerCase()
  );
  if (segments.length === 0) return false;
  if (segments.length === 1) return isSensitiveFileName(segments[0]!);
  return segments.some(isSensitiveSegment);
}

function redactSensitiveFileReferences(value: string): string {
  return value.replace(SENSITIVE_FILE_REFERENCE, (token) =>
    isSensitivePathToken(token) ? "[redacted path]" : token,
  );
}

function canonicalTextForRedaction(value: string): string {
  return replaceLoneSurrogates(value)
    .replace(ANSI_PATTERN, "")
    .replace(FORMAT_CONTROL_PATTERN, "")
    .replace(/[\t\n\r\f\u000b]/g, " ")
    .replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u009f]/g, "");
}

function sanitizeRunsTextSegment(
  value: string,
  patch: boolean,
): string {
  const canonical = patch
    ? replaceLoneSurrogates(value)
        .replace(ANSI_PATTERN, "")
        .replace(FORMAT_CONTROL_PATTERN, "")
        .replace(PATCH_CONTROL_PATTERN, "")
    : canonicalTextForRedaction(value);
  const redacted = redactSensitiveFileReferences(canonical);
  return redactSensitiveFileReferences(sanitizeProjectionText(redacted));
}

export function cleanRunsText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const sanitized = sanitizeRunsTextSegment(value, false)
    .replace(/\s+/g, " ")
    .trim();
  if (!sanitized) return null;
  return truncateCharacters(sanitized, max).trim() || null;
}

export function cleanPatch(value: unknown, maxBytes: number): { patch: string | null; truncated: boolean } {
  if (typeof value !== "string") return { patch: null, truncated: false };
  const sanitized = replaceLoneSurrogates(value)
    .split(/(\r\n|\r|\n)/)
    .map((part) =>
      /^(?:\r\n|\r|\n)$/.test(part)
        ? part
        : sanitizeRunsTextSegment(part, true)
    )
    .join("");
  const bounded = truncateBytes(sanitized, maxBytes);
  return { patch: bounded.text, truncated: bounded.truncated };
}

export function safeId(value: unknown, max = 512): string | null {
  if (typeof value !== "string" || value.length < 1 || value.length > max) return null;
  return /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value) ? value : null;
}

function safeTimestamp(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_TIMESTAMP
    ? value
    : null;
}

export function safeCount(value: unknown, max = 1_000_000): number | null {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= max
    ? value
    : null;
}

export function safeRelativePath(value: string): string | null {
  const trimmed = value.trim().replaceAll("\\", "/");
  if (
    !trimmed ||
    trimmed.length > 4_096 ||
    trimmed.includes("\u0000") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("~") ||
    /^[A-Za-z]:\//.test(trimmed) ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed) ||
    /%2f|%5c|%2e%2e/i.test(trimmed)
  ) {
    return null;
  }
  const segments = trimmed.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    return null;
  }
  for (const segment of segments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment).toLowerCase();
    } catch {
      return null;
    }
    if (
      !decoded ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("..") ||
      /[\u0000-\u001f\u007f-\u009f]/.test(decoded) ||
      isSensitiveSegment(decoded)
    ) {
      return null;
    }
  }
  return segments.join("/");
}

function mobileConversationId(task: TaskItem): string | null {
  const candidate = task.conversationId ?? task.sourceConversationId;
  if (!candidate) return null;
  const identity = parseConversationIdentityKey(candidate);
  if (!identity || !PROVIDER_IDS.includes(identity.providerId)) return null;
  return gatewaySessionId(identity.hostId, identity.providerId, identity.nativeId);
}

export function projectRunsTask(task: TaskItem): MobileRunsTask | null {
  const id = safeId(task.id);
  const hostId = safeId(task.hostId, 256);
  const updatedAt = safeTimestamp(task.updatedAt);
  const hostName = cleanRunsText(task.hostName, 160);
  if (!id || !hostId || updatedAt === null || !hostName) return null;
  const provider =
    task.provider !== null && PROVIDERS.has(task.provider)
      ? (task.provider as MobileRunsTask["provider"])
      : null;
  const kind = TASK_KINDS.has(task.kind) ? task.kind : "unknown";
  const state = TASK_STATES.has(task.state) ? task.state : "outcome_unknown";
  const availability = AVAILABILITIES.has(task.availability) ? task.availability : "unknown";
  const source = TASK_SOURCES.has(task.source) ? task.source : "unknown";
  const sourceFreshness = FRESHNESS.has(task.sourceFreshness) ? task.sourceFreshness : "unknown";
  const conversationId = mobileConversationId(task);
  const nativeId = safeId(task.nativeId);
  const startedAt = safeTimestamp(task.startedAt);
  const endedAt = safeTimestamp(task.endedAt);
  const errorCode =
    typeof task.errorCode === "string" && SAFE_ERROR_CODE.test(task.errorCode)
      ? task.errorCode
      : null;
  const title = cleanRunsText(task.title, 200);
  return Object.freeze({
    id,
    kind,
    state,
    availability,
    provider,
    hostId,
    hostName,
    updatedAt,
    source,
    sourceFreshness,
    allowedActions: Object.freeze([]),
    ...(conversationId ? { conversationId } : {}),
    ...(nativeId ? { nativeId } : {}),
    ...(startedAt !== null ? { startedAt } : {}),
    ...(endedAt !== null ? { endedAt } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(title ? { title } : {}),
  });
}

function normalizeProvider(value: unknown): MobileRunsDelegation["targetProvider"] {
  if (value === null || value === undefined || value === "") return null;
  if (value === "claude") return "claude-code";
  return typeof value === "string" && PROVIDERS.has(value)
    ? (value as MobileRunsDelegation["targetProvider"])
    : null;
}

function normalizeExecutionState(value: unknown): MobileRunsDelegation["executionState"] {
  if (value === null || value === undefined || value === "") return null;
  if (value === "completed") return "completed_with_diff";
  if (value === "cancelled") return "canceled";
  return typeof value === "string" && EXECUTION_STATES.has(value)
    ? (value as Exclude<MobileRunsDelegation["executionState"], null>)
    : "unknown";
}

function projectDelegation(value: MobileRunsSourceDelegation): MobileRunsDelegation | null {
  const id = safeId(value.id);
  const targetHostId = safeId(value.targetHostId, 256);
  const updatedAt = safeTimestamp(value.updatedAt);
  if (!id || !targetHostId || updatedAt === null) return null;
  const targetHostName = cleanRunsText(value.targetHostName, 160) ?? "Host";
  const targetWorkspaceLabel = cleanRunsText(value.targetWorkspaceLabel, 160) ?? "Workspace";
  const title = cleanRunsText(value.title, 200);
  const sourceAgentName = cleanRunsText(value.sourceAgentName, 160);
  const executionId = safeId(value.executionId);
  const planState = PLAN_STATES.has(value.planState) ? value.planState : "unknown";
  const queueState = QUEUE_STATES.has(value.queueState) ? value.queueState : "unknown";
  const executionState = normalizeExecutionState(value.executionState);
  const summaryStatus = SUMMARY_STATES.has(value.summaryStatus) ? value.summaryStatus : "unknown";
  const summaryText = summaryStatus === "available"
    ? cleanRunsText(value.summaryText, 1_200)
    : null;
  let round: MobileRunsDelegation["round"] = null;
  if (value.round) {
    const limit = safeCount(value.round.limit, 100);
    const current = value.round.current === null ? null : safeCount(value.round.current, 100);
    if (
      limit !== null &&
      limit >= 1 &&
      (current === null || (current !== null && current <= limit)) &&
      ROUND_STATES.has(value.round.state)
    ) {
      round = Object.freeze({
        current,
        limit,
        state: value.round.state as NonNullable<MobileRunsDelegation["round"]>["state"],
      });
    }
  }
  return Object.freeze({
    id,
    targetProvider: normalizeProvider(value.targetProvider),
    targetHostId,
    targetHostName,
    targetWorkspaceLabel,
    permission:
      typeof value.permission === "string" && PERMISSIONS.has(value.permission)
        ? (value.permission as MobileRunsDelegation["permission"])
        : null,
    planState: planState as MobileRunsDelegation["planState"],
    queueState: queueState as MobileRunsDelegation["queueState"],
    executionState,
    round,
    summaryStatus: summaryStatus as MobileRunsDelegation["summaryStatus"],
    summaryText,
    changedFileCount: safeCount(value.changedFileCount, 100_000) ?? 0,
    testCount: safeCount(value.testCount, 10_000) ?? 0,
    blockedByDependencies: safeCount(value.blockedByDependencies, 10_000) ?? 0,
    updatedAt,
    allowedActions: Object.freeze([]),
    ...(title ? { title } : {}),
    ...(sourceAgentName ? { sourceAgentName } : {}),
    ...(executionId ? { executionId } : {}),
  });
}

interface ProjectedSwarmEntry {
  readonly swarm: MobileRunsSwarm;
  readonly omittedMembers: number;
}

function projectSwarm(value: MobileRunsSourceSwarm): ProjectedSwarmEntry | null {
  const conversationId = safeId(value.conversationId);
  if (!conversationId) return null;
  const allMemberRows = Array.isArray(value.members) ? value.members : [];
  const memberRows = allMemberRows.slice(0, MAX_SWARM_MEMBERS);
  const members = memberRows.map((member, index) =>
    Object.freeze({
      name: cleanRunsText(member.name, 80) ?? `member-${index + 1}`,
      role: SWARM_ROLES.has(member.role) ? member.role : "unknown",
      model: cleanRunsText(member.model, 160),
      state: SWARM_MEMBER_STATES.has(member.state) ? member.state : "unknown",
      workspaceMode: SWARM_WORKSPACE_MODES.has(member.workspaceMode)
        ? member.workspaceMode
        : "unknown",
    }),
  );
  const planTotal = safeCount(value.planTotal, 100) ?? 0;
  const planDone = Math.min(safeCount(value.planDone, 100) ?? 0, planTotal);
  const updatedAt = value.updatedAt === null ? null : safeTimestamp(value.updatedAt);
  return Object.freeze({
    swarm: Object.freeze({
      conversationId,
      sessionStatus: normalizeSwarmStatus(value.sessionStatus),
      title: cleanRunsText(value.title, 160),
      hostName: cleanRunsText(value.hostName, 160) ?? "Host",
      workspaceLabel: cleanRunsText(value.workspaceLabel, 160) ?? "Workspace",
      activeCount: safeCount(value.activeCount, MAX_SWARM_MEMBERS) ?? 0,
      waitingCount: safeCount(value.waitingCount, MAX_SWARM_MEMBERS) ?? 0,
      stoppedCount: safeCount(value.stoppedCount, MAX_SWARM_MEMBERS) ?? 0,
      killedCount: safeCount(value.killedCount, MAX_SWARM_MEMBERS) ?? 0,
      totalMembers: safeCount(value.totalMembers, MAX_SWARM_MEMBERS) ?? members.length,
      boardHeadSeq: safeCount(value.boardHeadSeq, 1_000_000_000) ?? 0,
      planDone,
      planTotal,
      updatedAt,
      members: Object.freeze(members),
    }),
    omittedMembers: Math.max(0, allMemberRows.length - members.length),
  });
}

function normalizeSwarmStatus(value: string): MobileRunsSwarm["sessionStatus"] {
  if (value === "completed") return "idle";
  if (value === "failed") return "error";
  if (value === "outcome-unknown" || value === "outcome_unknown") return "unknown";
  return SWARM_STATUSES.has(value)
    ? (value as MobileRunsSwarm["sessionStatus"])
    : "unknown";
}

function uniqueById<T extends { readonly id: string }>(
  values: readonly T[],
  max: number,
): readonly T[] {
  const seen = new Set<string>();
  const output: T[] = [];
  for (const value of values) {
    if (seen.has(value.id)) continue;
    seen.add(value.id);
    output.push(value);
    if (output.length >= max) break;
  }
  return Object.freeze(output);
}

function uniqueSwarms(
  values: readonly ProjectedSwarmEntry[],
  max: number,
): readonly ProjectedSwarmEntry[] {
  const seen = new Set<string>();
  const output: ProjectedSwarmEntry[] = [];
  for (const value of values) {
    if (seen.has(value.swarm.conversationId)) continue;
    seen.add(value.swarm.conversationId);
    output.push(value);
    if (output.length >= max) break;
  }
  return Object.freeze(output);
}

export function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

export function projectRunsSourceData(
  data: MobileRunsSourceData,
  now: number,
): MobileRunsSnapshotBody {
  const capabilities: MobileRunsCapabilities = Object.freeze({
    tasks: data.capabilities?.tasks ?? "supported",
    delegations: data.capabilities?.delegations ?? "supported",
    swarms: data.capabilities?.swarms ?? "supported",
    cancelDelegation: "unsupported",
  });
  const tasks = capabilities.tasks === "supported"
    ? uniqueById(
        data.tasks
          .map(projectRunsTask)
          .filter((task): task is MobileRunsTask => task !== null)
          .sort((left, right) =>
            right.updatedAt - left.updatedAt || left.id.localeCompare(right.id),
          ),
        MAX_TASKS,
      )
    : Object.freeze([] as MobileRunsTask[]);
  const delegations = capabilities.delegations === "supported"
    ? uniqueById(
        data.delegations
          .map(projectDelegation)
          .filter((item): item is MobileRunsDelegation => item !== null)
          .sort((left, right) =>
            right.updatedAt - left.updatedAt || left.id.localeCompare(right.id),
          ),
        MAX_DELEGATIONS,
      )
    : Object.freeze([] as MobileRunsDelegation[]);
  const allSwarms = capabilities.swarms === "supported"
    ? data.swarms
        .map(projectSwarm)
        .filter((item): item is ProjectedSwarmEntry => item !== null)
        .sort((left, right) =>
          (right.swarm.updatedAt ?? -1) - (left.swarm.updatedAt ?? -1) ||
          left.swarm.conversationId.localeCompare(right.swarm.conversationId),
        )
    : Object.freeze([] as ProjectedSwarmEntry[]);
  const swarmEntries = capabilities.swarms === "supported"
    ? uniqueSwarms(allSwarms, MAX_SWARMS)
    : Object.freeze([] as ProjectedSwarmEntry[]);
  const keptSwarmIds = new Set(swarmEntries.map((entry) => entry.swarm.conversationId));
  const swarms = Object.freeze(swarmEntries.map((entry) => entry.swarm));
  let omittedMembers = 0;
  for (const entry of allSwarms) {
    if (keptSwarmIds.has(entry.swarm.conversationId)) {
      omittedMembers += entry.omittedMembers;
    } else {
      omittedMembers += entry.omittedMembers + entry.swarm.members.length;
    }
  }
  const sourceOmitted = {
    tasks: safeCount(data.omitted?.tasks, 1_000_000) ?? 0,
    delegations: safeCount(data.omitted?.delegations, 1_000_000) ?? 0,
    swarms: safeCount(data.omitted?.swarms, 1_000_000) ?? 0,
    members: safeCount(data.omitted?.members, 1_000_000) ?? 0,
  };
  const omitted: MobileRunsOmittedCounts = Object.freeze({
    tasks: sourceOmitted.tasks + (capabilities.tasks === "supported"
      ? Math.max(0, data.tasks.length - tasks.length)
      : 0),
    delegations: sourceOmitted.delegations + (capabilities.delegations === "supported"
      ? Math.max(0, data.delegations.length - delegations.length)
      : 0),
    swarms: sourceOmitted.swarms + (capabilities.swarms === "supported"
      ? Math.max(0, data.swarms.length - swarms.length)
      : 0),
    members: sourceOmitted.members + omittedMembers,
  });
  const body: MobileRunsSnapshotBody = Object.freeze({
    capturedAt: safeTimestamp(now) ?? Date.now(),
    capabilities,
    tasks,
    delegations,
    swarms,
    // Candidate-cache truncation can be explicit even when unscanned entries
    // cannot be classified as Swarms without reading them.
    truncated:
      data.truncated === true ||
      omitted.tasks > 0 ||
      omitted.delegations > 0 ||
      omitted.swarms > 0 ||
      omitted.members > 0,
    omitted,
  });
  return fitRunsSnapshot(body, swarmEntries);
}

function fitRunsSnapshot(
  snapshot: MobileRunsSnapshotBody,
  swarmEntries: readonly ProjectedSwarmEntry[],
): MobileRunsSnapshotBody {
  let tasks = [...snapshot.tasks];
  let delegations = [...snapshot.delegations];
  let swarms = [...snapshot.swarms];
  let omitted = { ...snapshot.omitted };
  const membersBySwarm = new Map(
    swarmEntries.map((entry) => [entry.swarm.conversationId, entry.swarm.members.length]),
  );
  const current = (): MobileRunsSnapshotBody =>
    Object.freeze({
      ...snapshot,
      tasks: Object.freeze(tasks),
      delegations: Object.freeze(delegations),
      swarms: Object.freeze(swarms),
      truncated:
        snapshot.truncated ||
        omitted.tasks > 0 ||
        omitted.delegations > 0 ||
        omitted.swarms > 0 ||
        omitted.members > 0,
      omitted: Object.freeze({ ...omitted }),
    });
  let value = current();
  while (jsonBytes(value) > MAX_PAGE_BYTES) {
    if (swarms.length > 0) {
      const dropped = swarms.at(-1)!;
      swarms = swarms.slice(0, -1);
      omitted = {
        ...omitted,
        swarms: omitted.swarms + 1,
        members: omitted.members + (membersBySwarm.get(dropped.conversationId) ?? 0),
      };
    } else if (delegations.length > 0) {
      delegations = delegations.slice(0, -1);
      omitted = { ...omitted, delegations: omitted.delegations + 1 };
    } else if (tasks.length > 0) {
      tasks = tasks.slice(0, -1);
      omitted = { ...omitted, tasks: omitted.tasks + 1 };
    } else break;
    value = current();
  }
  return value;
}
