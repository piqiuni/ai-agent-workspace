import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { env } from "../env.js";
import { parseJsonStripBom } from "../jsonBom.js";
import { atomicWritePrivateFile } from "./agyAccounts.js";
import {
  addClaudeRelayAccount,
  switchClaudeAccount,
  validateRelayBaseUrl,
  type ClaudeAccountsOptions,
  type ClaudeAuthEnvField,
} from "./claudeAccounts.js";
import {
  addCodexRelayAccount,
  switchCodexAccount,
  type CodexAccountsOptions,
  type CodexWireApi,
} from "./codexAccounts.js";
import { ProviderAccountError } from "./types.js";

export type RelayTargetId = "codex" | "claude-code" | "agy";

export interface RelayStationSummary {
  id: string;
  name: string;
  /** Normalized root URL with no trailing slash or `/v1`. */
  baseUrl: string;
  /** OpenAI-compatible Codex URL (`<root>/v1`). */
  codexUrl: string;
  /** Anthropic-compatible Claude Code URL (`<root>`). */
  claudeUrl: string;
  /** Gemini / AGY base URL (`<root>`). */
  agyUrl: string;
  maskedApiKey: string;
  defaultModel: string | null;
  wireApi: CodexWireApi;
  claudeAuthField: ClaudeAuthEnvField;
  targets: RelayTargetId[];
  appliedTargets: RelayTargetId[];
  discoveredModels: string[];
  lastTestedAt: number | null;
  lastTestOk: boolean | null;
  lastTestError: string | null;
  syncedModelGateway: boolean;
  syncedRelayQuota: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface AgyRelayStatus {
  enabled: boolean;
  stationId: string | null;
  label: string | null;
  baseUrl: string | null;
  defaultModel: string | null;
  maskedApiKey: string | null;
  updatedAt: number | null;
}

export interface RelayStationsOptions {
  dataDir?: string;
  codexOptions?: CodexAccountsOptions;
  claudeOptions?: ClaudeAccountsOptions;
  fetchFn?: typeof fetch;
  now?: number;
}

interface RelayStationIndexEntry {
  id: string;
  name: string;
  baseUrl: string;
  maskedApiKey: string;
  defaultModel: string | null;
  wireApi: CodexWireApi;
  claudeAuthField: ClaudeAuthEnvField;
  targets: RelayTargetId[];
  appliedTargets: RelayTargetId[];
  discoveredModels: string[];
  lastTestedAt: number | null;
  lastTestOk: boolean | null;
  lastTestError: string | null;
  syncedModelGateway: boolean;
  syncedRelayQuota: boolean;
  createdAt: number;
  updatedAt: number;
}

interface RelayStationIndex {
  version: number;
  stations: RelayStationIndexEntry[];
}

interface AgyRelayActiveFile {
  enabled: boolean;
  stationId: string | null;
  label: string;
  baseUrl: string;
  apiKey: string;
  defaultModel: string | null;
  updatedAt: number;
}

const VALID_ID_RE = /^[A-Za-z0-9._-]+$/;
const VALID_TARGETS = new Set<RelayTargetId>(["codex", "claude-code", "agy"]);
const DISCOVER_TIMEOUT_MS = 6_000;
const MAX_DISCOVERED_MODELS = 200;

function resolveRelayPaths(opts: RelayStationsOptions = {}) {
  const baseDataDir = opts.dataDir ?? env.dataDir;
  const relaysDir = path.join(baseDataDir, "provider-accounts", "relays");
  const agyRelayDir = path.join(baseDataDir, "provider-accounts", "agy-relay");
  return {
    relaysDir,
    indexPath: path.join(relaysDir, "stations.json"),
    secretPath: (id: string) => path.join(relaysDir, `${id}.json`),
    agyRelayDir,
    agyActivePath: path.join(agyRelayDir, "active.json"),
  };
}

function readJsonSafe(filePath: string): unknown {
  if (!fs.existsSync(filePath)) return null;
  try {
    return parseJsonStripBom(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function assertValidId(id: string): string {
  const clean = String(id ?? "").trim();
  if (!clean || !VALID_ID_RE.test(clean) || clean.includes("..")) {
    throw new ProviderAccountError(400, "invalid_station_id", "Invalid relay station ID");
  }
  return clean;
}

function maskApiKey(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= 8) return "****";
  const prefix = trimmed.startsWith("sk-") ? "sk-..." : "...";
  return `${prefix}${trimmed.slice(-4)}`;
}

function validateApiKey(raw: unknown): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value || value.length < 8 || value.length > 4_096 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new ProviderAccountError(400, "invalid_api_key", "Please provide a valid relay API key");
  }
  return value;
}

function normalizeTargets(raw: unknown): RelayTargetId[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<RelayTargetId>();
  for (const item of raw) {
    if (typeof item === "string" && VALID_TARGETS.has(item as RelayTargetId)) {
      seen.add(item as RelayTargetId);
    }
  }
  return [...seen];
}

/**
 * Normalize a relay URL to its clean root URL with no trailing slash or `/v1`.
 * Preserves intermediate path prefixes (e.g. `https://host/custom/v1/` -> `https://host/custom`).
 */
export function normalizeRelayRootUrl(raw: unknown): string {
  const validated = validateRelayBaseUrl(raw);
  return validated.replace(/\/v1$/i, "").replace(/\/+$/, "");
}

/** Codex expects an OpenAI-compatible URL ending with `/v1`. */
export function normalizeRelayCodexUrl(raw: unknown): string {
  return `${normalizeRelayRootUrl(raw)}/v1`;
}

/** Claude Code expects the Anthropic root URL without trailing `/v1`. */
export function normalizeRelayClaudeUrl(raw: unknown): string {
  return normalizeRelayRootUrl(raw);
}

/** AGY expects `GOOGLE_GEMINI_BASE_URL` without trailing `/v1`. */
export function normalizeRelayAgyUrl(raw: unknown): string {
  return normalizeRelayRootUrl(raw);
}

function loadIndex(indexPath: string): RelayStationIndex {
  const parsed = readJsonSafe(indexPath) as Partial<RelayStationIndex> | null;
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.stations)) {
    return { version: 1, stations: [] };
  }
  return {
    version: 1,
    stations: parsed.stations.filter((entry): entry is RelayStationIndexEntry =>
      Boolean(entry && typeof entry === "object" && typeof entry.id === "string"),
    ),
  };
}

