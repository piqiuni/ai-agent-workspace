import type { SessionOrigin, SessionSourceKind } from "../sessions/provenance.js";
import type { UnifiedSessionBackend, UnifiedSessionProvider } from "../sessions/transcriptReaderTypes.js";

export type RecapScopeMode = "sovrel_only" | "all_hosts";

export interface RecapScopeConfig {
  mode: RecapScopeMode;
  includeSovrelCli: boolean;
  includeDirectModels: boolean;
  includeMeetings: boolean;
  hostIds: string[] | null;
  providers: string[];
  excludeWorkspaceIds: string[];
  excludeHostIds: string[];
  excludeSideChats: boolean;
  excludeRecapSelf: boolean;
}

export const DEFAULT_RECAP_SCOPE: RecapScopeConfig = {
  mode: "sovrel_only",
  includeSovrelCli: true,
  includeDirectModels: true,
  includeMeetings: true,
  hostIds: null,
  providers: [],
  excludeWorkspaceIds: [],
  excludeHostIds: [],
  excludeSideChats: true,
  excludeRecapSelf: true,
};

export interface RecapTimeWindow {
  dateKey: string;
  timeZone: string;
  cutoverHour: number;
  windowStartMs: number;
  windowEndMs: number;
  windowStartIso: string;
  windowEndIso: string;
  durationHours: number;
}

export type RecapHostCoverageStatus = "collected" | "offline" | "error" | "excluded";

export interface RecapHostCoverage {
  hostId: string;
  hostName: string;
  status: RecapHostCoverageStatus;
  sessionCount: number;
  approximateCount: number;
  error?: string;
  reason?: string;
}

export interface CollectedRecapTurnItem {
  role?: "user" | "assistant" | "system" | "tool";
  type: string;
  text?: string;
  name?: string;
  status?: string;
}

export interface CollectedRecapTurn {
  id: string;
  startedAt: number | null;
  completedAt: number | null;
  timestampApproximate: boolean;
  items: CollectedRecapTurnItem[];
}

export interface CollectedRecapSession {
  identityKey: string;
  sessionId: string;
  nativeId: string;
  hostId: string;
  hostName: string;
  provider: UnifiedSessionProvider;
  backend: UnifiedSessionBackend;
  origin: SessionOrigin;
  sourceKind: SessionSourceKind;
  title: string;
  preview: string | null;
  cwdLabel: string | null;
  workspaceId: string | null;
  updatedAt: number | null;
  turnCount: number;
  totalTurnsInSession: number;
  timestampApproximate: boolean;
  turns: CollectedRecapTurn[];
}

export interface CollectedRecapMeeting {
  id: string;
  title: string;
  status: string;
  sourceKind: string;
  durationMs: number;
  segmentCount: number;
  createdAt: number;
  updatedAt: number;
  summaryText: string | null;
  transcriptExcerpt: string | null;
}

export interface RecapSourceBreakdown {
  sovrelCli: number;
  directModels: number;
  meetings: number;
  externalSessions: number;
  totalSessions: number;
  totalItems: number;
  excludedRecapSelf: number;
  excludedSideChats: number;
  excludedByFilter: number;
  approximateCount: number;
}

export interface RecapCollectionPreview {
  window: RecapTimeWindow;
  scope: RecapScopeConfig;
  breakdown: RecapSourceBreakdown;
  hostCoverage: RecapHostCoverage[];
  sessions: CollectedRecapSession[];
  meetings: CollectedRecapMeeting[];
  warnings: string[];
}

export class RecapDomainError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "RecapDomainError";
  }
}

const MAX_FILTER_ITEMS = 100;
const MAX_FILTER_TOKEN_LEN = 128;

function cleanStringList(raw: unknown, field: string): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new RecapDomainError("validation_failed", `${field} must be an array of strings`, 400);
  }
  if (raw.length > MAX_FILTER_ITEMS) {
    throw new RecapDomainError("validation_failed", `${field} exceeds maximum length`, 400);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new RecapDomainError("validation_failed", `${field} entries must be strings`, 400);
    }
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > MAX_FILTER_TOKEN_LEN || /[\u0000-\u001f]/.test(trimmed)) {
      throw new RecapDomainError("validation_failed", `${field} contains an invalid entry`, 400);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function cleanBool(raw: unknown, fallback: boolean, field: string): boolean {
  if (raw === undefined) return fallback;
  if (typeof raw !== "boolean") {
    throw new RecapDomainError("validation_failed", `${field} must be a boolean`, 400);
  }
  return raw;
}

export function normalizeRecapScope(raw: unknown): RecapScopeConfig {
  if (raw === undefined || raw === null) return { ...DEFAULT_RECAP_SCOPE };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new RecapDomainError("validation_failed", "scope must be an object", 400);
  }
  const obj = raw as Record<string, unknown>;
  const modeRaw = obj.mode === undefined ? DEFAULT_RECAP_SCOPE.mode : obj.mode;
  if (modeRaw !== "sovrel_only" && modeRaw !== "all_hosts") {
    throw new RecapDomainError("validation_failed", "scope.mode must be 'sovrel_only' or 'all_hosts'", 400);
  }
  const hostIds =
    obj.hostIds === undefined || obj.hostIds === null
      ? null
      : cleanStringList(obj.hostIds, "scope.hostIds");
  return {
    mode: modeRaw,
    includeSovrelCli: cleanBool(obj.includeSovrelCli, DEFAULT_RECAP_SCOPE.includeSovrelCli, "scope.includeSovrelCli"),
    includeDirectModels: cleanBool(obj.includeDirectModels, DEFAULT_RECAP_SCOPE.includeDirectModels, "scope.includeDirectModels"),
    includeMeetings: cleanBool(obj.includeMeetings, DEFAULT_RECAP_SCOPE.includeMeetings, "scope.includeMeetings"),
    hostIds,
    providers: cleanStringList(obj.providers, "scope.providers").map((p) => p.toLowerCase()),
    excludeWorkspaceIds: cleanStringList(obj.excludeWorkspaceIds, "scope.excludeWorkspaceIds"),
    excludeHostIds: cleanStringList(obj.excludeHostIds, "scope.excludeHostIds"),
    excludeSideChats: cleanBool(obj.excludeSideChats, DEFAULT_RECAP_SCOPE.excludeSideChats, "scope.excludeSideChats"),
    excludeRecapSelf: cleanBool(obj.excludeRecapSelf, DEFAULT_RECAP_SCOPE.excludeRecapSelf, "scope.excludeRecapSelf"),
  };
}
