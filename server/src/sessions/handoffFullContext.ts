import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import type { ProviderId } from "../contracts.js";
import type { HostConfig, HostRow } from "../db.js";
import type { TurnLinkRecord } from "../db/turnLinks.js";
import { env } from "../env.js";
import { runRemoteAsync } from "../rpc/host-remote-exec.js";
import type { SourceSessionContext } from "./handoffDispatch.js";
import { stripHandoffEnvelope } from "./titleSanitize.js";
import type { TranscriptItem, TranscriptTurn } from "./types.js";

const execFileAsync = promisify(execFile);

export const MAX_FULL_CONTEXT_CHARS = 120_000;
export const MAX_GIT_DIFF_STAT_CHARS = 3_600;
export const MAX_RECENT_VERBATIM_TURNS = 24;
export const MAX_OUTLINE_SNIPPET_CHARS = 160;
const MAX_SINGLE_TOOL_ARG_CHARS = 80;

export interface HandoffTurnSegment {
  provider: ProviderId;
  sessionId?: string | null;
  title?: string | null;
  turns: readonly TranscriptTurn[];
}

export interface FullHandoffBriefInput {
  sourceProvider: ProviderId;
  sourceTitle?: string | null;
  recentTurns: readonly TranscriptTurn[];
  turnSegments?: readonly HandoffTurnSegment[];
  cwd?: string | null;
  userPrompt: string;
  gitDiffStat?: string | null;
  groupId?: string | null;
  archiveDataDir?: string | null;
}

export interface FullHandoffBriefResult {
  prompt: string;
  summary: string;
  gitDiffStat: string | null;
  archivePath: string | null;
}

export interface CollectGroupTurnSegmentsOptions {
  userId: string;
  host: HostRow;
  sourceSessionId: string;
  currentProvider: ProviderId;
  existingLinks: readonly TurnLinkRecord[];
  primarySourceContext: SourceSessionContext;
  readContext: (
    userId: string,
    host: HostRow,
    sessionId: string,
    provider: ProviderId,
  ) => Promise<SourceSessionContext>;
  afterSessionId?: string | null;
  excludeSessionId?: string | null;
  afterTimestampMs?: number | null;
}

export function providerDisplayName(provider: ProviderId): string {
  if (provider === "agy") return "AGY";
  if (provider === "claude-code") return "Claude Code";
  return "Codex";
}

