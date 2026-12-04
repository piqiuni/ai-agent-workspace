import {
  MAX_BOARD_MESSAGES,
  MAX_BRIEF_PREVIEW_CHARS,
  MAX_MESSAGE_MENTIONS,
  MAX_MESSAGE_TEXT_CHARS,
  MAX_PLAN_MARKDOWN_CHARS,
  MAX_PLAN_STEPS,
  MAX_PLAN_STEP_TITLE_CHARS,
  MAX_SSE_BOARD_DELTA,
  MAX_SWARM_MEMBERS,
  MAX_SWARM_SNAPSHOT_BYTES,
  MAX_TITLE_CHARS,
  type AgySwarmBoardMessage,
  type AgySwarmMember,
  type AgySwarmMemberState,
  type AgySwarmPlan,
  type AgySwarmPlanStep,
  type AgySwarmPlanStepStatus,
  type AgySwarmSnapshot,
  type AgySwarmSummary,
  type AgySwarmUpdateEvent,
} from "./contracts.js";

const VALID_MEMBER_STATES = new Set<AgySwarmMemberState>([
  "working",
  "waiting",
  "stopped",
  "killed",
  "unknown",
]);

const VALID_PLAN_STEP_STATUSES = new Set<AgySwarmPlanStepStatus>([
  "pending",
  "in_progress",
  "done",
  "skipped",
  "failed",
]);

const VALID_WORKSPACE_MODES = new Set<AgySwarmMember["workspaceMode"]>([
  "inherit",
  "share",
  "branch",
  "unknown",
]);

const VALID_BOARD_KINDS = new Set<AgySwarmBoardMessage["kind"]>([
  "message",
  "brief",
  "system",
  "unknown",
]);

