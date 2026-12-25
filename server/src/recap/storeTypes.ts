import { validateMonthKey, validateWeekKey, validateYearKey } from "./rollupPeriods.js";
import { validateCutoverHour, validateDateKey, validateTimeZone } from "./timeWindow.js";
import {
  DEFAULT_RECAP_SCOPE,
  normalizeRecapScope,
  RecapDomainError,
  type RecapHostCoverage,
  type RecapScopeConfig,
  type RecapSourceBreakdown,
} from "./types.js";

export type RecapPeriodKind = "daily" | "weekly" | "monthly" | "yearly" | "custom";
export type RecapExecutorKind = "cli-agent" | "direct-model";
export type RecapCliProvider = "codex" | "claude-code" | "agy";
export type RecapDocumentStatus = "ready" | "partial" | "empty";
export type RecapRunStatus = "running" | "succeeded" | "partial" | "failed" | "unknown";

export const VALID_PERIOD_KINDS = new Set<RecapPeriodKind>(["daily", "weekly", "monthly", "yearly", "custom"]);
export const VALID_CLI_PROVIDERS = new Set<RecapCliProvider>(["codex", "claude-code", "agy"]);
export const DEFAULT_RECAP_TIMEOUT_MS = 120_000;
export const MIN_RECAP_TIMEOUT_MS = 5_000;
export const MAX_RECAP_TIMEOUT_MS = 600_000;
export const MAX_PROMPT_TEMPLATE_CHARS = 8_000;
export const MAX_NOTES_MARKDOWN_CHARS = 64_000;

export const DEFAULT_RECAP_PROMPT_TEMPLATE = [
  "Write a concise, grounded daily engineering recap in Markdown.",
  "Include sections: Summary, Key Accomplishments, Decisions & Open Loops, and Follow-ups.",
  "Cite source sessions using their exact sovrel://session/<identityKey> links.",
  "Only report facts present in the provided session digests, meeting digests, or read-only MCP lookups.",
].join("\n");

export interface RecapDirectModelSettings {
  endpointId: string | null;
  microEndpointId?: string | null;
  microModel: string | null;
  synthesisEndpointId?: string | null;
  synthesisModel: string | null;
}

export interface RecapModelCallUsage {
  stage: "micro" | "synthesis";
  endpointId: string;
  model: string;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  durationMs: number;
}

export interface RecapExecutorUsage {
  endpointId: string | null;
  model: string | null;
  microModel: string | null;
  synthesisModel: string | null;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  durationMs: number;
  calls: RecapModelCallUsage[];
}

export interface RecapSettings {
  scope: RecapScopeConfig;
  timeZone: string;
  cutoverHour: number;
  executorKind: RecapExecutorKind;
  cliHostId: string | null;
  cliProvider: RecapCliProvider;
  cliModel: string | null;
  cliEffort: string | null;
  directModel?: RecapDirectModelSettings | null;
  promptTemplate: string;
  timeoutMs: number;
}

export const DEFAULT_RECAP_SETTINGS: RecapSettings = {
  scope: { ...DEFAULT_RECAP_SCOPE },
  timeZone: "UTC",
  cutoverHour: 0,
  executorKind: "cli-agent",
  cliHostId: null,
  cliProvider: "codex",
  cliModel: null,
  cliEffort: null,
  promptTemplate: DEFAULT_RECAP_PROMPT_TEMPLATE,
  timeoutMs: DEFAULT_RECAP_TIMEOUT_MS,
};

export interface RecapMicroSummary {
  identityKey: string;
  sessionId: string;
  hostId: string;
  hostName: string;
  provider: string;
  origin: string;
  title: string;
  turnCount: number;
  lastTurnDigest: string;
  summary: string;
  keyActions: string[];
  topics: string[];
  openLoops: string[];
  cwdLabel: string | null;
  timestampApproximate: boolean;
}

export interface RecapMicroSummaryRecord {
  userId: string;
  identityKey: string;
  periodKey: string;
  lastTurnDigest: string;
  summary: RecapMicroSummary;
  updatedAt: number;
}

export interface RecapExecutorDescriptor {
  kind: RecapExecutorKind;
  hostId: string | null;
  provider: string;
  model: string | null;
  effort: string | null;
  readOnly: true;
  sessionId?: string | null;
  endpointId?: string | null;
  microModel?: string | null;
  synthesisModel?: string | null;
  usage?: RecapExecutorUsage | null;
}