function saveIndex(relaysDir: string, indexPath: string, index: RelayStationIndex): void {
  fs.mkdirSync(relaysDir, { recursive: true, mode: 0o700 });
  atomicWritePrivateFile(indexPath, JSON.stringify(index, null, 2), 0o600);
}

function toSummary(entry: RelayStationIndexEntry): RelayStationSummary {
  const root = entry.baseUrl;
  return {
    id: entry.id,
    name: entry.name,
    baseUrl: root,
    codexUrl: `${root}/v1`,
    claudeUrl: root,
    agyUrl: root,
    maskedApiKey: entry.maskedApiKey,
    defaultModel: entry.defaultModel ?? null,
    wireApi: entry.wireApi === "chat" ? "chat" : "responses",
    claudeAuthField:
      entry.claudeAuthField === "ANTHROPIC_API_KEY"
        ? "ANTHROPIC_API_KEY"
        : "ANTHROPIC_AUTH_TOKEN",
    targets: normalizeTargets(entry.targets),
    appliedTargets: normalizeTargets(entry.appliedTargets),
    discoveredModels: Array.isArray(entry.discoveredModels) ? entry.discoveredModels : [],
    lastTestedAt: typeof entry.lastTestedAt === "number" ? entry.lastTestedAt : null,
    lastTestOk: typeof entry.lastTestOk === "boolean" ? entry.lastTestOk : null,
    lastTestError: typeof entry.lastTestError === "string" ? entry.lastTestError : null,
    syncedModelGateway: Boolean(entry.syncedModelGateway),
    syncedRelayQuota: Boolean(entry.syncedRelayQuota),
    createdAt: Number(entry.createdAt) || 0,
    updatedAt: Number(entry.updatedAt) || 0,
  };
}

function readStationSecret(secretPath: string): string | null {
  const raw = readJsonSafe(secretPath) as Record<string, unknown> | null;
  if (!raw || typeof raw !== "object") return null;
  const key = raw.apiKey;
  return typeof key === "string" && key.trim() ? key.trim() : null;
}

