import { execFile } from "node:child_process";
import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

import type { ProviderId } from "../contracts.js";
import type { HostRow } from "../db.js";
import {
  appendTurnLink,
  findReusableProviderLink,
  isHandoffProvider,
  listTurnLinkGroup,
  type TurnLinkRecord,
} from "../db/turnLinks.js";
import {
  createAndDispatchSession,
  dispatchToExistingSession,
  HandoffError,
  isProviderSessionIdle,
  readSourceSessionContext,
  type HandoffCreateAndSendParams,
  type HandoffDispatchResult,
  type HandoffSendExistingParams,
  type SourceSessionContext,
} from "./handoffDispatch.js";
import { isPaseoSessionId } from "./localPaseoSessions.js";
import type { TranscriptTurn } from "./types.js";

export { HandoffError, type HandoffDispatchResult, type SourceSessionContext };

const execFileAsync = promisify(execFile);

const MAX_RECENT_TURNS = 6;
const MAX_USER_SNIPPET_CHARS = 480;
const MAX_ASSISTANT_SNIPPET_CHARS = 960;
const MAX_GIT_DIFF_STAT_CHARS = 1800;
const MAX_BRIEF_TOTAL_CHARS = 14_000;

export interface HandoffBriefInput {
  sourceProvider: ProviderId;
  sourceTitle?: string | null;
  recentTurns: readonly TranscriptTurn[];
  cwd?: string | null;
  userPrompt: string;
  gitDiffStat?: string | null;
}

export interface HandoffBriefResult {
  prompt: string;
  summary: string;
  gitDiffStat: string | null;
}

export interface HandoffDependencies {
  database?: DatabaseSync;
  collectGitDiffStat?: (cwd: string | null | undefined) => Promise<string | null>;
  readSourceContext?: (
    userId: string,
    host: HostRow,
    sessionId: string,
    provider: ProviderId,
  ) => Promise<SourceSessionContext>;
  isSessionIdle?: (
    userId: string,
    host: HostRow,
    provider: ProviderId,
    sessionId: string,
  ) => boolean;
  sendToExisting?: (params: HandoffSendExistingParams) => Promise<HandoffDispatchResult>;
  createAndSend?: (params: HandoffCreateAndSendParams) => Promise<HandoffDispatchResult>;
}

export interface ExecuteCrossAgentHandoffOptions {
  userId: string;
  host: HostRow;
  sourceSessionId: string;
  targetProvider: ProviderId;
  text: string;
  model?: string | null;
  effort?: string | null;
  mode?: string | null;
  permission?: string | null;
  cwd?: string | null;
  deps?: HandoffDependencies;
}

export interface ExecuteCrossAgentHandoffResult {
  ok: true;
  groupId: string | null;
  targetSessionId: string;
  targetProvider: ProviderId;
  reused: boolean;
  handedOff: boolean;
  turnId: string | null;
  handoffSummary: string | null;
  cwd: string | null;
  title: string | null;
  links: TurnLinkRecord[];
}

export function providerOfSessionId(sessionId: string): ProviderId {
  if (sessionId.startsWith("agy:")) return "agy";
  if (sessionId.startsWith("claude:")) return "claude-code";
  return "codex";
}

function providerDisplayName(provider: ProviderId): string {
  if (provider === "agy") return "AGY";
  if (provider === "claude-code") return "Claude Code";
  return "Codex";
}