export interface RecapCoverageSnapshot {
  windowStartIso: string;
  windowEndIso: string;
  durationHours: number;
  hostCoverage: RecapHostCoverage[];
  breakdown: RecapSourceBreakdown;
  warnings: string[];
  childPeriods?: string[];
  missingChildPeriods?: string[];
}

export interface RecapDocumentRecord {
  userId: string;
  periodKind: RecapPeriodKind;
  periodKey: string;
  timeZone: string;
  cutoverHour: number;
  scope: RecapScopeConfig;
  coverage: RecapCoverageSnapshot;
  executor: RecapExecutorDescriptor;
  generatedMarkdown: string;
  notesMarkdown: string;
  fullMarkdown: string;
  revision: number;
  status: RecapDocumentStatus;
  createdAt: number;
  updatedAt: number;
}

export interface RecapRevisionRecord {
  id: string;
  userId: string;
  periodKind: RecapPeriodKind;
  periodKey: string;
  revision: number;
  previousMarkdown: string;
  nextMarkdown: string;
  reason: string;
  executor: RecapExecutorDescriptor;
  coverage: RecapCoverageSnapshot;
  createdAt: number;
}

export interface RecapRunRecord {
  id: string;
  userId: string;
  periodKind: RecapPeriodKind;
  periodKey: string;
  status: RecapRunStatus;
  startedAt: number;
  finishedAt: number | null;
  error: string | null;
  sessionId: string | null;
  cacheHits: number;
  cacheMisses: number;
  usage?: RecapExecutorUsage | null;
}

export const EMPTY_COVERAGE: RecapCoverageSnapshot = {
  windowStartIso: "",
  windowEndIso: "",
  durationHours: 0,
  hostCoverage: [],
  breakdown: {
    sovrelCli: 0,
    directModels: 0,
    meetings: 0,
    externalSessions: 0,
    totalSessions: 0,
    totalItems: 0,
    excludedRecapSelf: 0,
    excludedSideChats: 0,
    excludedByFilter: 0,
    approximateCount: 0,
  },
  warnings: [],
};

export const EMPTY_EXECUTOR: RecapExecutorDescriptor = {
  kind: "cli-agent",
  hostId: null,
  provider: "codex",
  model: null,
  effort: null,
  readOnly: true,
};

function cleanOptionalToken(raw: unknown, field: string, maxLen = 160): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") {
    throw new RecapDomainError("validation_failed", `${field} must be a string or null`, 400);
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLen || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new RecapDomainError("validation_failed", `${field} contains invalid characters`, 400);
  }
  return trimmed;
}

export function validatePeriodKind(raw: unknown): RecapPeriodKind {
  const val = raw === undefined || raw === null || raw === "" ? "daily" : String(raw).trim();
  if (!VALID_PERIOD_KINDS.has(val as RecapPeriodKind)) {
    throw new RecapDomainError("validation_failed", "Invalid periodKind", 400);
  }
  return val as RecapPeriodKind;
}

export function validatePeriodKey(periodKind: RecapPeriodKind, raw: unknown): string {
  if (periodKind === "daily") return validateDateKey(raw);
  if (periodKind === "weekly") return validateWeekKey(raw);
  if (periodKind === "monthly") return validateMonthKey(raw);
  if (periodKind === "yearly") return validateYearKey(raw);
  if (typeof raw !== "string") {
    throw new RecapDomainError("invalid_date", "periodKey must be a string", 400);
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64 || !/^[A-Za-z0-9._-]+$/.test(trimmed)) {
    throw new RecapDomainError("invalid_date", "Invalid periodKey format", 400);
  }
  return trimmed;
}

