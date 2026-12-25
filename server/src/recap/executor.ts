import crypto from "node:crypto";
import { getHost, listHosts, listWorkspaces, type HostRow } from "../db.js";
import { insertMcpToken } from "../db/mcpTokens.js";
import { generateExternalMcpToken, revokeTokenForUser } from "../mcpServer/tokenStore.js";
import { createAndDispatchSession, type HandoffCreateAndSendParams, type HandoffDispatchResult } from "../sessions/handoffDispatch.js";
import { markRecapSelfSession } from "../sessions/provenance.js";
import { redactSensitiveText } from "../sessions/redaction.js";
import { createDefaultTranscriptReader, stripProviderPrefix } from "../sessions/transcriptReader.js";
import type { UnifiedTranscriptReader } from "../sessions/transcriptReaderTypes.js";
import { formatRecapSessionLink } from "./markdown.js";
import type {
  RecapCliProvider,
  RecapExecutorDescriptor,
  RecapMicroSummary,
  RecapModelCallUsage,
  RecapPeriodKind,
  RecapSettings,
} from "./store.js";
import {
  RecapDomainError,
  type CollectedRecapSession,
  type RecapHostCoverage,
  type RecapScopeConfig,
  type RecapSourceBreakdown,
  type RecapTimeWindow,
} from "./types.js";

export interface RecapMeetingDigest {
  id: string;
  title: string;
  segmentCount: number;
  summary: string;
  durationMs: number;
}

export interface RecapMicroSummaryInput {
  userId: string;
  periodKey: string;
  session: CollectedRecapSession;
  lastTurnDigest: string;
  settings: RecapSettings;
  onUsage?: (usage: RecapModelCallUsage) => void;
}

export interface RecapChildDigest {
  periodKind: RecapPeriodKind;
  periodKey: string;
  status: string;
  revision: number;
  totalItems: number;
  markdown: string;
}

export interface RecapSynthesisInput {
  userId: string;
  periodKind: RecapPeriodKind;
  periodKey: string;
  window: RecapTimeWindow;
  scope: RecapScopeConfig;
  hostCoverage: RecapHostCoverage[];
  breakdown: RecapSourceBreakdown;
  microSummaries: RecapMicroSummary[];
  meetings: RecapMeetingDigest[];
  childRecaps?: RecapChildDigest[];
  missingChildPeriods?: string[];
  promptTemplate: string;
  settings: RecapSettings;
  warnings: string[];
  onUsage?: (usage: RecapModelCallUsage) => void;
}

export interface RecapSynthesisResult {
  markdown: string;
  executor: RecapExecutorDescriptor;
  sessionId?: string | null;
  outcome: "succeeded" | "unknown";
  error?: string;
}

export interface RecapExecutor {
  summarizeSessionMicro(input: RecapMicroSummaryInput): Promise<RecapMicroSummary>;
  synthesizeRecap(input: RecapSynthesisInput): Promise<RecapSynthesisResult>;
}

export interface ScopedReadOnlyMcpToken {
  id: string;
  prefix: string;
  scopes: readonly ["hosts:read", "sessions:read"];
  expiresAt: number;
}

