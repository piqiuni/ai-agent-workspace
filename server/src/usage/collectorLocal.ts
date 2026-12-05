import fs from "node:fs";
import path from "node:path";
import { extractClaudeUsageFromText } from "../claude/usage.js";
import {
  localClaudeHome,
  MAX_CANDIDATES,
  MAX_PROJECT_ENTRIES,
  MAX_SCAN_ENTRIES,
  projectsPath,
} from "../claude/shared.js";
import { db, parseJsonSafe } from "../db/core.js";
import type { HostRow } from "../db/hosts.js";
import { listAcpSessionsForHost, type AcpSessionState } from "../providers/acp/sessionStore.js";
import { workspaceLabelFromPath } from "./pricing.js";
import {
  collectLocalCodexUsage,
  findLocalCodexLiveDetail,
  parseCodexRolloutUsageText,
  PARSER_VERSION,
  resolveLocalCodexHome,
  type ParsedCodexRolloutUsage,
} from "./collectorCodex.js";
import {
  collectLocalAgyUsage,
  findLocalAgyLiveDetail,
  parseAgyTranscriptText,
  resolveLocalAgyBrainDir,
  type ParsedAgyTranscriptUsage,
} from "./collectorAgy.js";
import type {
  HostCollectionResult,
  UsageCursorMap,
  UsageLedgerUpsert,
  UsageQuotaUpsert,
} from "./types.js";

export {
  collectLocalAgyUsage,
  collectLocalCodexUsage,
  findLocalAgyLiveDetail,
  parseAgyTranscriptText,
  parseCodexRolloutUsageText,
  PARSER_VERSION,
  resolveLocalAgyBrainDir,
  resolveLocalCodexHome,
  type ParsedAgyTranscriptUsage,
  type ParsedCodexRolloutUsage,
};

const MAX_CLAUDE_USAGE_BYTES = 16 * 1024 * 1024;

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonNegInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.round(value);
}

function nonEmptyStr(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 100_000_000_000 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
}

function readBoundedFileText(filePath: string, size: number, maxBytes: number): string {
  const fd = fs.openSync(filePath, "r");
  try {
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    const read = fs.readSync(fd, buffer, 0, length, Math.max(0, size - length));
    let text = buffer.subarray(0, read).toString("utf8");
    if (size > length) {
      const firstNewline = text.indexOf("\n");
      if (firstNewline >= 0) text = text.slice(firstNewline + 1);
    }
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

function extractClaudeObservedModels(text: string, primaryModel: string | null): string[] {
  const seen = new Set<string>();
  const add = (val: unknown): void => {
    if (typeof val !== "string") return;
    const s = val.trim();
    if (!s || ["unknown", "null", "none"].includes(s.toLowerCase())) return;
    seen.add(s);
  };
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes('"model"')) continue;
    try {
      const entry = JSON.parse(line) as Record<string, unknown>;
      const msg = recordOf(entry.message);
      add(msg?.model ?? entry.model);
    } catch {
      continue;
    }
  }
  if (primaryModel) add(primaryModel);
  return [...seen];
}