export function clipHandoffText(raw: string, maxChars: number): string {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function normalizeText(raw: string): string {
  return raw.replace(/\r\n/g, "\n").trim();
}

function clipOneLine(raw: string, maxChars: number): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function extractTurnRoleText(turn: TranscriptTurn, kind: "user" | "assistant"): string {
  const parts: string[] = [];
  for (const item of turn.items ?? []) {
    if (item.tool || !item.text?.trim()) continue;
    const type = item.type.toLowerCase();
    if (kind === "user" && type.includes("user")) {
      const cleaned = stripHandoffEnvelope(item.text).trim();
      if (cleaned) parts.push(cleaned);
    }
    if (kind === "assistant" && (type.includes("agent") || type.includes("assistant"))) {
      parts.push(item.text.trim());
    }
  }
  return parts.join("\n").trim();
}

function summarizeToolTarget(item: TranscriptItem): string {
  const tool = item.tool;
  if (!tool) return "";
  if (tool.command?.trim()) return clipOneLine(tool.command, MAX_SINGLE_TOOL_ARG_CHARS);
  if (tool.arguments && typeof tool.arguments === "object") {
    const rec = tool.arguments as Record<string, unknown>;
    for (const key of ["path", "file_path", "filePath", "query", "url", "pattern", "command"]) {
      const val = rec[key];
      if (typeof val === "string" && val.trim()) {
        return clipOneLine(val, MAX_SINGLE_TOOL_ARG_CHARS);
      }
    }
  }
  if (tool.argumentsText?.trim()) {
    return clipOneLine(tool.argumentsText, MAX_SINGLE_TOOL_ARG_CHARS);
  }
  return "";
}

function extractToolSummaries(turn: TranscriptTurn): string[] {
  const summaries: string[] = [];
  for (const item of turn.items ?? []) {
    if (!item.tool) continue;
    const label = item.tool.name?.trim() || item.tool.type?.trim() || "tool";
    const target = summarizeToolTarget(item);
    const status = item.tool.status?.trim();
    const formatted = `${label}${target ? `(${target})` : ""}${status ? ` [${status}]` : ""}`;
    summaries.push(formatted);
  }
  return summaries;
}

function extractMediaNames(turn: TranscriptTurn): string[] {
  const names: string[] = [];
  for (const item of turn.items ?? []) {
    for (const media of item.media ?? []) {
      const ref = media.name?.trim() || media.path?.trim() || "attachment";
      names.push(`${media.kind}(${clipOneLine(ref, 64)})`);
    }
  }
  return names;
}

export function formatTurnForHandoff(
  turn: TranscriptTurn,
  index: number,
  options: { compact?: boolean } = {},
): { text: string; hasContent: boolean } {
  const userText = extractTurnRoleText(turn, "user");
  const assistantText = extractTurnRoleText(turn, "assistant");
  const tools = extractToolSummaries(turn);
  const media = extractMediaNames(turn);
  if (!userText && !assistantText && tools.length === 0 && media.length === 0) {
    return { text: "", hasContent: false };
  }

  if (options.compact) {
    const parts: string[] = [];
    if (userText) parts.push(`User: ${clipOneLine(userText, MAX_OUTLINE_SNIPPET_CHARS)}`);
    if (assistantText) parts.push(`Assistant: ${clipOneLine(assistantText, MAX_OUTLINE_SNIPPET_CHARS)}`);
    if (tools.length > 0) parts.push(`[tools: ${tools.slice(0, 6).join(", ")}]`);
    if (media.length > 0) parts.push(`[files: ${media.slice(0, 4).join(", ")}]`);
    return { text: `${index}. ${parts.join(" -> ")}`, hasContent: true };
  }

  const block: string[] = [];
  if (userText) block.push(`${index}. User: ${normalizeText(userText)}`);
  if (assistantText) {
    block.push(`${userText ? "   " : `${index}. `}Assistant: ${normalizeText(assistantText)}`);
  }
  if (tools.length > 0) {
    const prefix = userText || assistantText ? "   " : `${index}. `;
    block.push(`${prefix}Tools: ${tools.join("; ")}`);
  }
  if (media.length > 0) {
    const prefix = userText || assistantText || tools.length > 0 ? "   " : `${index}. `;
    block.push(`${prefix}Attachments: ${media.join(", ")}`);
  }
  return { text: block.join("\n"), hasContent: true };
}

export async function collectFullGitDiffStat(
  cwd: string | null | undefined,
  hostConfig?: HostConfig | null,
): Promise<string | null> {
  const dir = cwd?.trim();
  if (!dir) return null;

  const runGit = async (args: string[]): Promise<string> => {
    if (hostConfig?.kind === "ssh") {
      const res = await runRemoteAsync(hostConfig, ["git", "-C", dir, ...args], 5_000, 8);
      if (!res.ok) throw new Error(res.stderr || `git exited ${res.code ?? "error"}`);
      return res.stdout.trim();
    }
    const { stdout } = await execFileAsync("git", ["-C", dir, ...args], {
      timeout: 2_500,
      maxBuffer: 128 * 1024,
      windowsHide: true,
    });
    return stdout.trim();
  };

  if (hostConfig?.kind !== "ssh") {
    try {
      if (!fs.statSync(dir).isDirectory()) return null;
    } catch {
      return null;
    }
  }

  try {
    const inside = await runGit(["rev-parse", "--is-inside-work-tree"]);
    if (inside !== "true") return null;
    let stat = "";
    try {
      stat = await runGit(["diff", "--stat", "HEAD"]);
    } catch {
      stat = await runGit(["diff", "--stat"]);
    }
    if (!stat) {
      const status = await runGit(["status", "--short"]);
      if (status) stat = status.split(/\r?\n/).slice(0, 40).join("\n");
    }
    return stat ? clipHandoffText(stat, MAX_GIT_DIFF_STAT_CHARS) : null;
  } catch {
    return null;
  }
}

function syntheticSummaryTurn(summary: string | null): TranscriptTurn[] {
  const text = summary?.trim();
  if (!text) return [];
  return [
    {
      id: "handoff-fallback-summary",
      status: "completed",
      startedAt: null,
      completedAt: null,
      durationMs: null,
      items: [{ id: "handoff-fallback-item", type: "assistantMessage", text, media: [], raw: null }],
      error: null,
    },
  ];
}

export async function collectGroupTurnSegments(
  options: CollectGroupTurnSegmentsOptions,
): Promise<HandoffTurnSegment[]> {
  const {
    userId,
    host,
    sourceSessionId,
    currentProvider,
    existingLinks,
    primarySourceContext,
    readContext,
    afterSessionId,
    excludeSessionId,
    afterTimestampMs,
  } = options;

  const sameHostLinks = existingLinks.filter((link) => link.hostId === host.id);
  const rawAfterIdx = afterSessionId
    ? sameHostLinks.map((link) => link.sessionId).lastIndexOf(afterSessionId)
    : -1;
  const afterLink = rawAfterIdx >= 0 ? sameHostLinks[rawAfterIdx] ?? null : null;
  const cutoffMs =
    typeof afterTimestampMs === "number" && Number.isFinite(afterTimestampMs)
      ? afterTimestampMs
      : afterLink?.createdAt ?? null;
  const scopedLinks = rawAfterIdx >= 0 ? sameHostLinks.slice(rawAfterIdx + 1) : sameHostLinks;
  const filterIncrementalTurns = (turns: readonly TranscriptTurn[]): readonly TranscriptTurn[] => {
    if (cutoffMs == null) return turns;
    return turns.filter((turn) => {
      const ts = turn.completedAt ?? turn.startedAt;
      if (ts == null) return true;
      return ts >= cutoffMs;
    });
  };

  const ordered: Array<{
    sessionId: string;
    provider: ProviderId;
    title: string | null;
    handoffSummary: string | null;
  }> = [];
  const seen = new Set<string>();
  for (const link of scopedLinks) {
    if (excludeSessionId && link.sessionId === excludeSessionId) continue;
    if (seen.has(link.sessionId)) continue;
    seen.add(link.sessionId);
    ordered.push({
      sessionId: link.sessionId,
      provider: link.provider,
      title: link.title,
      handoffSummary: link.handoffSummary,
    });
  }
  if (!seen.has(sourceSessionId) && (!excludeSessionId || sourceSessionId !== excludeSessionId)) {
    ordered.push({
      sessionId: sourceSessionId,
      provider: currentProvider,
      title: primarySourceContext.title,
      handoffSummary: null,
    });
  }

  const segments: HandoffTurnSegment[] = [];
  for (const entry of ordered) {
    if (entry.sessionId === sourceSessionId) {
      segments.push({
        provider: entry.provider,
        sessionId: entry.sessionId,
        title: primarySourceContext.title ?? entry.title,
        turns: filterIncrementalTurns(primarySourceContext.turns),
      });
      continue;
    }
    try {
      const ctx = await readContext(userId, host, entry.sessionId, entry.provider);
      const turns = ctx.turns.length > 0 ? filterIncrementalTurns(ctx.turns) : syntheticSummaryTurn(entry.handoffSummary);
      segments.push({
        provider: entry.provider,
        sessionId: entry.sessionId,
        title: ctx.title ?? entry.title,
        turns,
      });
    } catch {
      segments.push({
        provider: entry.provider,
        sessionId: entry.sessionId,
        title: entry.title,
        turns: syntheticSummaryTurn(entry.handoffSummary),
      });
    }
  }
  return segments;
}

export function writeHandoffArchive(
  dataDir: string,
  archiveId: string,
  markdown: string,
): string | null {
  try {
    const dir = path.join(dataDir, "handoff-archives");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const safeId = archiveId.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 64) || "handoff";
    const filePath = path.join(dir, `${safeId}-${Date.now()}.md`);
    fs.writeFileSync(filePath, markdown, { encoding: "utf8", mode: 0o600 });
    return filePath;
  } catch {
    return null;
  }
}