function clipText(raw: string, maxChars: number): string {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function extractTurnRoleText(turn: TranscriptTurn, kind: "user" | "assistant"): string {
  const parts: string[] = [];
  for (const item of turn.items ?? []) {
    if (!item.text?.trim()) continue;
    const type = item.type.toLowerCase();
    if (kind === "user" && type.includes("user")) parts.push(item.text.trim());
    if (kind === "assistant" && (type.includes("agent") || type.includes("assistant"))) {
      parts.push(item.text.trim());
    }
  }
  return parts.join("\n").trim();
}

export async function collectLightweightGitDiffStat(
  cwd: string | null | undefined,
): Promise<string | null> {
  const dir = cwd?.trim();
  if (!dir) return null;
  try {
    if (!fs.statSync(dir).isDirectory()) return null;
  } catch {
    return null;
  }
  const runGit = async (args: string[]): Promise<string> => {
    const { stdout } = await execFileAsync("git", ["-C", dir, ...args], {
      timeout: 2_500,
      maxBuffer: 64 * 1024,
      windowsHide: true,
    });
    return stdout.trim();
  };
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
      if (status) stat = status.split(/\r?\n/).slice(0, 20).join("\n");
    }
    return stat ? clipText(stat, MAX_GIT_DIFF_STAT_CHARS) : null;
  } catch {
    return null;
  }
}

export function buildHandoffBrief(input: HandoffBriefInput): HandoffBriefResult {
  const userPrompt = input.userPrompt.trim();
  const sourceLabel = providerDisplayName(input.sourceProvider);
  const title = input.sourceTitle?.trim() || "Untitled conversation";
  const cwd = input.cwd?.trim() || null;
  const diffStat = input.gitDiffStat?.trim()
    ? clipText(input.gitDiffStat.trim(), MAX_GIT_DIFF_STAT_CHARS)
    : null;

  const turnLines: string[] = [];
  let idx = 0;
  for (const turn of input.recentTurns.slice(-MAX_RECENT_TURNS)) {
    const userText = extractTurnRoleText(turn, "user");
    const assistantText = extractTurnRoleText(turn, "assistant");
    if (!userText && !assistantText) continue;
    idx += 1;
    const block: string[] = [];
    if (userText) block.push(`${idx}. User: ${clipText(userText, MAX_USER_SNIPPET_CHARS)}`);
    if (assistantText) {
      block.push(
        `${userText ? "   " : `${idx}. `}Assistant: ${clipText(assistantText, MAX_ASSISTANT_SNIPPET_CHARS)}`,
      );
    }
    turnLines.push(block.join("\n"));
  }

  const sections: string[] = [
    "[Cross-Agent Handoff Context]",
    `- Source Agent: ${sourceLabel}`,
    `- Conversation: ${title}`,
    ...(cwd ? [`- Workspace: ${cwd}`] : []),
  ];
  if (turnLines.length > 0) {
    sections.push("", "### Recent Conversation Summary", ...turnLines);
  }
  if (diffStat) {
    sections.push("", "### Workspace Git Changes (`git diff --stat`)", "```", diffStat, "```");
  }
  sections.push("", "### Next Turn Instruction", userPrompt);

  let prompt = sections.join("\n");
  if (prompt.length > MAX_BRIEF_TOTAL_CHARS) {
    const footer = `\n\n### Next Turn Instruction\n${userPrompt}`;
    const budget = Math.max(400, MAX_BRIEF_TOTAL_CHARS - footer.length);
    prompt = `${clipText(prompt.slice(0, budget), budget)}${footer}`;
  }

  const summary = clipText(
    [
      `Handoff from ${sourceLabel}`,
      idx > 0 ? `${idx} recent turn(s)` : null,
      diffStat ? "with git diff" : null,
      clipText(userPrompt.replace(/\s+/g, " "), 120),
    ]
      .filter(Boolean)
      .join(" · "),
    240,
  );
  return { prompt, summary, gitDiffStat: diffStat };
}