function readAgyRelayFile(filePath: string): AgyRelayActiveFile | null {
  const raw = readJsonSafe(filePath) as Record<string, unknown> | null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (typeof raw.enabled !== "boolean") return null;
  const apiKey = typeof raw.apiKey === "string" ? raw.apiKey.trim() : "";
  const baseUrl = typeof raw.baseUrl === "string" ? raw.baseUrl.trim() : "";
  return {
    enabled: raw.enabled,
    stationId: typeof raw.stationId === "string" ? raw.stationId : null,
    label: typeof raw.label === "string" ? raw.label : "",
    baseUrl,
    apiKey,
    defaultModel:
      typeof raw.defaultModel === "string" && raw.defaultModel.trim()
        ? raw.defaultModel.trim()
        : null,
    updatedAt: Number(raw.updatedAt) || 0,
  };
}

export function getAgyRelayStatus(opts: RelayStationsOptions = {}): AgyRelayStatus {
  const paths = resolveRelayPaths(opts);
  const active = readAgyRelayFile(paths.agyActivePath);
  if (!active || !active.enabled || !active.apiKey || !active.baseUrl) {
    return {
      enabled: false,
      stationId: null,
      label: null,
      baseUrl: null,
      defaultModel: null,
      maskedApiKey: null,
      updatedAt: active?.updatedAt ?? null,
    };
  }
  return {
    enabled: true,
    stationId: active.stationId,
    label: active.label || null,
    baseUrl: active.baseUrl,
    defaultModel: active.defaultModel,
    maskedApiKey: maskApiKey(active.apiKey),
    updatedAt: active.updatedAt,
  };
}

/**
 * Resolve environment overrides for local AGY CLI spawns when a relay station
 * is actively enabled in `data/provider-accounts/agy-relay/active.json`.
 */
export function resolveActiveAgyRelayEnv(opts: { dataDir?: string } = {}): Record<string, string> {
  const paths = resolveRelayPaths({ dataDir: opts.dataDir });
  const active = readAgyRelayFile(paths.agyActivePath);
  if (!active || !active.enabled || !active.apiKey || !active.baseUrl) {
    return {};
  }
  const envOut: Record<string, string> = {
    GEMINI_API_KEY: active.apiKey,
    GOOGLE_GEMINI_BASE_URL: active.baseUrl,
  };
  if (active.defaultModel) {
    envOut.GEMINI_MODEL = active.defaultModel;
  }
  return envOut;
}

export function setAgyRelayEnabled(
  enabled: boolean,
  opts: RelayStationsOptions = {},
): AgyRelayStatus {
  const paths = resolveRelayPaths(opts);
  const now = opts.now ?? Date.now();
  const existing = readAgyRelayFile(paths.agyActivePath);
  if (!enabled) {
    if (existing) {
      fs.mkdirSync(paths.agyRelayDir, { recursive: true, mode: 0o700 });
      atomicWritePrivateFile(
        paths.agyActivePath,
        JSON.stringify({ ...existing, enabled: false, updatedAt: now }, null, 2),
        0o600,
      );
    }
    return getAgyRelayStatus(opts);
  }
  if (!existing || !existing.apiKey || !existing.baseUrl) {
    throw new ProviderAccountError(
      404,
      "agy_relay_not_configured",
      "No saved AGY relay configuration to enable",
    );
  }
  fs.mkdirSync(paths.agyRelayDir, { recursive: true, mode: 0o700 });
  atomicWritePrivateFile(
    paths.agyActivePath,
    JSON.stringify({ ...existing, enabled: true, updatedAt: now }, null, 2),
    0o600,
  );
  return getAgyRelayStatus(opts);
}

export function listRelayStations(opts: RelayStationsOptions = {}): {
  stations: RelayStationSummary[];
  agyRelay: AgyRelayStatus;
} {
  const paths = resolveRelayPaths(opts);
  const index = loadIndex(paths.indexPath);
  return {
    stations: index.stations.map(toSummary),
    agyRelay: getAgyRelayStatus(opts),
  };
}

export interface CreateRelayStationInput {
  name?: string;
  baseUrl: string;
  apiKey: string;
  defaultModel?: string | null;
  wireApi?: CodexWireApi;
  claudeAuthField?: ClaudeAuthEnvField;
  targets?: RelayTargetId[];
}