interface NumberedFormattedTurn {
  segmentProvider: ProviderId;
  segmentIndex: number;
  turnNumber: number;
  fullText: string;
  compactText: string;
}

function buildNumberedTurns(segments: readonly HandoffTurnSegment[]): {
  items: NumberedFormattedTurn[];
  nonEmptySegmentCount: number;
} {
  const items: NumberedFormattedTurn[] = [];
  let turnNumber = 0;
  let nonEmptySegmentCount = 0;
  segments.forEach((segment, segIdx) => {
    let segmentHadTurns = false;
    for (const turn of segment.turns) {
      const nextNum = turnNumber + 1;
      const full = formatTurnForHandoff(turn, nextNum, { compact: false });
      if (!full.hasContent) continue;
      if (!segmentHadTurns) {
        segmentHadTurns = true;
        nonEmptySegmentCount += 1;
      }
      turnNumber = nextNum;
      const compact = formatTurnForHandoff(turn, nextNum, { compact: true });
      items.push({
        segmentProvider: segment.provider,
        segmentIndex: segIdx,
        turnNumber: nextNum,
        fullText: full.text,
        compactText: compact.text,
      });
    }
  });
  return { items, nonEmptySegmentCount };
}

function renderTurnList(
  entries: readonly NumberedFormattedTurn[],
  mode: "full" | "compact",
  showSegmentHeaders: boolean,
): string[] {
  const lines: string[] = [];
  let lastSegIdx = -1;
  let segmentLabelOrdinal = 0;
  for (const entry of entries) {
    if (showSegmentHeaders && entry.segmentIndex !== lastSegIdx) {
      lastSegIdx = entry.segmentIndex;
      segmentLabelOrdinal += 1;
      lines.push(`--- Segment ${segmentLabelOrdinal}: ${providerDisplayName(entry.segmentProvider)} ---`);
    }
    lines.push(mode === "full" ? entry.fullText : entry.compactText);
  }
  return lines;
}

