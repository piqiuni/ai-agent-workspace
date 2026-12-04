import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_SWARM_BOARD_LIMIT,
  MAX_BOARD_MESSAGES,
  type AgySwarmBoardMessage,
  type AgySwarmMember,
  type AgySwarmMemberState,
  type AgySwarmPlan,
  type AgySwarmPlanStep,
  type AgySwarmPlanStepStatus,
  type AgySwarmQueryOptions,
  type AgySwarmResponse,
  type AgySwarmSummary,
} from "./contracts.js";
import { applySwarmSnapshotFirewall } from "./firewall.js";

const CONVERSATION_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MENTION_RE = /(?:^|[\s([{\u3000-\u303f\uff00-\uffef])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})/g;

const MAX_SWARM_JSON_BYTES = 64 * 1024;
const MAX_MEMBERS_JSON_BYTES = 512 * 1024;
const MAX_PLAN_JSON_BYTES = 256 * 1024;
const MAX_BOARD_TAIL_BYTES = 2 * 1024 * 1024;

export interface RawAgySwarmPayload {
  exists: boolean;
  swarmJson?: string | Record<string, unknown> | null;
  membersJson?: string | Record<string, unknown> | null;
  planJson?: string | Record<string, unknown> | null;
  boardJsonl?: string | null;
  boardLines?: Array<Record<string, unknown>> | null;
  memberActivity?: Record<string, { lastSeq?: number | null; lastActiveAt?: number | string | null }> | null;
  briefs?: Record<string, string> | null;
  headSeq?: number | null;
  hasMore?: boolean;
  truncatedBoardRead?: boolean;
  mtimes?: {
    swarm?: number | null;
    members?: number | null;
    plan?: number | null;
    board?: number | null;
  };
  warnings?: string[];
}

export function validateAgyConversationId(raw: string): string {
  const value = raw.startsWith("agy:") ? raw.slice(4) : raw;
  if (!CONVERSATION_ID_RE.test(value)) {
    throw new Error("invalid AGY conversation id");
  }
  return value.toLowerCase();
}

export function resolveLocalAgyAppDataDir(): string {
  const configured =
    process.env.CODEX_HUB_AGY_APP_DATA_DIR?.trim() ||
    process.env.ANTIGRAVITY_APP_DATA_DIR?.trim() ||
    process.env.AGY_APP_DATA_DIR?.trim();
  if (configured) return path.resolve(configured);
  return path.join(os.homedir(), ".gemini", "antigravity-cli");
}

function isInsideRoot(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

async function readBoundedFile(
  brainRealRoot: string,
  filePath: string,
  maxBytes: number,
): Promise<{ text: string; mtimeMs: number; truncated: boolean } | null> {
  let realPath: string;
  try {
    realPath = await fsp.realpath(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (!isInsideRoot(brainRealRoot, realPath)) {
    throw new Error("swarm file escapes controlled root");
  }
  const handle = await fsp.open(realPath, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    const readBytes = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(readBytes);
    if (readBytes > 0) {
      await handle.read(buf, 0, readBytes, 0);
    }
    return {
      text: buf.toString("utf8"),
      mtimeMs: Math.floor(stat.mtimeMs),
      truncated: stat.size > maxBytes,
    };
  } finally {
    await handle.close();
  }
}

async function readBoundedTailFile(
  brainRealRoot: string,
  filePath: string,
  maxBytes: number,
): Promise<{ text: string; mtimeMs: number; truncated: boolean } | null> {
  let realPath: string;
  try {
    realPath = await fsp.realpath(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (!isInsideRoot(brainRealRoot, realPath)) {
    throw new Error("swarm file escapes controlled root");
  }
  const handle = await fsp.open(realPath, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    const truncated = stat.size > maxBytes;
    const readBytes = Math.min(stat.size, maxBytes);
    const offset = Math.max(0, stat.size - readBytes);
    const buf = Buffer.alloc(readBytes);
    if (readBytes > 0) {
      await handle.read(buf, 0, readBytes, offset);
    }
    let text = buf.toString("utf8");
    if (truncated) {
      const firstNewline = text.indexOf("\n");
      text = firstNewline >= 0 ? text.slice(firstNewline + 1) : "";
    }
    return { text, mtimeMs: Math.floor(stat.mtimeMs), truncated };
  } finally {
    await handle.close();
  }
}

export async function readLocalAgySwarmRaw(
  appDataDir: string,
  rawConversationId: string,
  options: { includePlan?: boolean } = {},
): Promise<RawAgySwarmPayload> {
  const conversationId = validateAgyConversationId(rawConversationId);
  const brainDir = path.resolve(appDataDir, "brain");
  const swarmDir = path.resolve(brainDir, conversationId, ".system_generated", "swarm");
  if (!isInsideRoot(brainDir, swarmDir)) {
    throw new Error("invalid AGY swarm path");
  }

  let brainRealRoot: string;
  let swarmRealDir: string;
  try {
    brainRealRoot = await fsp.realpath(brainDir);
    swarmRealDir = await fsp.realpath(swarmDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { exists: false };
    throw error;
  }

  if (!isInsideRoot(brainRealRoot, swarmRealDir)) {
    throw new Error("swarm directory escapes controlled root");
  }
  const dirStat = await fsp.stat(swarmRealDir).catch(() => null);
  if (!dirStat?.isDirectory()) return { exists: false };

  const [swarmFile, membersFile, planFile, boardFile] = await Promise.all([
    readBoundedFile(brainRealRoot, path.join(swarmRealDir, "swarm.json"), MAX_SWARM_JSON_BYTES),
    readBoundedFile(
      brainRealRoot,
      path.join(swarmRealDir, "members.json"),
      MAX_MEMBERS_JSON_BYTES,
    ),
    options.includePlan === false
      ? Promise.resolve(null)
      : readBoundedFile(brainRealRoot, path.join(swarmRealDir, "plan.json"), MAX_PLAN_JSON_BYTES),
    readBoundedTailFile(
      brainRealRoot,
      path.join(swarmRealDir, "board.jsonl"),
      MAX_BOARD_TAIL_BYTES,
    ),
  ]);

  // If includePlan === false, still probe plan.json existence only if no other file exists.
  const hasAnyFile = Boolean(
    swarmFile ||
      membersFile ||
      planFile ||
      boardFile ||
      (options.includePlan === false && fs.existsSync(path.join(swarmRealDir, "plan.json"))),
  );
  if (!hasAnyFile) return { exists: false };

  const warnings: string[] = [];
  if (swarmFile?.truncated) warnings.push("swarm.json exceeded size cap");
  if (membersFile?.truncated) warnings.push("members.json exceeded size cap");
  if (planFile?.truncated) warnings.push("plan.json exceeded size cap");

  return {
    exists: true,
    swarmJson: swarmFile?.text ?? null,
    membersJson: membersFile?.text ?? null,
    planJson: planFile?.text ?? null,
    boardJsonl: boardFile?.text ?? null,
    truncatedBoardRead: boardFile?.truncated === true,
    mtimes: {
      swarm: swarmFile?.mtimeMs ?? null,
      members: membersFile?.mtimeMs ?? null,
      plan: planFile?.mtimeMs ?? null,
      board: boardFile?.mtimeMs ?? null,
    },
    warnings,
  };
}

function parseJsonObject(
  input: string | Record<string, unknown> | null | undefined,
  label: string,
  warnings: string[],
): Record<string, unknown> | null {
  if (!input) return null;
  if (typeof input === "object") return input;
  try {
    const parsed = JSON.parse(input);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    warnings.push(`${label} could not be parsed`);
    return null;
  }
}

export function parseSwarmTimestamp(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    return value < 1_000_000_000_000 ? Math.floor(value * 1000) : Math.floor(value);
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("0001-01-01")) return null;
  if (/^\d{10,13}$/.test(trimmed)) {
    return parseSwarmTimestamp(Number(trimmed));
  }
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(trimmed)
    ? trimmed.replace(" ", "T")
    : trimmed;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function extractMentions(text: string, explicit?: unknown): string[] {
  const seen = new Set<string>();
  const mentions: string[] = [];
  if (Array.isArray(explicit)) {
    for (const item of explicit) {
      if (typeof item !== "string") continue;
      const cleaned = item.replace(/^@+/, "").trim();
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned);
        mentions.push(cleaned);
      }
    }
  }
  MENTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_RE.exec(text)) !== null) {
    const name = match[1];
    if (name && !seen.has(name)) {
      seen.add(name);
      mentions.push(name);
    }
  }
  return mentions;
}

function parseBoardRecord(raw: Record<string, unknown>): AgySwarmBoardMessage | null {
  const seq = Number(raw.seq);
  if (!Number.isFinite(seq) || seq <= 0) return null;
  const agent = typeof raw.agent === "string" && raw.agent.trim() ? raw.agent.trim() : "unknown";
  const text = typeof raw.text === "string" ? raw.text : "";
  const rawKind = typeof raw.kind === "string" ? raw.kind.trim().toLowerCase() : "";
  let kind: AgySwarmBoardMessage["kind"];
  if (rawKind === "brief" || rawKind === "message" || rawKind === "system") {
    kind = rawKind;
  } else if (!rawKind) {
    kind = agent === "system" ? "system" : "message";
  } else {
    kind = "unknown";
  }
  const timestamp =
    parseSwarmTimestamp(raw.timestamp) ??
    parseSwarmTimestamp(raw.time) ??
    parseSwarmTimestamp(raw.created_at);
  return {
    seq: Math.floor(seq),
    agent,
    kind,
    text,
    truncated: raw.truncated === true,
    mentions: extractMentions(text, raw.mentions),
    timestamp,
  };
}

function parseBoardMessages(
  raw: RawAgySwarmPayload,
  warnings: string[],
): { messages: AgySwarmBoardMessage[]; skippedMalformed: number } {
  const bySeq = new Map<number, AgySwarmBoardMessage>();
  let skippedMalformed = 0;

  if (Array.isArray(raw.boardLines)) {
    for (const entry of raw.boardLines) {
      if (!entry || typeof entry !== "object") continue;
      const parsed = parseBoardRecord(entry);
      if (parsed) bySeq.set(parsed.seq, parsed);
    }
  }

  if (typeof raw.boardJsonl === "string" && raw.boardJsonl.length > 0) {
    const lines = raw.boardJsonl.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]?.trim();
      if (!line) continue;
      try {
        const record = JSON.parse(line);
        if (record && typeof record === "object" && !Array.isArray(record)) {
          const parsed = parseBoardRecord(record as Record<string, unknown>);
          if (parsed) bySeq.set(parsed.seq, parsed);
        }
      } catch {
        skippedMalformed += 1;
      }
    }
  }

  if (skippedMalformed > 1) {
    warnings.push(`skipped ${skippedMalformed} malformed board.jsonl lines`);
  }

  const messages = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  return { messages, skippedMalformed };
}

function normalizeMemberState(raw: Record<string, unknown>): AgySwarmMemberState {
  if (raw.killed === true) return "killed";
  const direct = typeof raw.state === "string" ? raw.state.trim().toLowerCase() : "";
  if (
    direct === "working" ||
    direct === "waiting" ||
    direct === "stopped" ||
    direct === "killed"
  ) {
    return direct;
  }

  const phase = typeof raw.phase === "string" ? raw.phase.trim().toUpperCase() : "";
  const desired =
    typeof raw.desired_state === "string" ? raw.desired_state.trim().toUpperCase() : "";
  const wakeMode = typeof raw.wake_mode === "string" ? raw.wake_mode.trim().toLowerCase() : "";

  if (phase === "KILLED" || desired === "KILLED") return "killed";
  if (phase === "STOPPED" || desired === "STOPPED") return "stopped";
  if (phase === "WAITING" || phase === "IDLE") return "waiting";
  if (phase === "RUNNING" || desired === "RUNNING") {
    if (
      wakeMode === "mentions" ||
      wakeMode === "all" ||
      wakeMode === "any" ||
      wakeMode === "waiting"
    ) {
      return "waiting";
    }
    return "working";
  }
  return "unknown";
}

function normalizeWorkspaceMode(raw: Record<string, unknown>): AgySwarmMember["workspaceMode"] {
  const mode = String(raw.workspace_mode ?? raw.workspaceMode ?? "")
    .trim()
    .toLowerCase();
  if (mode === "inherit" || mode === "share" || mode === "branch") return mode;
  return "unknown";
}

function normalizeStepStatus(raw: unknown): AgySwarmPlanStepStatus {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (
    value === "pending" ||
    value === "in_progress" ||
    value === "done" ||
    value === "skipped" ||
    value === "failed"
  ) {
    return value;
  }
  if (value === "completed" || value === "finished") return "done";
  if (value === "running" || value === "active") return "in_progress";
  if (value === "error") return "failed";
  return "pending";
}

function extractPlanTasksMap(planObj: Record<string, unknown> | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!planObj || !planObj.tasks || typeof planObj.tasks !== "object" || Array.isArray(planObj.tasks)) {
    return map;
  }
  for (const [key, val] of Object.entries(planObj.tasks as Record<string, unknown>)) {
    if (typeof val === "string" && val.trim()) {
      map.set(key, val.trim());
    } else if (val && typeof val === "object") {
      const rec = val as Record<string, unknown>;
      const desc =
        typeof rec.title === "string"
          ? rec.title
          : typeof rec.description === "string"
            ? rec.description
            : "";
      if (desc.trim()) map.set(key, desc.trim());
    }
  }
  return map;
}