export function collectLocalClaudeUsage(
  host: HostRow,
  cursors: UsageCursorMap,
): HostCollectionResult {
  const home = localClaudeHome(host.config.claudeHome || "~/.claude");
  const root = projectsPath(home);
  const sessions: UsageLedgerUpsert[] = [];
  let skippedUnchanged = 0;

  let projects: fs.Dir;
  try {
    projects = fs.opendirSync(root);
  } catch {
    return { sessions: [], quotas: [], skippedUnchanged: 0, warnings: [] };
  }

  let projectEntries = 0;
  let scannedEntries = 0;
  let candidates = 0;
  try {
    while (
      projectEntries < MAX_PROJECT_ENTRIES &&
      scannedEntries < MAX_SCAN_ENTRIES &&
      candidates < MAX_CANDIDATES
    ) {
      const project = projects.readSync();
      if (!project) break;
      projectEntries += 1;
      if (project.isSymbolicLink() || !project.isDirectory()) continue;

      let files: fs.Dir;
      try {
        files = fs.opendirSync(path.join(root, project.name));
      } catch {
        continue;
      }
      try {
        while (scannedEntries < MAX_SCAN_ENTRIES && candidates < MAX_CANDIDATES) {
          const entry = files.readSync();
          if (!entry) break;
          scannedEntries += 1;
          if (
            entry.isSymbolicLink() ||
            !entry.isFile() ||
            !entry.name.toLowerCase().endsWith(".jsonl")
          ) {
            continue;
          }
          const nativeId = entry.name.slice(0, -".jsonl".length);
          if (!nativeId) continue;
          candidates += 1;
          const sessionId = `claude:${nativeId}`;
          const absolute = path.join(root, project.name, entry.name);
          let stat: fs.Stats;
          try {
            stat = fs.lstatSync(absolute);
            if (stat.isSymbolicLink() || !stat.isFile()) continue;
          } catch {
            continue;
          }
          const mtimeMs = Math.round(stat.mtimeMs);
          const cursor = cursors[sessionId];
          if (cursor && cursor[0] === mtimeMs && cursor[1] === stat.size) {
            skippedUnchanged += 1;
            continue;
          }
          try {
            const text = readBoundedFileText(absolute, stat.size, MAX_CLAUDE_USAGE_BYTES);
            const extracted = extractClaudeUsageFromText(text);
            if (extracted.totalTokens <= 0 && !extracted.usage) continue;
            const models = extractClaudeObservedModels(text, extracted.model);
            sessions.push({
              hostId: host.id,
              provider: "claude-code",
              sessionId,
              hostName: host.config.name,
              workspacePath: workspaceLabelFromPath(extracted.cwd),
              title: extracted.title || "Claude Code session",
              model: extracted.model ?? models[models.length - 1] ?? null,
              models,
              parserVersion: PARSER_VERSION,
              turnCount: extracted.turnCount,
              inputTokens: extracted.inputTokens,
              cachedInputTokens: extracted.cachedInputTokens,
              cacheWriteTokens: extracted.cacheWriteTokens,
              outputTokens: extracted.outputTokens,
              reasoningTokens: 0,
              totalTokens: extracted.totalTokens,
              nativeCostUsd: null,
              startedAt: extracted.startedAt,
              lastActivityAt: extracted.lastActivityAt ?? mtimeMs,
              sourceMtimeMs: mtimeMs,
              sourceSize: stat.size,
            });
          } catch {
            continue;
          }
        }
      } finally {
        files.closeSync();
      }
    }
  } finally {
    projects.closeSync();
  }

  return { sessions, quotas: [], skippedUnchanged, warnings: [] };
}

function modelFromAcpState(state: AcpSessionState): string | null {
  for (const option of state.configOptions) {
    if (
      (option.category === "model" || option.id === "model") &&
      typeof option.currentValue === "string" &&
      option.currentValue.trim()
    ) {
      return option.currentValue.trim();
    }
  }
  return null;
}

export function collectAcpUsageForHost(
  userId: string,
  host: HostRow,
  acpSessions?: AcpSessionState[],
): UsageLedgerUpsert[] {
  const list = acpSessions ?? listAcpSessionsForHost(userId, host.id);
  const upserts: UsageLedgerUpsert[] = [];
  for (const state of list) {
    if (!state.usage) continue;
    const cost = state.usage.cost;
    const nativeCostUsd =
      cost &&
      typeof cost.currency === "string" &&
      cost.currency.toUpperCase() === "USD" &&
      typeof cost.amount === "number" &&
      Number.isFinite(cost.amount) &&
      cost.amount >= 0
        ? cost.amount
        : null;
    const usedTokens = nonNegInt(state.usage.used) ?? 0;
    if (nativeCostUsd === null && usedTokens <= 0) continue;

    const acpModel = modelFromAcpState(state);
    upserts.push({
      hostId: host.id,
      provider: "agy",
      sessionId: state.canonicalId,
      hostName: host.config.name,
      workspacePath: workspaceLabelFromPath(state.cwd),
      title: state.title || "AGY session",
      model: acpModel,
      models: acpModel ? [acpModel] : [],
      parserVersion: PARSER_VERSION,
      turnCount: Math.max(state.turns.length, 1),
      inputTokens: usedTokens,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalTokens: usedTokens,
      nativeCostUsd,
      startedAt: state.createdAt,
      lastActivityAt: Math.max(state.updatedAt, state.usage.updatedAt),
      sourceMtimeMs: state.usage.updatedAt,
      sourceSize: usedTokens,
    });
  }
  return upserts;
}

/**
 * ADR 0028 §2.3: Collect delegation usage from SQLite `delegation_review_controllers`
 * and `delegation_runtime_runs`, preventing double counting against already-scanned
 * Codex/Claude/ACP sessions.
 */