function normalizeDirectModelSettings(
  raw: unknown,
  fallback: RecapDirectModelSettings | null | undefined,
): RecapDirectModelSettings | null {
  if (raw === undefined) return fallback ? { ...fallback } : null;
  if (raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new RecapDomainError("validation_failed", "directModel must be an object or null", 400);
  }
  const obj = raw as Record<string, unknown>;
  const base = fallback ?? { endpointId: null, microModel: null, synthesisModel: null };
  return {
    endpointId: obj.endpointId === undefined ? base.endpointId : cleanOptionalToken(obj.endpointId, "directModel.endpointId", 160),
    microEndpointId: obj.microEndpointId === undefined ? (base.microEndpointId ?? null) : cleanOptionalToken(obj.microEndpointId, "directModel.microEndpointId", 160),
    microModel: obj.microModel === undefined ? base.microModel : cleanOptionalToken(obj.microModel, "directModel.microModel", 160),
    synthesisEndpointId: obj.synthesisEndpointId === undefined ? (base.synthesisEndpointId ?? null) : cleanOptionalToken(obj.synthesisEndpointId, "directModel.synthesisEndpointId", 160),
    synthesisModel: obj.synthesisModel === undefined ? base.synthesisModel : cleanOptionalToken(obj.synthesisModel, "directModel.synthesisModel", 160),
  };
}

export function normalizeRecapSettings(
  raw: unknown,
  fallback: RecapSettings = DEFAULT_RECAP_SETTINGS,
): RecapSettings {
  if (raw === undefined || raw === null) {
    return { ...fallback, scope: { ...fallback.scope } };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new RecapDomainError("validation_failed", "settings must be an object", 400);
  }
  const obj = raw as Record<string, unknown>;
  const scope = obj.scope === undefined ? { ...fallback.scope } : normalizeRecapScope(obj.scope);
  const timeZone = obj.timeZone === undefined ? fallback.timeZone : validateTimeZone(obj.timeZone);
  const cutoverHour =
    obj.cutoverHour === undefined ? fallback.cutoverHour : validateCutoverHour(obj.cutoverHour);

  const executorKindRaw = obj.executorKind === undefined ? fallback.executorKind : obj.executorKind;
  if (executorKindRaw !== "cli-agent" && executorKindRaw !== "direct-model") {
    throw new RecapDomainError("validation_failed", "executorKind must be 'cli-agent' or 'direct-model'", 400);
  }
  const cliProviderRaw = obj.cliProvider === undefined ? fallback.cliProvider : obj.cliProvider;
  if (typeof cliProviderRaw !== "string" || !VALID_CLI_PROVIDERS.has(cliProviderRaw as RecapCliProvider)) {
    throw new RecapDomainError("validation_failed", "cliProvider must be 'codex', 'claude-code', or 'agy'", 400);
  }
  const promptTemplateRaw =
    obj.promptTemplate === undefined ? fallback.promptTemplate : obj.promptTemplate;
  if (typeof promptTemplateRaw !== "string") {
    throw new RecapDomainError("validation_failed", "promptTemplate must be a string", 400);
  }
  if (promptTemplateRaw.length > MAX_PROMPT_TEMPLATE_CHARS) {
    throw new RecapDomainError(
      "validation_failed",
      `promptTemplate must be at most ${MAX_PROMPT_TEMPLATE_CHARS} characters`,
      400,
    );
  }
  const timeoutRaw = obj.timeoutMs === undefined ? fallback.timeoutMs : Number(obj.timeoutMs);
  if (!Number.isFinite(timeoutRaw) || timeoutRaw < MIN_RECAP_TIMEOUT_MS || timeoutRaw > MAX_RECAP_TIMEOUT_MS) {
    throw new RecapDomainError(
      "validation_failed",
      `timeoutMs must be between ${MIN_RECAP_TIMEOUT_MS} and ${MAX_RECAP_TIMEOUT_MS}`,
      400,
    );
  }

  return {
    scope,
    timeZone,
    cutoverHour,
    executorKind: executorKindRaw,
    cliHostId: obj.cliHostId === undefined ? fallback.cliHostId : cleanOptionalToken(obj.cliHostId, "cliHostId", 120),
    cliProvider: cliProviderRaw as RecapCliProvider,
    cliModel: obj.cliModel === undefined ? fallback.cliModel : cleanOptionalToken(obj.cliModel, "cliModel", 160),
    cliEffort: obj.cliEffort === undefined ? fallback.cliEffort : cleanOptionalToken(obj.cliEffort, "cliEffort", 64),
    directModel: normalizeDirectModelSettings(obj.directModel, fallback.directModel),
    promptTemplate: promptTemplateRaw.trim() || DEFAULT_RECAP_PROMPT_TEMPLATE,
    timeoutMs: Math.round(timeoutRaw),
  };
}