function parseMembers(
  membersObj: Record<string, unknown> | null,
  boardMessages: AgySwarmBoardMessage[],
  planTasks: Map<string, string>,
  raw: RawAgySwarmPayload,
): { members: AgySwarmMember[]; title: string | null } {
  const title =
    typeof membersObj?.title === "string" && membersObj.title.trim()
      ? membersObj.title.trim()
      : null;

  const latestByAgent = new Map<string, { seq: number; timestamp: number | null }>();
  if (raw.memberActivity && typeof raw.memberActivity === "object") {
    for (const [agent, info] of Object.entries(raw.memberActivity)) {
      if (!info || typeof info !== "object") continue;
      const seq = Number(info.lastSeq ?? 0);
      if (Number.isFinite(seq) && seq > 0) {
        latestByAgent.set(agent, {
          seq: Math.floor(seq),
          timestamp: parseSwarmTimestamp(info.lastActiveAt),
        });
      }
    }
  }
  const briefByTarget = new Map<string, string>();
  if (raw.briefs && typeof raw.briefs === "object") {
    for (const [target, text] of Object.entries(raw.briefs)) {
      if (typeof text === "string" && text.trim()) briefByTarget.set(target, text.trim());
    }
  }
  for (const msg of boardMessages) {
    const prev = latestByAgent.get(msg.agent);
    if (!prev || msg.seq >= prev.seq) {
      latestByAgent.set(msg.agent, { seq: msg.seq, timestamp: msg.timestamp });
    }
    if (msg.kind === "brief" && msg.mentions.length > 0 && msg.text) {
      const target = msg.mentions[0];
      if (target && !briefByTarget.has(target)) {
        briefByTarget.set(target, msg.text);
      }
    }
  }

  const rawEntries: Array<[string, Record<string, unknown>]> = [];
  const rawMembers = membersObj?.members;
  if (Array.isArray(rawMembers)) {
    for (const item of rawMembers) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : "";
      if (name) rawEntries.push([name, rec]);
    }
  } else if (rawMembers && typeof rawMembers === "object") {
    for (const [name, item] of Object.entries(rawMembers as Record<string, unknown>)) {
      if (item && typeof item === "object") {
        rawEntries.push([name, item as Record<string, unknown>]);
      }
    }
  }

  const members: AgySwarmMember[] = rawEntries.map(([name, raw]) => {
    const role: "coordinator" | "worker" =
      raw.role === "coordinator" || name === "coordinator" ? "coordinator" : "worker";
    const modelRaw = raw.applied_model ?? raw.model ?? raw.desired_model ?? null;
    const model = typeof modelRaw === "string" && modelRaw.trim() ? modelRaw.trim() : null;
    const briefRaw =
      (typeof raw.briefPreview === "string" && raw.briefPreview.trim()) ||
      (typeof raw.brief === "string" && raw.brief.trim()) ||
      planTasks.get(name) ||
      briefByTarget.get(name) ||
      null;
    const boardActivity = latestByAgent.get(name);
    const explicitSeq = Number(raw.lastSeq ?? raw.last_post_seq ?? 0);
    const lastSeq =
      boardActivity?.seq ??
      (Number.isFinite(explicitSeq) && explicitSeq > 0 ? Math.floor(explicitSeq) : null);
    const lastActiveAt =
      boardActivity?.timestamp ??
      parseSwarmTimestamp(raw.lastActiveAt ?? raw.last_active_at ?? raw.updated_at) ??
      null;

    return {
      name,
      role,
      model,
      state: normalizeMemberState(raw),
      workspaceMode: normalizeWorkspaceMode(raw),
      briefPreview: briefRaw,
      lastSeq,
      lastActiveAt,
    };
  });

  return { members, title };
}