export function collectDelegationUsage(
  userId: string,
  hostsById: Map<string, HostRow>,
  knownProviderSessionIds: Set<string>,
): UsageLedgerUpsert[] {
  const upserts: UsageLedgerUpsert[] = [];
  const defaultHost =
    [...hostsById.values()].find((h) => h.config.kind === "local") ?? [...hostsById.values()][0];
  const defaultHostId = defaultHost?.id ?? "local";
  const defaultHostName = defaultHost?.config.name ?? "Local";
  const coveredExecutionIds = new Set<string>();

  const controllerRows = db
    .prepare(
      `SELECT c.review_id, c.tokens_used, c.completed_rounds, c.current_round,
              c.active_execution_ids_json, c.started_at, c.updated_at, c.created_at,
              r.plan_ids, r.aggregation_agent_name
       FROM delegation_review_controllers c
       LEFT JOIN delegation_reviews r ON r.id = c.review_id AND r.user_id = c.user_id
       WHERE c.user_id = ?`,
    )
    .all(userId) as Array<Record<string, unknown>>;

  for (const row of controllerRows) {
    const tokensUsed = nonNegInt(row.tokens_used) ?? 0;
    const activeIds = parseJsonSafe<unknown[]>(row.active_execution_ids_json);
    if (Array.isArray(activeIds)) {
      for (const id of activeIds) {
        if (typeof id === "string" && id) coveredExecutionIds.add(id);
      }
    }
    if (tokensUsed <= 0) continue;

    let hostId = defaultHostId;
    let hostName = defaultHostName;
    const planIds = parseJsonSafe<unknown[]>(row.plan_ids);
    const firstPlanId = Array.isArray(planIds) && typeof planIds[0] === "string" ? planIds[0] : null;
    if (firstPlanId) {
      const planRow = db
        .prepare("SELECT target_host_id FROM delegations WHERE user_id = ? AND id = ?")
        .get(userId, firstPlanId) as { target_host_id?: string } | undefined;
      if (planRow?.target_host_id) {
        hostId = String(planRow.target_host_id);
        hostName = hostsById.get(hostId)?.config.name ?? hostId;
      }
    }
    const reviewId = String(row.review_id);
    const updatedAt = parseTimestampMs(row.updated_at) ?? parseTimestampMs(row.created_at) ?? Date.now();
    upserts.push({
      hostId,
      provider: "delegation",
      sessionId: `delegation:${reviewId}`,
      hostName,
      workspacePath: null,
      title: row.aggregation_agent_name
        ? `Delegation review (${String(row.aggregation_agent_name)})`
        : `Delegation review ${reviewId.slice(0, 8)}`,
      model: null,
      turnCount: Math.max(nonNegInt(row.completed_rounds) ?? 0, nonNegInt(row.current_round) ?? 0, 1),
      inputTokens: tokensUsed,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalTokens: tokensUsed,
      nativeCostUsd: null,
      startedAt: parseTimestampMs(row.started_at) ?? parseTimestampMs(row.created_at),
      lastActivityAt: updatedAt,
      sourceMtimeMs: updatedAt,
      sourceSize: tokensUsed,
    });
  }

  const runtimeRows = db
    .prepare(
      `SELECT execution_id, delegation_id, host_id, native_run_id,
              result_json, started_at, ended_at, updated_at, created_at
       FROM delegation_runtime_runs
       WHERE user_id = ? AND result_json IS NOT NULL`,
    )
    .all(userId) as Array<Record<string, unknown>>;

  for (const row of runtimeRows) {
    const executionId = String(row.execution_id);
    if (coveredExecutionIds.has(executionId)) continue;
    const nativeRunId = row.native_run_id == null ? null : String(row.native_run_id);
    if (nativeRunId && knownProviderSessionIds.has(nativeRunId)) continue;

    const result = parseJsonSafe<Record<string, unknown>>(row.result_json);
    if (!result || typeof result !== "object") continue;
    const usageObj = recordOf(result.usage);
    const inputTokens = nonNegInt(usageObj?.inputTokens ?? usageObj?.input_tokens) ?? 0;
    const cachedInputTokens =
      nonNegInt(usageObj?.cachedInputTokens ?? usageObj?.cached_input_tokens) ?? 0;
    const cacheWriteTokens =
      nonNegInt(usageObj?.cacheWriteTokens ?? usageObj?.cache_write_tokens) ?? 0;
    const outputTokens = nonNegInt(usageObj?.outputTokens ?? usageObj?.output_tokens) ?? 0;
    const reasoningTokens =
      nonNegInt(usageObj?.reasoningTokens ?? usageObj?.reasoning_tokens) ?? 0;
    const directTokens =
      nonNegInt(
        result.tokensUsed ?? result.tokens_used ?? usageObj?.totalTokens ?? usageObj?.total_tokens,
      ) ?? 0;
    const totalTokens = Math.max(directTokens, inputTokens + outputTokens);
    if (totalTokens <= 0) continue;

    const hostId = String(row.host_id || defaultHostId);
    const hostName = hostsById.get(hostId)?.config.name ?? hostId;
    const updatedAt =
      parseTimestampMs(row.ended_at) ??
      parseTimestampMs(row.updated_at) ??
      parseTimestampMs(row.created_at) ??
      Date.now();
    upserts.push({
      hostId,
      provider: "delegation",
      sessionId: `delegation:${executionId}`,
      hostName,
      workspacePath: null,
      title: `Delegation run ${executionId.slice(0, 8)}`,
      model: nonEmptyStr(result.model ?? usageObj?.model),
      turnCount: 1,
      inputTokens: inputTokens > 0 ? inputTokens : totalTokens,
      cachedInputTokens,
      cacheWriteTokens,
      outputTokens,
      reasoningTokens,
      totalTokens,
      nativeCostUsd: null,
      startedAt: parseTimestampMs(row.started_at) ?? parseTimestampMs(row.created_at),
      lastActivityAt: updatedAt,
      sourceMtimeMs: updatedAt,
      sourceSize: totalTokens,
    });
  }

  return upserts;
}