export function buildFullHandoffBrief(input: FullHandoffBriefInput): FullHandoffBriefResult {
  const userPrompt = input.userPrompt.trim();
  const sourceLabel = providerDisplayName(input.sourceProvider);
  const title = input.sourceTitle?.trim() || "Untitled conversation";
  const cwd = input.cwd?.trim() || null;
  const diffStat = input.gitDiffStat?.trim()
    ? clipHandoffText(input.gitDiffStat.trim(), MAX_GIT_DIFF_STAT_CHARS)
    : null;

  const segments: readonly HandoffTurnSegment[] =
    input.turnSegments && input.turnSegments.length > 0
      ? input.turnSegments
      : [{ provider: input.sourceProvider, title, turns: input.recentTurns }];

  const { items, nonEmptySegmentCount } = buildNumberedTurns(segments);
  const totalTurns = items.length;
  const showSegmentHeaders = nonEmptySegmentCount > 1;
  const headerBase = [
    "[Cross-Agent Handoff Context]",
    `- Source Agent: ${sourceLabel}`,
    `- Conversation: ${title}`,
    ...(cwd ? [`- Workspace: ${cwd}`] : []),
  ];
  const diffSection = diffStat
    ? ["", "### Workspace Git Changes (`git diff --stat`)", "```", diffStat, "```"]
    : [];
  const footerSection = ["", "### Next Turn Instruction", userPrompt];

  const fullHistoryLines = renderTurnList(items, "full", showSegmentHeaders);
  const fullSections = [
    ...headerBase,
    ...(fullHistoryLines.length > 0
      ? ["", `### Recent Conversation Summary — Full History (${totalTurns} turn(s))`, ...fullHistoryLines]
      : []),
    ...diffSection,
    ...footerSection,
  ];
  const fullPrompt = fullSections.join("\n");

  let prompt = fullPrompt;
  let archivePath: string | null = null;
  if (fullPrompt.length > MAX_FULL_CONTEXT_CHARS) {
    const dataDir = input.archiveDataDir?.trim() || env.dataDir;
    const archiveId = input.groupId?.trim() || segments[0]?.sessionId?.trim() || title;
    archivePath = writeHandoffArchive(dataDir, archiveId, fullPrompt);

    const recentStart = Math.max(0, items.length - MAX_RECENT_VERBATIM_TURNS);
    const olderOutline = renderTurnList(items.slice(0, recentStart), "compact", showSegmentHeaders);
    const recentVerbatim = items.slice(recentStart);

    const archiveNote = archivePath
      ? [`- Unabridged Conversation Archive: ${archivePath} (${totalTurns} total turns preserved)`]
      : [];
    const fixedHeader = [...headerBase, ...archiveNote];
    const staticFooter = [...diffSection, ...footerSection].join("\n");

    let recentSlice = recentVerbatim;
    while (recentSlice.length > 1) {
      const candidateSections = [
        ...fixedHeader,
        ...(olderOutline.length > 0
          ? ["", `### Recent Conversation Summary — Earlier Turns Outline (${olderOutline.length})`, ...olderOutline]
          : []),
        "",
        `### Recent Conversation Summary — Full History (Last ${recentSlice.length} of ${totalTurns} turn(s))`,
        ...renderTurnList(recentSlice, "full", showSegmentHeaders),
        staticFooter,
      ].join("\n");
      if (candidateSections.length <= MAX_FULL_CONTEXT_CHARS) {
        prompt = candidateSections;
        break;
      }
      recentSlice = recentSlice.slice(Math.max(1, Math.floor(recentSlice.length / 2)));
      prompt = candidateSections;
    }

    if (prompt.length > MAX_FULL_CONTEXT_CHARS) {
      const budget = Math.max(600, MAX_FULL_CONTEXT_CHARS - staticFooter.length - 16);
      const boundedBody = [...fixedHeader, ...olderOutline].join("\n");
      const slicedBody =
        boundedBody.length <= budget
          ? boundedBody
          : `${boundedBody.slice(0, budget - 1).trimEnd()}…`;
      prompt = `${slicedBody}\n${staticFooter}`;
    }
  }

  const summary = clipHandoffText(
    [
      `Handoff from ${sourceLabel}`,
      totalTurns > 0 ? `${totalTurns} turn(s)` : null,
      diffStat ? "with git diff" : null,
      archivePath ? "with archive" : null,
      clipHandoffText(userPrompt.replace(/\s+/g, " "), 120),
    ]
      .filter(Boolean)
      .join(" · "),
    240,
  );

  return { prompt, summary, gitDiffStat: diffStat, archivePath };
}