export function createRelayStation(
  input: CreateRelayStationInput,
  opts: RelayStationsOptions = {},
): {
  station: RelayStationSummary;
  stations: RelayStationSummary[];
  agyRelay: AgyRelayStatus;
} {
  const baseUrl = normalizeRelayRootUrl(input.baseUrl);
  const apiKey = validateApiKey(input.apiKey);
  const defaultModel =
    typeof input.defaultModel === "string" && input.defaultModel.trim()
      ? input.defaultModel.trim().slice(0, 120)
      : null;
  const wireApi: CodexWireApi = input.wireApi === "chat" ? "chat" : "responses";
  const claudeAuthField: ClaudeAuthEnvField =
    input.claudeAuthField === "ANTHROPIC_API_KEY"
      ? "ANTHROPIC_API_KEY"
      : "ANTHROPIC_AUTH_TOKEN";
  const targets = normalizeTargets(input.targets);
  const name = (input.name?.trim() || new URL(baseUrl).host || "Relay").slice(0, 80);

  const paths = resolveRelayPaths(opts);
  const now = opts.now ?? Date.now();
  const id = `relay-${crypto.randomUUID().slice(0, 8)}`;

  fs.mkdirSync(paths.relaysDir, { recursive: true, mode: 0o700 });
  atomicWritePrivateFile(
    paths.secretPath(id),
    JSON.stringify({ apiKey }, null, 2),
    0o600,
  );

  const entry: RelayStationIndexEntry = {
    id,
    name,
    baseUrl,
    maskedApiKey: maskApiKey(apiKey),
    defaultModel,
    wireApi,
    claudeAuthField,
    targets,
    appliedTargets: [],
    discoveredModels: [],
    lastTestedAt: null,
    lastTestOk: null,
    lastTestError: null,
    syncedModelGateway: false,
    syncedRelayQuota: false,
    createdAt: now,
    updatedAt: now,
  };
  const index = loadIndex(paths.indexPath);
  saveIndex(paths.relaysDir, paths.indexPath, {
    version: 1,
    stations: [...index.stations, entry],
  });
  return {
    station: toSummary(entry),
    ...listRelayStations(opts),
  };
}

export interface UpdateRelayStationInput {
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  defaultModel?: string | null;
  wireApi?: CodexWireApi;
  claudeAuthField?: ClaudeAuthEnvField;
  targets?: RelayTargetId[];
}

export function updateRelayStation(
  stationId: string,
  input: UpdateRelayStationInput,
  opts: RelayStationsOptions = {},
): {
  station: RelayStationSummary;
  stations: RelayStationSummary[];
  agyRelay: AgyRelayStatus;
} {
  const safeId = assertValidId(stationId);
  const paths = resolveRelayPaths(opts);
  const index = loadIndex(paths.indexPath);
  const existing = index.stations.find((entry) => entry.id === safeId);
  if (!existing) {
    throw new ProviderAccountError(404, "station_not_found", `Relay station "${safeId}" not found`);
  }

  const nextBaseUrl = input.baseUrl !== undefined ? normalizeRelayRootUrl(input.baseUrl) : existing.baseUrl;
  let nextMasked = existing.maskedApiKey;
  if (typeof input.apiKey === "string" && input.apiKey.trim().length > 0) {
    const apiKey = validateApiKey(input.apiKey);
    fs.mkdirSync(paths.relaysDir, { recursive: true, mode: 0o700 });
    atomicWritePrivateFile(
      paths.secretPath(safeId),
      JSON.stringify({ apiKey }, null, 2),
      0o600,
    );
    nextMasked = maskApiKey(apiKey);
  }

  const updated: RelayStationIndexEntry = {
    ...existing,
    name:
      input.name !== undefined && input.name.trim()
        ? input.name.trim().slice(0, 80)
        : existing.name,
    baseUrl: nextBaseUrl,
    maskedApiKey: nextMasked,
    defaultModel:
      input.defaultModel === undefined
        ? existing.defaultModel
        : typeof input.defaultModel === "string" && input.defaultModel.trim()
          ? input.defaultModel.trim().slice(0, 120)
          : null,
    wireApi:
      input.wireApi === undefined
        ? existing.wireApi
        : input.wireApi === "chat"
          ? "chat"
          : "responses",
    claudeAuthField:
      input.claudeAuthField === undefined
        ? existing.claudeAuthField
        : input.claudeAuthField === "ANTHROPIC_API_KEY"
          ? "ANTHROPIC_API_KEY"
          : "ANTHROPIC_AUTH_TOKEN",
    targets: input.targets !== undefined ? normalizeTargets(input.targets) : existing.targets,
    updatedAt: opts.now ?? Date.now(),
  };

  saveIndex(paths.relaysDir, paths.indexPath, {
    version: 1,
    stations: index.stations.map((entry) => (entry.id === safeId ? updated : entry)),
  });
  return {
    station: toSummary(updated),
    ...listRelayStations(opts),
  };
}