export async function executeCrossAgentHandoff(
  options: ExecuteCrossAgentHandoffOptions,
): Promise<ExecuteCrossAgentHandoffResult> {
  const { userId, host, sourceSessionId, targetProvider, deps = {} } = options;
  const trimmedText = options.text.trim();
  if (!trimmedText) throw new HandoffError("message is empty", 400, "validation_failed");
  if (!isHandoffProvider(targetProvider)) {
    throw new HandoffError("targetProvider must be 'codex', 'agy', or 'claude-code'", 400, "validation_failed");
  }
  if (isPaseoSessionId(sourceSessionId)) {
    throw new HandoffError("Paseo sessions are read-only mirrors", 409, "conflict");
  }

  const currentProvider = providerOfSessionId(sourceSessionId);
  const sendExisting = deps.sendToExisting ?? dispatchToExistingSession;
  const createAndSend = deps.createAndSend ?? createAndDispatchSession;
  const existingGroup = listTurnLinkGroup(userId, host.id, sourceSessionId, deps.database);

  if (targetProvider === currentProvider) {
    const dispatch = await sendExisting({
      userId, host, provider: currentProvider, sessionId: sourceSessionId,
      text: trimmedText, cwd: options.cwd?.trim() || null,
      model: options.model ?? null, effort: options.effort ?? null,
      mode: options.mode ?? null, permission: options.permission ?? null,
    });
    return {
      ok: true,
      groupId: existingGroup.groupId,
      targetSessionId: dispatch.sessionId,
      targetProvider,
      reused: true,
      handedOff: false,
      turnId: dispatch.turnId,
      handoffSummary: null,
      cwd: options.cwd?.trim() || null,
      title: dispatch.title ?? null,
      links: existingGroup.links,
    };
  }

  const readContext = deps.readSourceContext ?? readSourceSessionContext;
  const sourceContext = await readContext(userId, host, sourceSessionId, currentProvider);
  const effectiveCwd = options.cwd?.trim() || sourceContext.cwd || null;
  const gitDiffStat = await (deps.collectGitDiffStat ?? collectLightweightGitDiffStat)(effectiveCwd);
  const brief = buildHandoffBrief({
    sourceProvider: currentProvider,
    sourceTitle: sourceContext.title,
    recentTurns: sourceContext.turns,
    cwd: effectiveCwd,
    userPrompt: trimmedText,
    gitDiffStat,
  });

  const reusable = existingGroup.groupId
    ? findReusableProviderLink(
        existingGroup.links,
        host.id,
        targetProvider,
        effectiveCwd,
        existingGroup.groupId,
      )
    : null;
  const isIdle = deps.isSessionIdle ?? isProviderSessionIdle;
  const canReuse = Boolean(
    reusable &&
      reusable.sessionId !== sourceSessionId &&
      isIdle(userId, host, targetProvider, reusable.sessionId),
  );

  const dispatch =
    canReuse && reusable
      ? await sendExisting({
          userId, host, provider: targetProvider, sessionId: reusable.sessionId,
          text: brief.prompt, cwd: effectiveCwd,
          model: options.model ?? null, effort: options.effort ?? null,
          mode: options.mode ?? null, permission: options.permission ?? null,
        })
      : await createAndSend({
          userId, host, provider: targetProvider, text: brief.prompt, cwd: effectiveCwd,
          model: options.model ?? null, effort: options.effort ?? null,
          mode: options.mode ?? null, permission: options.permission ?? null,
        });

  const targetSessionId = dispatch.sessionId?.trim();
  if (!targetSessionId) {
    throw new HandoffError("Target agent did not return a valid session ID", 502, "upstream_failed");
  }
  const targetTitle =
    dispatch.title ?? (canReuse ? reusable?.title : null) ?? sourceContext.title ?? clipText(trimmedText, 80);

  const persisted = appendTurnLink(
    {
      userId,
      hostId: host.id,
      groupId: existingGroup.groupId,
      provider: targetProvider,
      sessionId: targetSessionId,
      cwd: effectiveCwd,
      title: targetTitle,
      handoffSummary: brief.summary,
      source: {
        provider: currentProvider,
        sessionId: sourceSessionId,
        cwd: effectiveCwd,
        title: sourceContext.title,
      },
    },
    deps.database,
  );

  return {
    ok: true,
    groupId: persisted.groupId,
    targetSessionId,
    targetProvider,
    reused: canReuse,
    handedOff: true,
    turnId: dispatch.turnId,
    handoffSummary: brief.summary,
    cwd: effectiveCwd,
    title: targetTitle,
    links: persisted.links,
  };
}