const MEMBER_STATE_ORDER: Record<AgySwarmMemberState, number> = {
  working: 0,
  waiting: 1,
  stopped: 2,
  unknown: 3,
  killed: 4,
};

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const KNOWN_TOKEN_RE =
  /\b(?:github_pat_[A-Za-z0-9_]{12,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{12,}|sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{16,}|xox[baprs]-[0-9A-Za-z-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g;
const KV_SECRET_RE =
  /\b(token|secret|password|passwd|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key)\s*([=:])\s*(?:"[^"\r\n]{1,512}"|'[^'\r\n]{1,512}'|[^\s,;'"`)\]}]{4,512})/gi;
const FILE_URI_RE = /file:\/\/\/[^\s"'`<>|)\]},;]+/gi;
const WINDOWS_ABS_PATH_RE =
  /(?<![A-Za-z0-9_])[A-Za-z]:(?:\\\\|\\|\/)[^\s"'`<>|)\]},;：，。！？、]+/g;
const WINDOWS_UNC_PATH_RE =
  /(?<![A-Za-z0-9_])\\\\[A-Za-z0-9._-]+\\[A-Za-z0-9._$-]+(?:\\[^\s"'`<>|)\]},;：，。！？、]+)*/g;
const POSIX_ABS_PATH_RE =
  /(?<![A-Za-z0-9:._-])\/(?:root|home|Users|var|etc|tmp|opt|srv|mnt|private|usr|proc|sys)\/[^\s"'`<>|)\]},;：，。！？、]*/g;
const SQLITE_PATH_RE =
  /(?<![A-Za-z0-9:._-])\/[^\s"'`<>|)\]},;]*\.(?:db|sqlite|sqlite3)(?:\b|(?![A-Za-z0-9_-]))/gi;

const MAX_MODEL_CHARS = 120;
const MAX_NAME_CHARS = 64;

function stripControlChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
      out += value[i];
    }
  }
  return out;
}

export function redactSwarmText(value: string): string {
  if (!value) return "";
  let text = stripControlChars(value);
  text = text.replace(PEM_PRIVATE_KEY_RE, "[REDACTED]");
  text = text.replace(BEARER_TOKEN_RE, "[REDACTED]");
  text = text.replace(KNOWN_TOKEN_RE, "[REDACTED]");
  text = text.replace(KV_SECRET_RE, (_m, key: string, sep: string) => `${key}${sep}[REDACTED]`);
  text = text.replace(FILE_URI_RE, "[path-redacted]");
  text = text.replace(WINDOWS_UNC_PATH_RE, "[path-redacted]");
  text = text.replace(WINDOWS_ABS_PATH_RE, "[path-redacted]");
  text = text.replace(POSIX_ABS_PATH_RE, "[path-redacted]");
  text = text.replace(SQLITE_PATH_RE, "[path-redacted]");
  return text;
}

export function clipSwarmText(
  value: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (value.length <= maxChars) return { text: value, truncated: false };
  if (maxChars <= 1) return { text: value.slice(0, Math.max(0, maxChars)), truncated: true };
  return { text: `${value.slice(0, maxChars - 1)}…`, truncated: true };
}

function sanitizeOptionalString(
  value: unknown,
  maxChars: number,
): { value: string | null; truncated: boolean } {
  if (typeof value !== "string") return { value: null, truncated: false };
  const redacted = redactSwarmText(value).trim();
  if (!redacted) return { value: null, truncated: false };
  const clipped = clipSwarmText(redacted, maxChars);
  return { value: clipped.text, truncated: clipped.truncated };
}

function sanitizeName(value: unknown, fallback = "unknown"): string {
  if (typeof value !== "string") return fallback;
  const cleaned = redactSwarmText(value).trim().replace(/\s+/g, " ");
  if (!cleaned) return fallback;
  return clipSwarmText(cleaned, MAX_NAME_CHARS).text;
}

function nonNegativeInt(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.floor(num);
}

function optionalTimestamp(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.floor(num);
}

function optionalSeq(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.floor(num);
}

export function sanitizeAgySwarmSummary(raw: unknown): AgySwarmSummary | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (record.hasSwarm !== true) return null;
  const title = sanitizeOptionalString(record.title, MAX_TITLE_CHARS).value;
  const activeCount = nonNegativeInt(record.activeCount);
  const waitingCount = nonNegativeInt(record.waitingCount);
  const stoppedCount = nonNegativeInt(record.stoppedCount);
  const killedCount = nonNegativeInt(record.killedCount);
  const totalMembers = Math.max(
    nonNegativeInt(record.totalMembers),
    activeCount + waitingCount + stoppedCount + killedCount,
  );
  const planTotal = nonNegativeInt(record.planTotal);
  const planDone = Math.min(nonNegativeInt(record.planDone), planTotal);
  return {
    hasSwarm: true,
    title,
    activeCount,
    waitingCount,
    stoppedCount,
    killedCount,
    totalMembers,
    boardHeadSeq: nonNegativeInt(record.boardHeadSeq),
    planDone,
    planTotal,
    updatedAt: optionalTimestamp(record.updatedAt),
  };
}

function sanitizeMember(raw: AgySwarmMember): { member: AgySwarmMember; truncated: boolean } {
  const name = sanitizeName(raw.name);
  const role: "coordinator" | "worker" = raw.role === "coordinator" ? "coordinator" : "worker";
  const model = sanitizeOptionalString(raw.model, MAX_MODEL_CHARS);
  const state: AgySwarmMemberState = VALID_MEMBER_STATES.has(raw.state) ? raw.state : "unknown";
  const workspaceMode: AgySwarmMember["workspaceMode"] = VALID_WORKSPACE_MODES.has(
    raw.workspaceMode,
  )
    ? raw.workspaceMode
    : "unknown";
  const briefPreview = sanitizeOptionalString(raw.briefPreview, MAX_BRIEF_PREVIEW_CHARS);
  return {
    member: {
      name,
      role,
      model: model.value,
      state,
      workspaceMode,
      briefPreview: briefPreview.value,
      lastSeq: optionalSeq(raw.lastSeq),
      lastActiveAt: optionalTimestamp(raw.lastActiveAt),
    },
    truncated: model.truncated || briefPreview.truncated,
  };
}

function sortMembers(members: AgySwarmMember[]): AgySwarmMember[] {
  return [...members].sort((a, b) => {
    if (a.role !== b.role) return a.role === "coordinator" ? -1 : 1;
    const stateDiff = MEMBER_STATE_ORDER[a.state] - MEMBER_STATE_ORDER[b.state];
    if (stateDiff !== 0) return stateDiff;
    return a.name.localeCompare(b.name);
  });
}

function sanitizePlan(raw: AgySwarmPlan | null): { plan: AgySwarmPlan | null; truncated: boolean } {
  if (!raw) return { plan: null, truncated: false };
  const title = sanitizeOptionalString(raw.title, MAX_TITLE_CHARS);
  const summaryMarkdown = sanitizeOptionalString(raw.summaryMarkdown, MAX_PLAN_MARKDOWN_CHARS);
  let truncated = title.truncated || summaryMarkdown.truncated;
  const rawSteps = Array.isArray(raw.steps) ? raw.steps : [];
  if (rawSteps.length > MAX_PLAN_STEPS) truncated = true;
  const steps: AgySwarmPlanStep[] = [];
  for (const step of rawSteps.slice(0, MAX_PLAN_STEPS)) {
    const stepTitle = sanitizeOptionalString(step.title, MAX_PLAN_STEP_TITLE_CHARS);
    if (stepTitle.truncated) truncated = true;
    const status: AgySwarmPlanStepStatus = VALID_PLAN_STEP_STATUSES.has(step.status)
      ? step.status
      : "pending";
    steps.push({
      title: stepTitle.value ?? "Untitled step",
      status,
    });
  }
  return {
    plan: {
      title: title.value,
      steps,
      summaryMarkdown: summaryMarkdown.value,
      updatedAt: optionalTimestamp(raw.updatedAt),
    },
    truncated,
  };
}

function sanitizeMentions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const mentions: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const cleaned = entry.replace(/^@+/, "").trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/.test(cleaned)) continue;
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    mentions.push(cleaned);
    if (mentions.length >= MAX_MESSAGE_MENTIONS) break;
  }
  return mentions;
}