function parsePlan(
  planObj: Record<string, unknown> | null,
  members: AgySwarmMember[],
  boardMessages: AgySwarmBoardMessage[],
  planMtimeMs: number | null,
): AgySwarmPlan | null {
  if (!planObj) return null;
  const goalObj =
    planObj.goal && typeof planObj.goal === "object" && !Array.isArray(planObj.goal)
      ? (planObj.goal as Record<string, unknown>)
      : null;

  const title =
    (typeof planObj.title === "string" && planObj.title.trim()) ||
    (typeof goalObj?.title === "string" && goalObj.title.trim()) ||
    null;

  const memberByName = new Map(members.map((m) => [m.name, m]));
  const doneAgents = new Set<string>();
  for (const msg of boardMessages) {
    if (/\[done\]/i.test(msg.text)) doneAgents.add(msg.agent);
  }

  const steps: AgySwarmPlanStep[] = [];
  if (Array.isArray(planObj.steps)) {
    for (const entry of planObj.steps) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const stepTitle = typeof rec.title === "string" ? rec.title.trim() : "";
      if (!stepTitle) continue;
      steps.push({
        title: stepTitle,
        status: normalizeStepStatus(rec.status),
      });
    }
  } else if (
    planObj.tasks &&
    typeof planObj.tasks === "object" &&
    !Array.isArray(planObj.tasks)
  ) {
    for (const [taskKey, taskVal] of Object.entries(planObj.tasks as Record<string, unknown>)) {
      if (typeof taskVal === "string" && taskVal.trim()) {
        const member = memberByName.get(taskKey);
        let status: AgySwarmPlanStepStatus = "pending";
        if (doneAgents.has(taskKey) || member?.state === "killed") {
          status = "done";
        } else if (member?.state === "working" || member?.state === "waiting") {
          status = "in_progress";
        }
        steps.push({ title: `${taskKey}: ${taskVal.trim()}`, status });
      } else if (taskVal && typeof taskVal === "object") {
        const rec = taskVal as Record<string, unknown>;
        const desc =
          (typeof rec.title === "string" && rec.title.trim()) ||
          (typeof rec.description === "string" && rec.description.trim()) ||
          taskKey;
        steps.push({
          title: `${taskKey}: ${desc}`,
          status: normalizeStepStatus(rec.status),
        });
      }
    }
  } else if (Array.isArray(planObj.threads)) {
    for (const entry of planObj.threads) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const threadTitle = typeof rec.title === "string" ? rec.title.trim() : "";
      if (!threadTitle) continue;
      steps.push({ title: threadTitle, status: normalizeStepStatus(rec.status) });
    }
  }

  let summaryMarkdown: string | null = null;
  if (typeof planObj.summaryMarkdown === "string" && planObj.summaryMarkdown.trim()) {
    summaryMarkdown = planObj.summaryMarkdown.trim();
  } else if (typeof planObj.markdown === "string" && planObj.markdown.trim()) {
    summaryMarkdown = planObj.markdown.trim();
  } else {
    const parts: string[] = [];
    if (typeof goalObj?.line === "string" && goalObj.line.trim()) {
      parts.push(goalObj.line.trim());
    }
    if (Array.isArray(planObj.threads) && planObj.threads.length > 0) {
      const threadLines: string[] = [];
      for (const entry of planObj.threads) {
        if (!entry || typeof entry !== "object") continue;
        const rec = entry as Record<string, unknown>;
        const tTitle = typeof rec.title === "string" ? rec.title.trim() : "";
        const tGoal = typeof rec.goal === "string" ? rec.goal.trim() : "";
        if (tTitle && tGoal) threadLines.push(`- **${tTitle}**: ${tGoal}`);
        else if (tTitle) threadLines.push(`- **${tTitle}**`);
      }
      if (threadLines.length > 0) parts.push(threadLines.join("\n"));
    }
    summaryMarkdown = parts.length > 0 ? parts.join("\n\n") : null;
  }

  const updatedAt =
    parseSwarmTimestamp(planObj.updatedAt ?? planObj.updated_at) ?? planMtimeMs ?? null;

  return { title, steps, summaryMarkdown, updatedAt };
}