export function findLocalSessionLiveDetail(
  host: HostRow,
  provider: "codex" | "claude-code" | "agy",
  sessionId: string,
): {
  upsert: UsageLedgerUpsert;
  quota?: UsageQuotaUpsert;
  contextWindow: { used: number | null; peakUsed: number | null; size: number | null } | null;
} | null {
  if (provider === "codex") {
    return findLocalCodexLiveDetail(host, sessionId);
  }
  if (provider === "agy") {
    return findLocalAgyLiveDetail(host, sessionId);
  }

  const nativeId = sessionId.startsWith("claude:") ? sessionId.slice("claude:".length) : sessionId;
  const home = localClaudeHome(host.config.claudeHome || "~/.claude");
  const root = projectsPath(home);
  let projects: fs.Dir;
  try {
    projects = fs.opendirSync(root);
  } catch {
    return null;
  }
  try {
    let projectEntries = 0;
    while (projectEntries < MAX_PROJECT_ENTRIES) {
      const project = projects.readSync();
      if (!project) break;
      projectEntries += 1;
      if (project.isSymbolicLink() || !project.isDirectory()) continue;
      const candidate = path.join(root, project.name, `${nativeId}.jsonl`);
      try {
        const stat = fs.lstatSync(candidate);
        if (stat.isSymbolicLink() || !stat.isFile()) continue;
        const mtimeMs = Math.round(stat.mtimeMs);
        const text = readBoundedFileText(candidate, stat.size, MAX_CLAUDE_USAGE_BYTES);
        const extracted = extractClaudeUsageFromText(text);
        if (extracted.totalTokens <= 0 && !extracted.usage) return null;
        const models = extractClaudeObservedModels(text, extracted.model);
        return {
          upsert: {
            hostId: host.id,
            provider: "claude-code",
            sessionId: `claude:${nativeId}`,
            hostName: host.config.name,
            workspacePath: workspaceLabelFromPath(extracted.cwd),
            title: extracted.title || "Claude Code session",
            model: extracted.model ?? models[models.length - 1] ?? null,
            models,
            parserVersion: PARSER_VERSION,
            turnCount: extracted.turnCount,
            inputTokens: extracted.inputTokens,
            cachedInputTokens: extracted.cachedInputTokens,
            cacheWriteTokens: extracted.cacheWriteTokens,
            outputTokens: extracted.outputTokens,
            reasoningTokens: 0,
            totalTokens: extracted.totalTokens,
            nativeCostUsd: null,
            startedAt: extracted.startedAt,
            lastActivityAt: extracted.lastActivityAt ?? mtimeMs,
            sourceMtimeMs: mtimeMs,
            sourceSize: stat.size,
          },
          contextWindow: extracted.usage
            ? {
                used: extracted.usage.used,
                peakUsed: extracted.usage.peakUsed ?? null,
                size: extracted.usage.size,
              }
            : null,
        };
      } catch {
        continue;
      }
    }
  } finally {
    projects.closeSync();
  }
  return null;
}
