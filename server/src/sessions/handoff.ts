import type { DatabaseSync } from "node:sqlite";

import type { ProviderId } from "../contracts.js";
import type { HostConfig, HostRow } from "../db.js";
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
import {
  buildFullHandoffBrief,
  clipHandoffText,
  collectFullGitDiffStat,
  collectGroupTurnSegments,
  type HandoffTurnSegment,
} from "./handoffFullContext.js";
import { resolveOutboundMentionContext } from "../mentions/injectWorkspaceMentions.js";
import { isPaseoSessionId } from "./localPaseoSessions.js";
import type { TranscriptTurn } from "./types.js";

export { HandoffError, type HandoffDispatchResult, type SourceSessionContext };

export interface HandoffBriefInput {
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

export interface HandoffBriefResult {
  prompt: string;
  summary: string;
  gitDiffStat: string | null;
  archivePath?: string | null;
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
  context?: Record<string, unknown>;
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

export async function collectLightweightGitDiffStat(
  cwd: string | null | undefined,
  hostConfig?: HostConfig | null,
): Promise<string | null> {
  return collectFullGitDiffStat(cwd, hostConfig);
}

export function buildHandoffBrief(input: HandoffBriefInput): HandoffBriefResult {
  return buildFullHandoffBrief(input);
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
  const mentionCtx = await resolveOutboundMentionContext({
    userId,
    host,
    cwd: effectiveCwd,
    body: options.context ? { context: options.context, text: trimmedText } : { text: trimmedText },
    userText: trimmedText,
  });
  const effectivePrompt = mentionCtx.textWithContext;
  const gitDiffStat = deps.collectGitDiffStat
    ? await deps.collectGitDiffStat(effectiveCwd)
    : await collectFullGitDiffStat(effectiveCwd, host.config);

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

  const turnSegments = await collectGroupTurnSegments({
    userId,
    host,
    sourceSessionId,
    currentProvider,
    existingLinks: existingGroup.links,
    primarySourceContext: sourceContext,
    readContext,
    afterSessionId: canReuse && reusable ? reusable.sessionId : null,
    excludeSessionId: canReuse && reusable ? reusable.sessionId : null,
    afterTimestampMs: canReuse && reusable ? reusable.createdAt : null,
  });

  const brief = buildHandoffBrief({
    sourceProvider: currentProvider,
    sourceTitle: sourceContext.title,
    recentTurns: sourceContext.turns,
    turnSegments,
    cwd: effectiveCwd,
    userPrompt: effectivePrompt,
    gitDiffStat,
    groupId: existingGroup.groupId,
  });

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
    dispatch.title ?? (canReuse ? reusable?.title : null) ?? sourceContext.title ?? clipHandoffText(trimmedText, 80);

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