function sanitizeBoardMessage(
  raw: AgySwarmBoardMessage,
): { message: AgySwarmBoardMessage; truncated: boolean } {
  const redacted = redactSwarmText(typeof raw.text === "string" ? raw.text : "");
  const clipped = clipSwarmText(redacted, MAX_MESSAGE_TEXT_CHARS);
  const truncated = raw.truncated === true || clipped.truncated;
  const kind: AgySwarmBoardMessage["kind"] = VALID_BOARD_KINDS.has(raw.kind) ? raw.kind : "unknown";
  return {
    message: {
      seq: nonNegativeInt(raw.seq),
      agent: sanitizeName(raw.agent),
      kind,
      text: clipped.text,
      truncated,
      mentions: sanitizeMentions(raw.mentions),
      timestamp: optionalTimestamp(raw.timestamp),
    },
    truncated,
  };
}

function utf8Bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function enforceByteBudget(
  payload: {
    members?: AgySwarmMember[];
    plan?: AgySwarmPlan | null;
    truncated: boolean;
  },
  getMessages: () => AgySwarmBoardMessage[] | undefined,
  onDropMessage: () => void,
  maxBytes = MAX_SWARM_SNAPSHOT_BYTES,
): void {
  if (utf8Bytes(payload) <= maxBytes) return;
  payload.truncated = true;

  // Priority 1: drop earliest board messages first while preserving latest context.
  const messages = getMessages();
  if (messages && messages.length > 0) {
    while (messages.length > 0 && utf8Bytes(payload) > maxBytes) {
      messages.shift();
      onDropMessage();
    }
  }

  // Priority 2: trim plan.summaryMarkdown if still over budget.
  if (payload.plan?.summaryMarkdown && utf8Bytes(payload) > maxBytes) {
    let current = payload.plan.summaryMarkdown;
    while (current.length > 64 && utf8Bytes(payload) > maxBytes) {
      current = clipSwarmText(current, Math.floor(current.length / 2)).text;
      payload.plan.summaryMarkdown = current;
    }
    if (utf8Bytes(payload) > maxBytes) {
      payload.plan.summaryMarkdown = null;
    }
  }

  // Priority 3: trim plan.steps from the end if still over budget.
  if (payload.plan && payload.plan.steps.length > 0 && utf8Bytes(payload) > maxBytes) {
    while (payload.plan.steps.length > 0 && utf8Bytes(payload) > maxBytes) {
      payload.plan.steps.pop();
    }
  }

  // Priority 4: clear member brief previews if still over budget.
  if (payload.members && utf8Bytes(payload) > maxBytes) {
    for (const member of payload.members) {
      member.briefPreview = null;
      if (utf8Bytes(payload) <= maxBytes) break;
    }
  }
}