export interface CliAgentRecapExecutorDeps {
  getHost?: (userId: string, hostId: string) => HostRow | null;
  listHosts?: (userId: string) => HostRow[];
  listWorkspaces?: typeof listWorkspaces;
  dispatchSession?: (params: HandoffCreateAndSendParams) => Promise<HandoffDispatchResult>;
  reader?: UnifiedTranscriptReader;
  markSelfSession?: typeof markRecapSelfSession;
  mintReadOnlyMcpToken?: (userId: string, expiresAt: number) => ScopedReadOnlyMcpToken;
  revokeMcpToken?: (userId: string, tokenId: string) => void;
  pollIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const READ_ONLY_MCP_SCOPES = ["hosts:read", "sessions:read"] as const;
const MAX_SYNTHESIS_DIGEST_ITEMS = 80;

export function buildDeterministicMicroSummary(
  session: CollectedRecapSession,
  lastTurnDigest: string,
): RecapMicroSummary {
  const userPrompts: string[] = [];
  const assistantNotes: string[] = [];
  const toolNames = new Set<string>();
  const openLoops: string[] = [];

  for (const turn of session.turns) {
    for (const item of turn.items) {
      if (item.name) toolNames.add(redactSensitiveText(item.name, 48));
      const text = item.text ? redactSensitiveText(item.text, 240).replace(/\s+/g, " ").trim() : "";
      if (!text) continue;
      if (item.role === "user" && userPrompts.length < 2) {
        userPrompts.push(text);
      } else if (item.role === "assistant") {
        assistantNotes.push(text);
        if (/\b(todo|follow[- ]?up|next step|pending|blocked|remaining)\b/i.test(text) && openLoops.length < 2) {
          openLoops.push(text.slice(0, 140));
        }
      }
    }
  }

  const lastAssistant = assistantNotes.at(-1) ?? "";
  const firstUser = userPrompts[0] ?? "";
  const summaryParts = [
    firstUser ? `Ask: ${firstUser.slice(0, 160)}` : "",
    lastAssistant ? `Outcome: ${lastAssistant.slice(0, 200)}` : "",
    !firstUser && !lastAssistant && session.preview ? redactSensitiveText(session.preview, 200) : "",
  ].filter(Boolean);

  const keyActions = [
    ...assistantNotes.slice(-2).map((line) => line.slice(0, 140)),
    ...[...toolNames].slice(0, 4).map((name) => `tool:${name}`),
  ].slice(0, 5);

  const topics = [
    session.provider,
    ...(session.cwdLabel ? [session.cwdLabel] : []),
    ...[...toolNames].slice(0, 3),
  ].slice(0, 6);

  return {
    identityKey: session.identityKey,
    sessionId: session.sessionId,
    hostId: session.hostId,
    hostName: redactSensitiveText(session.hostName, 80),
    provider: session.provider,
    origin: session.origin,
    title: redactSensitiveText(session.title || session.sessionId, 160),
    turnCount: session.turnCount,
    lastTurnDigest,
    summary: redactSensitiveText(summaryParts.join(" | ") || session.title || "Session activity", 360),
    keyActions,
    topics,
    openLoops,
    cwdLabel: session.cwdLabel,
    timestampApproximate: session.timestampApproximate,
  };
}

export function buildRecapSynthesisPrompt(
  input: RecapSynthesisInput,
  mcpToken?: Pick<ScopedReadOnlyMcpToken, "prefix" | "scopes">,
): string {
  const hostLines = input.hostCoverage.map(
    (h) => `- ${redactSensitiveText(h.hostName, 64)} (${h.status}): ${h.sessionCount} sessions${h.reason ? ` [${h.reason}]` : ""}`,
  );
  const digestLines = input.microSummaries.slice(0, MAX_SYNTHESIS_DIGEST_ITEMS).map((m) => {
    const link = formatRecapSessionLink(m.title, m.identityKey);
    return [
      `- ${link} | host=${redactSensitiveText(m.hostName, 64)} | provider=${m.provider} | turns=${m.turnCount}${m.timestampApproximate ? " (approx)" : ""}`,
      `  summary: ${redactSensitiveText(m.summary, 320)}`,
      ...(m.openLoops.length > 0 ? [`  open_loops: ${m.openLoops.map((l) => redactSensitiveText(l, 120)).join("; ")}`] : []),
    ].join("\n");
  });
  const meetingLines = input.meetings.slice(0, 30).map(
    (m) => `- Meeting: ${redactSensitiveText(m.title, 120)} (${m.segmentCount} segments) — ${redactSensitiveText(m.summary, 240)}`,
  );
  const childRecapLines = (input.childRecaps ?? []).slice(0, 16).map((child) => {
    const excerpt = redactSensitiveText(child.markdown, 2000).trim();
    return [
      `### ${child.periodKind} ${child.periodKey} (status=${child.status}, rev=${child.revision}, items=${child.totalItems})`,
      excerpt || "(empty)",
    ].join("\n");
  });
  const missingChildLines = (input.missingChildPeriods ?? []).map((key) => `- ${key}`);

  const mcpHint = mcpToken
    ? [
        "Scoped read-only Sovrel MCP access is available during this run:",
        `- endpoint: /api/mcp/external (token prefix ${mcpToken.prefix}, scopes: ${mcpToken.scopes.join(", ")})`,
        "- read-only tools: sovrel_list_hosts, sovrel_list_sessions, sovrel_read_session",
        "- do NOT request writes or modify any files; produce Markdown only.",
      ].join("\n")
    : "Operate strictly read-only. Do not modify files or invoke write tools.";

  return [
    "You are generating a read-only Sovrel Recap document. Return ONLY the Markdown body (no YAML frontmatter, no recap region HTML comments).",
    mcpHint,
    "",
    "User prompt template:",
    redactSensitiveText(input.promptTemplate, 4000),
    "",
    `Period: ${input.periodKind} ${input.periodKey}`,
    `Window: ${input.window.windowStartIso} -> ${input.window.windowEndIso} (${input.window.timeZone}, cutover ${input.window.cutoverHour}:00)`,
    `Counts: cli=${input.breakdown.sovrelCli}, directModels=${input.breakdown.directModels}, meetings=${input.breakdown.meetings}, external=${input.breakdown.externalSessions}, excludedSelf=${input.breakdown.excludedRecapSelf}`,
    "",
    "Host coverage:",
    ...(hostLines.length > 0 ? hostLines : ["- none"]),
    "",
    "Session micro-summaries:",
    ...(digestLines.length > 0 ? digestLines : ["- none"]),
    ...(childRecapLines.length > 0
      ? ["", "Child recaps (pyramid rollup sources — do NOT re-read raw transcripts):", ...childRecapLines]
      : []),
    ...(missingChildLines.length > 0
      ? ["", "Missing child periods (disclose these gaps explicitly in the output):", ...missingChildLines]
      : []),
    ...(meetingLines.length > 0 ? ["", "Meeting digests:", ...meetingLines] : []),
    ...(input.warnings.length > 0 ? ["", "Warnings:", ...input.warnings.slice(0, 12).map((w) => `- ${redactSensitiveText(w, 200)}`)] : []),
  ].join("\n");
}

function defaultMintReadOnlyMcpToken(userId: string, expiresAt: number): ScopedReadOnlyMcpToken {
  const generated = generateExternalMcpToken();
  const id = crypto.randomUUID();
  insertMcpToken({
    id,
    userId,
    name: `recap-readonly-${id.slice(0, 8)}`,
    tokenPrefix: generated.prefix,
    tokenHash: generated.tokenHash,
    scopesJson: JSON.stringify(READ_ONLY_MCP_SCOPES),
    createdAt: Date.now(),
    expiresAt,
  });
  return { id, prefix: generated.prefix, scopes: READ_ONLY_MCP_SCOPES, expiresAt };
}

function defaultRevokeMcpToken(userId: string, tokenId: string): void {
  revokeTokenForUser(userId, tokenId, Date.now());
}

function extractLatestAssistantMarkdown(
  turns: ReadonlyArray<{ items: ReadonlyArray<{ role?: string; type: string; text?: string }> }>,
): string | null {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i];
    if (!turn) continue;
    for (let j = turn.items.length - 1; j >= 0; j -= 1) {
      const item = turn.items[j];
      if (item && item.role === "assistant" && typeof item.text === "string" && item.text.trim()) {
        return item.text.trim();
      }
    }
  }
  return null;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class CliAgentRecapExecutor implements RecapExecutor {
  private readonly getHostFn: (userId: string, hostId: string) => HostRow | null;
  private readonly listHostsFn: (userId: string) => HostRow[];
  private readonly listWorkspacesFn: typeof listWorkspaces;
  private readonly dispatchSessionFn: (params: HandoffCreateAndSendParams) => Promise<HandoffDispatchResult>;
  private readonly reader: UnifiedTranscriptReader;
  private readonly markSelfSessionFn: typeof markRecapSelfSession;
  private readonly mintTokenFn: (userId: string, expiresAt: number) => ScopedReadOnlyMcpToken;
  private readonly revokeTokenFn: (userId: string, tokenId: string) => void;
  private readonly pollIntervalMs: number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly nowFn: () => number;

  constructor(deps: CliAgentRecapExecutorDeps = {}) {
    this.getHostFn = deps.getHost ?? getHost;
    this.listHostsFn = deps.listHosts ?? listHosts;
    this.listWorkspacesFn = deps.listWorkspaces ?? listWorkspaces;
    this.dispatchSessionFn = deps.dispatchSession ?? createAndDispatchSession;
    this.reader = deps.reader ?? createDefaultTranscriptReader();
    this.markSelfSessionFn = deps.markSelfSession ?? markRecapSelfSession;
    this.mintTokenFn = deps.mintReadOnlyMcpToken ?? defaultMintReadOnlyMcpToken;
    this.revokeTokenFn = deps.revokeMcpToken ?? defaultRevokeMcpToken;
    this.pollIntervalMs = Math.max(10, deps.pollIntervalMs ?? 1_000);
    this.sleepFn = deps.sleep ?? defaultSleep;
    this.nowFn = deps.now ?? (() => Date.now());
  }

  async summarizeSessionMicro(input: RecapMicroSummaryInput): Promise<RecapMicroSummary> {
    return buildDeterministicMicroSummary(input.session, input.lastTurnDigest);
  }

  private resolveTargetHost(userId: string, settings: RecapSettings): HostRow {
    if (settings.cliHostId) {
      const explicit = this.getHostFn(userId, settings.cliHostId);
      if (!explicit) {
        throw new RecapDomainError("host_not_found", "Configured Recap CLI host was not found", 404);
      }
      return explicit;
    }
    const hosts = this.listHostsFn(userId).filter((h) => h.config.enabled !== false);
    const local = hosts.find((h) => h.config.kind === "local") ?? hosts[0];
    if (!local) {
      throw new RecapDomainError("host_not_found", "No enabled host is available for Recap CLI generation", 409);
    }
    return local;
  }

  async synthesizeRecap(input: RecapSynthesisInput): Promise<RecapSynthesisResult> {
    if (input.settings.executorKind === "direct-model") {
      throw new RecapDomainError(
        "executor_not_supported",
        "Direct model recap executor is not enabled in MVP; select cli-agent.",
        400,
      );
    }
    const host = this.resolveTargetHost(input.userId, input.settings);
    const provider: RecapCliProvider = input.settings.cliProvider;
    const timeoutMs = input.settings.timeoutMs;
    const deadline = this.nowFn() + timeoutMs;
    const executor: RecapExecutorDescriptor = {
      kind: "cli-agent",
      hostId: host.id,
      provider,
      model: input.settings.cliModel,
      effort: input.settings.cliEffort,
      readOnly: true,
      sessionId: null,
    };

    const workspace = this.listWorkspacesFn(input.userId).find((ws) => ws.hostId === host.id) ?? null;
    const tokenExpiresAt = this.nowFn() + Math.max(timeoutMs + 60_000, 120_000);
    let mintedToken: ScopedReadOnlyMcpToken | null = null;
    let dispatchedSessionId: string | null = null;

    try {
      mintedToken = this.mintTokenFn(input.userId, tokenExpiresAt);
      const prompt = buildRecapSynthesisPrompt(input, mintedToken);
      const dispatched = await this.dispatchSessionFn({
        userId: input.userId,
        host,
        provider,
        text: prompt,
        cwd: workspace?.cwd ?? null,
        model: input.settings.cliModel,
        effort: input.settings.cliEffort,
        permission: "readonly",
      });
      dispatchedSessionId = dispatched.sessionId;
      executor.sessionId = dispatchedSessionId;

      this.markSelfSessionFn({
        userId: input.userId,
        provider,
        hostId: host.id,
        nativeId: stripProviderPrefix(dispatchedSessionId, provider),
        at: this.nowFn(),
        metadata: { recapPeriodKey: input.periodKey, recapPeriodKind: input.periodKind },
      });

      while (this.nowFn() <= deadline) {
        const read = await this.reader.readSession(input.userId, {
          hostId: host.id,
          sessionId: dispatchedSessionId,
          provider,
          turns: 10,
          redact: true,
        });
        const assistantText = extractLatestAssistantMarkdown(read.turns);
        const terminal = /idle|completed|done|finished|ready/i.test(read.status || "");
        if (assistantText && (terminal || !/running|in.?progress|active/i.test(read.status || ""))) {
          return {
            markdown: redactSensitiveText(assistantText),
            executor,
            sessionId: dispatchedSessionId,
            outcome: "succeeded",
          };
        }
        if (this.nowFn() + this.pollIntervalMs > deadline) break;
        await this.sleepFn(this.pollIntervalMs);
      }

      return {
        markdown: "",
        executor,
        sessionId: dispatchedSessionId,
        outcome: "unknown",
        error: "CLI agent recap synthesis timed out before returning a final response; outcome unknown (not replayed).",
      };
    } catch (error) {
      const message = redactSensitiveText(error instanceof Error ? error.message : "Recap CLI executor failed", 300);
      if (dispatchedSessionId || /timed?\s*out|disconnect|offline|closed|abort/i.test(message)) {
        return {
          markdown: "",
          executor,
          sessionId: dispatchedSessionId,
          outcome: "unknown",
          error: message,
        };
      }
      throw new RecapDomainError("recap_executor_failed", message, 502);
    } finally {
      if (mintedToken) {
        try {
          this.revokeTokenFn(input.userId, mintedToken.id);
        } catch {
          /* best-effort revocation; short expiry still bounds lifetime */
        }
      }
    }
  }
}

export function createDefaultRecapExecutor(deps?: CliAgentRecapExecutorDeps): RecapExecutor {
  return new CliAgentRecapExecutor(deps);
}