export function deleteRelayStation(
  stationId: string,
  opts: RelayStationsOptions = {},
): {
  stations: RelayStationSummary[];
  agyRelay: AgyRelayStatus;
} {
  const safeId = assertValidId(stationId);
  const paths = resolveRelayPaths(opts);
  const index = loadIndex(paths.indexPath);
  if (!index.stations.some((entry) => entry.id === safeId)) {
    throw new ProviderAccountError(404, "station_not_found", `Relay station "${safeId}" not found`);
  }
  const secretFile = paths.secretPath(safeId);
  if (fs.existsSync(secretFile)) fs.unlinkSync(secretFile);

  const agyActive = readAgyRelayFile(paths.agyActivePath);
  if (agyActive && agyActive.stationId === safeId) {
    atomicWritePrivateFile(
      paths.agyActivePath,
      JSON.stringify({ ...agyActive, enabled: false, stationId: null, updatedAt: opts.now ?? Date.now() }, null, 2),
      0o600,
    );
  }

  saveIndex(paths.relaysDir, paths.indexPath, {
    version: 1,
    stations: index.stations.filter((entry) => entry.id !== safeId),
  });
  return listRelayStations(opts);
}

export function getRelayStationSecretForSync(
  stationId: string,
  opts: RelayStationsOptions = {},
): { entry: RelayStationSummary; apiKey: string } {
  const safeId = assertValidId(stationId);
  const paths = resolveRelayPaths(opts);
  const index = loadIndex(paths.indexPath);
  const entry = index.stations.find((item) => item.id === safeId);
  if (!entry) {
    throw new ProviderAccountError(404, "station_not_found", `Relay station "${safeId}" not found`);
  }
  const apiKey = readStationSecret(paths.secretPath(safeId));
  if (!apiKey) {
    throw new ProviderAccountError(500, "missing_station_secret", "Stored relay station API key is missing");
  }
  return { entry: toSummary(entry), apiKey };
}

export function markRelayStationSynced(
  stationId: string,
  flags: { modelGateway?: boolean; relayQuota?: boolean },
  opts: RelayStationsOptions = {},
): void {
  const paths = resolveRelayPaths(opts);
  const index = loadIndex(paths.indexPath);
  saveIndex(paths.relaysDir, paths.indexPath, {
    version: 1,
    stations: index.stations.map((entry) =>
      entry.id === stationId
        ? {
            ...entry,
            syncedModelGateway: flags.modelGateway ?? entry.syncedModelGateway,
            syncedRelayQuota: flags.relayQuota ?? entry.syncedRelayQuota,
            updatedAt: opts.now ?? Date.now(),
          }
        : entry,
    ),
  });
}

export function applyRelayStation(
  stationId: string,
  targetsInput: RelayTargetId[],
  opts: RelayStationsOptions = {},
): {
  appliedTargets: RelayTargetId[];
  warnings: string[];
  stations: RelayStationSummary[];
  agyRelay: AgyRelayStatus;
} {
  const safeId = assertValidId(stationId);
  const targets = normalizeTargets(targetsInput);
  if (targets.length === 0) {
    throw new ProviderAccountError(400, "invalid_targets", "Select at least one target CLI");
  }
  const paths = resolveRelayPaths(opts);
  const now = opts.now ?? Date.now();
  const index = loadIndex(paths.indexPath);
  const entry = index.stations.find((item) => item.id === safeId);
  if (!entry) {
    throw new ProviderAccountError(404, "station_not_found", `Relay station "${safeId}" not found`);
  }
  const apiKey = readStationSecret(paths.secretPath(safeId));
  if (!apiKey) {
    throw new ProviderAccountError(500, "missing_station_secret", "Stored relay station API key is missing");
  }

  const codexOpts: CodexAccountsOptions = {
    ...(opts.dataDir ? { dataDir: opts.dataDir } : {}),
    ...opts.codexOptions,
    now,
  };
  const claudeOpts: ClaudeAccountsOptions = {
    ...(opts.dataDir ? { dataDir: opts.dataDir } : {}),
    ...opts.claudeOptions,
    now,
  };

  const appliedTargets: RelayTargetId[] = [];
  const warnings: string[] = [];

  if (targets.includes("codex")) {
    const saved = addCodexRelayAccount(
      {
        label: entry.name,
        baseUrl: normalizeRelayCodexUrl(entry.baseUrl),
        apiKey,
        wireApi: entry.wireApi,
        defaultModel: entry.defaultModel,
      },
      codexOpts,
    );
    switchCodexAccount(saved.accountId, codexOpts);
    appliedTargets.push("codex");
  }

  if (targets.includes("claude-code")) {
    const saved = addClaudeRelayAccount(
      {
        label: entry.name,
        baseUrl: normalizeRelayClaudeUrl(entry.baseUrl),
        apiKey,
        authField: entry.claudeAuthField,
        defaultModel: entry.defaultModel,
      },
      claudeOpts,
    );
    switchClaudeAccount(saved.accountId, claudeOpts);
    appliedTargets.push("claude-code");
  }

  if (targets.includes("agy")) {
    fs.mkdirSync(paths.agyRelayDir, { recursive: true, mode: 0o700 });
    const agyPayload: AgyRelayActiveFile = {
      enabled: true,
      stationId: entry.id,
      label: entry.name,
      baseUrl: normalizeRelayAgyUrl(entry.baseUrl),
      apiKey,
      defaultModel: entry.defaultModel,
      updatedAt: now,
    };
    atomicWritePrivateFile(paths.agyActivePath, JSON.stringify(agyPayload, null, 2), 0o600);
    appliedTargets.push("agy");
  }

  saveIndex(paths.relaysDir, paths.indexPath, {
    version: 1,
    stations: index.stations.map((item) =>
      item.id === safeId
        ? { ...item, targets, appliedTargets, updatedAt: now }
        : item,
    ),
  });

  return {
    appliedTargets,
    warnings,
    ...listRelayStations(opts),
  };
}