export function applySwarmSnapshotFirewall(
  snapshot: AgySwarmSnapshot,
  options: { maxBytes?: number; boardLimit?: number } = {},
): AgySwarmSnapshot {
  const maxBytes = options.maxBytes ?? MAX_SWARM_SNAPSHOT_BYTES;
  const boardLimit = Math.min(
    Math.max(1, Math.floor(options.boardLimit ?? MAX_BOARD_MESSAGES)),
    MAX_BOARD_MESSAGES,
  );
  let truncated = snapshot.truncated === true;

  const sortedMembers = sortMembers(snapshot.members ?? []);
  if (sortedMembers.length > MAX_SWARM_MEMBERS) truncated = true;
  const members: AgySwarmMember[] = [];
  for (const raw of sortedMembers.slice(0, MAX_SWARM_MEMBERS)) {
    const sanitized = sanitizeMember(raw);
    if (sanitized.truncated) truncated = true;
    members.push(sanitized.member);
  }

  const sanitizedPlan = sanitizePlan(snapshot.plan ?? null);
  if (sanitizedPlan.truncated) truncated = true;

  const rawMessages = Array.isArray(snapshot.board?.messages) ? snapshot.board.messages : [];
  let hasMore = snapshot.board?.hasMore === true;
  let slicedMessages = rawMessages;
  if (rawMessages.length > boardLimit) {
    slicedMessages = rawMessages.slice(-boardLimit);
    hasMore = true;
    truncated = true;
  }
  const messages: AgySwarmBoardMessage[] = [];
  for (const raw of slicedMessages) {
    const sanitized = sanitizeBoardMessage(raw);
    if (sanitized.truncated) truncated = true;
    messages.push(sanitized.message);
  }

  const summaryTitle = sanitizeOptionalString(snapshot.summary.title, MAX_TITLE_CHARS);
  if (summaryTitle.truncated) truncated = true;
  const summary: AgySwarmSummary = {
    hasSwarm: true,
    title: summaryTitle.value,
    activeCount: nonNegativeInt(snapshot.summary.activeCount),
    waitingCount: nonNegativeInt(snapshot.summary.waitingCount),
    stoppedCount: nonNegativeInt(snapshot.summary.stoppedCount),
    killedCount: nonNegativeInt(snapshot.summary.killedCount),
    totalMembers: nonNegativeInt(snapshot.summary.totalMembers),
    boardHeadSeq: Math.max(
      nonNegativeInt(snapshot.summary.boardHeadSeq),
      nonNegativeInt(snapshot.board?.headSeq),
      messages.at(-1)?.seq ?? 0,
    ),
    planDone: nonNegativeInt(snapshot.summary.planDone),
    planTotal: nonNegativeInt(snapshot.summary.planTotal),
    updatedAt: optionalTimestamp(snapshot.summary.updatedAt),
  };

  const projected: AgySwarmSnapshot = {
    conversationId: snapshot.conversationId,
    summary,
    members,
    plan: sanitizedPlan.plan,
    board: {
      headSeq: Math.max(nonNegativeInt(snapshot.board?.headSeq), summary.boardHeadSeq),
      sinceSeq: nonNegativeInt(snapshot.board?.sinceSeq),
      hasMore,
      messages,
    },
    truncated,
    collectedAt: optionalTimestamp(snapshot.collectedAt) ?? Date.now(),
  };

  enforceByteBudget(
    projected,
    () => projected.board.messages,
    () => {
      projected.board.hasMore = true;
    },
    maxBytes,
  );

  return projected;
}

export function applySwarmUpdateFirewall(
  event: AgySwarmUpdateEvent,
  options: { maxBytes?: number } = {},
): AgySwarmUpdateEvent {
  const maxBytes = options.maxBytes ?? MAX_SWARM_SNAPSHOT_BYTES;
  let truncated = event.truncated === true;

  const summary = sanitizeAgySwarmSummary(event.summary) ?? {
    hasSwarm: true,
    title: null,
    activeCount: 0,
    waitingCount: 0,
    stoppedCount: 0,
    killedCount: 0,
    totalMembers: 0,
    boardHeadSeq: 0,
    planDone: 0,
    planTotal: 0,
    updatedAt: null,
  };

  let members: AgySwarmMember[] | undefined;
  if (event.members !== undefined) {
    const sorted = sortMembers(event.members);
    if (sorted.length > MAX_SWARM_MEMBERS) truncated = true;
    members = sorted.slice(0, MAX_SWARM_MEMBERS).map((raw) => {
      const sanitized = sanitizeMember(raw);
      if (sanitized.truncated) truncated = true;
      return sanitized.member;
    });
  }

  let plan: AgySwarmPlan | null | undefined;
  if (event.plan !== undefined) {
    const sanitized = sanitizePlan(event.plan);
    if (sanitized.truncated) truncated = true;
    plan = sanitized.plan;
  }

  let boardDelta: AgySwarmBoardMessage[] | undefined;
  if (event.boardDelta !== undefined) {
    const rawDelta = Array.isArray(event.boardDelta) ? event.boardDelta : [];
    const sliced = rawDelta.length > MAX_SSE_BOARD_DELTA
      ? rawDelta.slice(-MAX_SSE_BOARD_DELTA)
      : rawDelta;
    if (rawDelta.length > MAX_SSE_BOARD_DELTA) truncated = true;
    boardDelta = sliced.map((raw) => {
      const sanitized = sanitizeBoardMessage(raw);
      if (sanitized.truncated) truncated = true;
      return sanitized.message;
    });
  }

  const projected: AgySwarmUpdateEvent = {
    conversationId: event.conversationId,
    revision: clipSwarmText(redactSwarmText(String(event.revision ?? "")), 120).text,
    summary,
    ...(members !== undefined ? { members } : {}),
    ...(plan !== undefined ? { plan } : {}),
    ...(boardDelta !== undefined ? { boardDelta } : {}),
    truncated,
    updatedAt: optionalTimestamp(event.updatedAt) ?? Date.now(),
  };

  enforceByteBudget(
    projected,
    () => projected.boardDelta,
    () => {
      projected.truncated = true;
    },
    maxBytes,
  );

  return projected;
}