export function assembleAgySwarmSnapshot(
  rawConversationId: string,
  raw: RawAgySwarmPayload,
  options: AgySwarmQueryOptions = {},
): AgySwarmResponse {
  const conversationId = validateAgyConversationId(rawConversationId);
  if (!raw || raw.exists !== true) {
    return { swarm: null, warning: null };
  }

  const warnings: string[] = Array.isArray(raw.warnings) ? [...raw.warnings] : [];
  const sinceSeq = Math.max(0, Math.floor(options.sinceSeq ?? 0));
  const limit = Math.min(
    Math.max(1, Math.floor(options.limit ?? DEFAULT_SWARM_BOARD_LIMIT)),
    MAX_BOARD_MESSAGES,
  );
  const includePlan = options.includePlan !== false;

  const swarmObj = parseJsonObject(raw.swarmJson, "swarm.json", warnings);
  const membersObj = parseJsonObject(raw.membersJson, "members.json", warnings);
  const planObj = parseJsonObject(raw.planJson, "plan.json", warnings);
  const { messages: allBoardMessages } = parseBoardMessages(raw, warnings);

  const planTasks = extractPlanTasksMap(planObj);
  const { members, title: membersTitle } = parseMembers(
    membersObj,
    allBoardMessages,
    planTasks,
    raw,
  );
  const parsedPlan = parsePlan(planObj, members, allBoardMessages, raw.mtimes?.plan ?? null);

  const headSeq = Math.max(
    Number.isFinite(Number(raw.headSeq)) ? Math.floor(Number(raw.headSeq)) : 0,
    allBoardMessages.at(-1)?.seq ?? 0,
  );

  const matching = sinceSeq > 0
    ? allBoardMessages.filter((msg) => msg.seq > sinceSeq)
    : allBoardMessages;

  let windowMessages: AgySwarmBoardMessage[];
  let hasMore = raw.hasMore === true || (sinceSeq === 0 && raw.truncatedBoardRead === true);
  if (sinceSeq === 0) {
    if (matching.length > limit) {
      windowMessages = matching.slice(-limit);
      hasMore = true;
    } else {
      windowMessages = matching;
    }
  } else {
    if (matching.length > limit) {
      windowMessages = matching.slice(0, limit);
      hasMore = true;
    } else {
      windowMessages = matching;
    }
  }

  let activeCount = 0;
  let waitingCount = 0;
  let stoppedCount = 0;
  let killedCount = 0;
  for (const member of members) {
    if (member.state === "working") activeCount += 1;
    else if (member.state === "waiting") waitingCount += 1;
    else if (member.state === "stopped") stoppedCount += 1;
    else if (member.state === "killed") killedCount += 1;
  }

  const planTotal = parsedPlan?.steps.length ?? 0;
  const planDone = parsedPlan?.steps.filter((step) => step.status === "done").length ?? 0;

  const swarmTitle =
    membersTitle ??
    (typeof swarmObj?.title === "string" && swarmObj.title.trim() ? swarmObj.title.trim() : null) ??
    parsedPlan?.title ??
    null;

  const candidateTimestamps = [
    raw.mtimes?.board ?? null,
    raw.mtimes?.members ?? null,
    raw.mtimes?.plan ?? null,
    raw.mtimes?.swarm ?? null,
    allBoardMessages.at(-1)?.timestamp ?? null,
    parsedPlan?.updatedAt ?? null,
    parseSwarmTimestamp(swarmObj?.created_at),
  ].filter((ts): ts is number => typeof ts === "number" && Number.isFinite(ts) && ts > 0);
  const updatedAt = candidateTimestamps.length > 0 ? Math.max(...candidateTimestamps) : null;

  const summary: AgySwarmSummary = {
    hasSwarm: true,
    title: swarmTitle,
    activeCount,
    waitingCount,
    stoppedCount,
    killedCount,
    totalMembers: members.length,
    boardHeadSeq: headSeq,
    planDone,
    planTotal,
    updatedAt,
  };

  const snapshot = applySwarmSnapshotFirewall(
    {
      conversationId,
      summary,
      members,
      plan: includePlan ? parsedPlan : null,
      board: {
        headSeq,
        sinceSeq,
        hasMore,
        messages: windowMessages,
      },
      truncated: false,
      collectedAt: Date.now(),
    },
    { boardLimit: limit },
  );

  return {
    swarm: snapshot,
    warning: warnings.length > 0 ? warnings.join("; ") : null,
  };
}

export async function collectLocalAgySwarm(
  appDataDir: string,
  rawConversationId: string,
  options: AgySwarmQueryOptions = {},
): Promise<AgySwarmResponse> {
  const raw = await readLocalAgySwarmRaw(appDataDir, rawConversationId, {
    includePlan: options.includePlan,
  });
  return assembleAgySwarmSnapshot(rawConversationId, raw, options);
}