function sanitizeDiscoveredModels(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];
  const rec = payload as Record<string, unknown>;
  const list = Array.isArray(rec.data)
    ? rec.data
    : Array.isArray(rec.models)
      ? rec.models
      : [];
  const out = new Set<string>();
  for (const item of list) {
    let rawId = "";
    if (typeof item === "string") rawId = item;
    else if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      if (typeof obj.id === "string") rawId = obj.id;
      else if (typeof obj.name === "string") rawId = obj.name.replace(/^models\//, "");
    }
    const clean = rawId.trim();
    if (!clean || clean.length > 128 || /[\u0000-\u001f\u007f]/.test(clean)) continue;
    out.add(clean);
    if (out.size >= MAX_DISCOVERED_MODELS) break;
  }
  return [...out].sort((a, b) => a.localeCompare(b));
}

export async function discoverRelayModels(
  stationId: string,
  opts: RelayStationsOptions = {},
): Promise<{
  ok: boolean;
  models: string[];
  error: string | null;
  station: RelayStationSummary;
  stations: RelayStationSummary[];
  agyRelay: AgyRelayStatus;
}> {
  const safeId = assertValidId(stationId);
  const paths = resolveRelayPaths(opts);
  const now = opts.now ?? Date.now();
  const index = loadIndex(paths.indexPath);
  const existing = index.stations.find((item) => item.id === safeId);
  if (!existing) {
    throw new ProviderAccountError(404, "station_not_found", `Relay station "${safeId}" not found`);
  }
  const apiKey = readStationSecret(paths.secretPath(safeId));
  if (!apiKey) {
    throw new ProviderAccountError(500, "missing_station_secret", "Stored relay station API key is missing");
  }

  const fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
  const modelsUrl = `${normalizeRelayCodexUrl(existing.baseUrl)}/models`;
  let ok = false;
  let models: string[] = [];
  let error: string | null = null;
  try {
    const response = await fetchFn(modelsUrl, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      signal: AbortSignal.timeout(DISCOVER_TIMEOUT_MS),
    });
    if (!response.ok) {
      error = `HTTP ${response.status}`;
    } else {
      const payload = await response.json();
      models = sanitizeDiscoveredModels(payload);
      ok = true;
    }
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "request failed";
    error = message.replaceAll(apiKey, "***").slice(0, 160);
  }

  const updated: RelayStationIndexEntry = {
    ...existing,
    discoveredModels: ok ? models : existing.discoveredModels,
    lastTestedAt: now,
    lastTestOk: ok,
    lastTestError: error,
    updatedAt: now,
  };
  saveIndex(paths.relaysDir, paths.indexPath, {
    version: 1,
    stations: index.stations.map((item) => (item.id === safeId ? updated : item)),
  });

  return {
    ok,
    models: ok ? models : updated.discoveredModels,
    error,
    station: toSummary(updated),
    ...listRelayStations(opts),
  };
}
