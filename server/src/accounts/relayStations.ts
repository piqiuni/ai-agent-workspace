import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { env } from "../env.js";
import { parseJsonStripBom } from "../jsonBom.js";
import type { ModelNetworkClass } from "../modelGateway/types.js";
import { atomicWritePrivateFile } from "./agyAccounts.js";
import {
  addClaudeRelayAccount,
  switchClaudeAccount,
  type ClaudeAccountsOptions,
  type ClaudeAuthEnvField,
} from "./claudeAccounts.js";
import {
  addCodexRelayAccount,
  switchCodexAccount,
  type CodexAccountsOptions,
  type CodexWireApi,
} from "./codexAccounts.js";
import {
  readAgyRelayActiveWithMigration,
  readRelaySecretFileWithMigration,
  writeAgyRelayActiveV2,
  writeRelaySecretFileV2,
  type RelaySecretBinding,
} from "./relayCrypto.js";
import {
  fetchRelayModelsSafe,
  normalizeRelayAgyUrl,
  normalizeRelayClaudeUrl,
  normalizeRelayCodexUrl,
  normalizeRelayRootUrl,
  validateAndClassifyRelayUrl,
  type RelayLookupFn,
} from "./relayUrlGuard.js";
import { ProviderAccountError } from "./types.js";

export { normalizeRelayAgyUrl, normalizeRelayClaudeUrl, normalizeRelayCodexUrl, normalizeRelayRootUrl };

export type RelayTargetId = "codex" | "claude-code" | "agy";
export type RelayStationKind = "relay" | "official" | "local";
export type RelayStationAdapter = "generic" | "newapi" | "sub2api" | "litellm";
export type RelayScopeId = "cli" | "chat" | "image" | "audio" | "usage-read";

export const DEFAULT_OWNER_SCOPE = "local-owner";
export const DEFAULT_RELAY_SCOPES: RelayScopeId[] = ["cli", "chat", "image", "audio", "usage-read"];

export interface RelayImportSourceSummary {
  sourceType: string;
  originLabel: string;
  candidateId: string;
  importedAt: number;
  lastSyncedAt: number | null;
}

export interface RelayImportSourceInternal extends RelayImportSourceSummary {
  keyFingerprint: string;
}

export interface RelayBoundNewApiTokenSummary {
  tokenId: string;
  name: string;
  group: string | null;
  boundAt: number;
}

export interface RelayStationSummary {
  id: string;
  name: string;
  baseUrl: string;
  codexUrl: string;
  claudeUrl: string;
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
  kind: RelayStationKind;
  adapter: RelayStationAdapter;
  networkClass: ModelNetworkClass;
  scopes: RelayScopeId[];
  credentialRevision: number;
  encryptedAtRest: boolean;
  managementConfigured: boolean;
  managementUserId: string | null;
  maskedManagementToken: string | null;
  managementCredentialRevision: number;
  boundNewApiToken: RelayBoundNewApiTokenSummary | null;
  importSource: RelayImportSourceSummary | null;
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
  lookupFn?: RelayLookupFn;
  masterSecret?: Buffer;
  ownerUserId?: string;
  now?: number;
}

export interface RelayStationIndexEntry {
  id: string;
  ownerUserId?: string;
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
  kind?: RelayStationKind;
  adapter?: RelayStationAdapter;
  networkClass?: ModelNetworkClass;
  scopes?: RelayScopeId[];
  credentialRevision?: number;
  encryptedAtRest?: boolean;
  managementConfigured?: boolean;
  managementUserId?: string | null;
  maskedManagementToken?: string | null;
  managementCredentialRevision?: number;
  boundNewApiToken?: RelayBoundNewApiTokenSummary | null;
  importSource?: RelayImportSourceInternal | null;
  createdAt: number;
  updatedAt: number;
}

export interface CreateRelayStationInput {
  name?: string;
  baseUrl: string;
  apiKey: string;
  defaultModel?: string | null;
  wireApi?: CodexWireApi;
  claudeAuthField?: ClaudeAuthEnvField;
  targets?: RelayTargetId[];
  kind?: RelayStationKind;
  adapter?: RelayStationAdapter;
  networkClass?: ModelNetworkClass;
  scopes?: RelayScopeId[];
  boundNewApiToken?: RelayBoundNewApiTokenSummary | null;
  importSource?: RelayImportSourceInternal | null;
}

export interface UpdateRelayStationInput extends Partial<Omit<CreateRelayStationInput, "baseUrl" | "apiKey">> {
  baseUrl?: string;
  apiKey?: string;
}

interface RelayStationIndex {
  version: number;
  stations: RelayStationIndexEntry[];
}

const VALID_ID_RE = /^[A-Za-z0-9._-]+$/;
const VALID_MGMT_USER_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const VALID_TARGETS = new Set<RelayTargetId>(["codex", "claude-code", "agy"]);
const VALID_KINDS = new Set<RelayStationKind>(["relay", "official", "local"]);
const VALID_ADAPTERS = new Set<RelayStationAdapter>(["generic", "newapi", "sub2api", "litellm"]);
const VALID_SCOPES = new Set<RelayScopeId>(DEFAULT_RELAY_SCOPES);

const resolveOwnerScope = (opts: RelayStationsOptions = {}): string =>
  opts.ownerUserId?.trim() || DEFAULT_OWNER_SCOPE;
const entryOwnerScope = (entry: RelayStationIndexEntry): string =>
  entry.ownerUserId?.trim() || DEFAULT_OWNER_SCOPE;
const entryRevision = (entry: RelayStationIndexEntry): number =>
  typeof entry.credentialRevision === "number" && Number.isSafeInteger(entry.credentialRevision) && entry.credentialRevision >= 1
    ? entry.credentialRevision
    : 1;
const entryMgmtRevision = (entry: RelayStationIndexEntry): number =>
  typeof entry.managementCredentialRevision === "number" && Number.isSafeInteger(entry.managementCredentialRevision) && entry.managementCredentialRevision >= 0
    ? entry.managementCredentialRevision
    : 0;

function resolveRelayPaths(opts: RelayStationsOptions = {}) {
  const baseDataDir = opts.dataDir ?? env.dataDir;
  const relaysDir = path.join(baseDataDir, "provider-accounts", "relays");
  const agyRelayDir = path.join(baseDataDir, "provider-accounts", "agy-relay");
  return {
    relaysDir,
    indexPath: path.join(relaysDir, "stations.json"),
    secretPath: (id: string) => path.join(relaysDir, `${id}.json`),
    managementSecretPath: (id: string) => path.join(relaysDir, `${id}.management.json`),
    agyRelayDir,
    agyActivePath: path.join(agyRelayDir, "active.json"),
  };
}

function readJsonSafe(filePath: string): unknown {
  if (!fs.existsSync(filePath)) return null;
  try { return parseJsonStripBom(fs.readFileSync(filePath, "utf8")); } catch { return null; }
}

function assertValidId(id: string): string {
  const clean = String(id ?? "").trim();
  if (!clean || !VALID_ID_RE.test(clean) || clean.includes("..")) {
    throw new ProviderAccountError(400, "invalid_station_id", "Invalid relay station ID");
  }
  return clean;
}

export function maskRelayApiKey(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= 8) return "****";
  return `${trimmed.startsWith("sk-") ? "sk-..." : "..."}${trimmed.slice(-4)}`;
}

function validateApiKey(raw: unknown): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value || value.length < 8 || value.length > 4_096 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new ProviderAccountError(400, "invalid_api_key", "Please provide a valid relay API key");
  }
  return value;
}

function validateManagementToken(raw: unknown): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value || value.length < 8 || value.length > 4_096 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new ProviderAccountError(400, "invalid_management_token", "Please provide a valid management access token");
  }
  return value;
}

export function validateManagementUserId(raw: unknown): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value || !VALID_MGMT_USER_ID_RE.test(value)) {
    throw new ProviderAccountError(400, "invalid_management_user_id", "Management user ID must be 1-64 characters of letters, digits, '.', '_' or '-'");
  }
  return value;
}

function filterValid<T extends string>(raw: unknown, allowed: Set<T>): T[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<T>();
  for (const item of raw) {
    if (typeof item === "string" && allowed.has(item as T)) seen.add(item as T);
  }
  return [...seen];
}

const normalizeTargets = (raw: unknown): RelayTargetId[] => filterValid(raw, VALID_TARGETS);
const normalizeScopes = (raw: unknown): RelayScopeId[] => {
  const filtered = filterValid(raw, VALID_SCOPES);
  return filtered.length > 0 ? filtered : [...DEFAULT_RELAY_SCOPES];
};
const normalizeKind = (raw: unknown, nc: ModelNetworkClass): RelayStationKind =>
  typeof raw === "string" && VALID_KINDS.has(raw as RelayStationKind)
    ? (raw as RelayStationKind)
    : nc === "loopback" ? "local" : "relay";
const normalizeAdapter = (raw: unknown): RelayStationAdapter =>
  typeof raw === "string" && VALID_ADAPTERS.has(raw as RelayStationAdapter)
    ? (raw as RelayStationAdapter)
    : "generic";
const normalizeDefaultModel = (raw: unknown): string | null =>
  typeof raw === "string" && raw.trim() ? raw.trim().slice(0, 120) : null;
const normalizeClaudeAuth = (raw: unknown): ClaudeAuthEnvField =>
  raw === "ANTHROPIC_API_KEY" ? "ANTHROPIC_API_KEY" : "ANTHROPIC_AUTH_TOKEN";

function loadIndex(indexPath: string): RelayStationIndex {
  const parsed = readJsonSafe(indexPath) as Partial<RelayStationIndex> | null;
  const stations = parsed && typeof parsed === "object" && Array.isArray(parsed.stations)
    ? parsed.stations.filter((e): e is RelayStationIndexEntry => Boolean(e && typeof e === "object" && typeof e.id === "string"))
    : [];
  return { version: 2, stations };
}

function saveIndex(relaysDir: string, indexPath: string, stations: RelayStationIndexEntry[]): void {
  fs.mkdirSync(relaysDir, { recursive: true, mode: 0o700 });
  atomicWritePrivateFile(indexPath, JSON.stringify({ version: 2, stations }, null, 2), 0o600);
}

function inferNetworkClass(entry: RelayStationIndexEntry): ModelNetworkClass {
  if (entry.networkClass === "loopback" || entry.networkClass === "owner-private" || entry.networkClass === "public-https") {
    return entry.networkClass;
  }
  try { return validateAndClassifyRelayUrl(entry.baseUrl).networkClass; } catch { return "public-https"; }
}

function toSummary(entry: RelayStationIndexEntry): RelayStationSummary {
  const root = entry.baseUrl;
  const networkClass = inferNetworkClass(entry);
  const src = entry.importSource;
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
    claudeAuthField: normalizeClaudeAuth(entry.claudeAuthField),
    targets: normalizeTargets(entry.targets),
    appliedTargets: normalizeTargets(entry.appliedTargets),
    discoveredModels: Array.isArray(entry.discoveredModels) ? entry.discoveredModels : [],
    lastTestedAt: typeof entry.lastTestedAt === "number" ? entry.lastTestedAt : null,
    lastTestOk: typeof entry.lastTestOk === "boolean" ? entry.lastTestOk : null,
    lastTestError: typeof entry.lastTestError === "string" ? entry.lastTestError : null,
    syncedModelGateway: Boolean(entry.syncedModelGateway),
    syncedRelayQuota: Boolean(entry.syncedRelayQuota),
    kind: normalizeKind(entry.kind, networkClass),
    adapter: normalizeAdapter(entry.adapter),
    networkClass,
    scopes: normalizeScopes(entry.scopes),
    credentialRevision: entryRevision(entry),
    encryptedAtRest: entry.encryptedAtRest !== false,
    managementConfigured: Boolean(entry.managementConfigured && entry.managementUserId && entryMgmtRevision(entry) >= 1),
    managementUserId: entry.managementConfigured && typeof entry.managementUserId === "string" ? entry.managementUserId : null,
    maskedManagementToken: entry.managementConfigured && typeof entry.maskedManagementToken === "string" ? entry.maskedManagementToken : null,
    managementCredentialRevision: entryMgmtRevision(entry),
    boundNewApiToken: entry.boundNewApiToken && typeof entry.boundNewApiToken === "object"
      ? {
          tokenId: String(entry.boundNewApiToken.tokenId),
          name: String(entry.boundNewApiToken.name),
          group: typeof entry.boundNewApiToken.group === "string" ? entry.boundNewApiToken.group : null,
          boundAt: Number(entry.boundNewApiToken.boundAt) || 0,
        }
      : null,
    importSource: src && typeof src === "object"
      ? {
          sourceType: src.sourceType,
          originLabel: src.originLabel,
          candidateId: src.candidateId,
          importedAt: src.importedAt,
          lastSyncedAt: src.lastSyncedAt ?? null,
        }
      : null,
    createdAt: Number(entry.createdAt) || 0,
    updatedAt: Number(entry.updatedAt) || 0,
  };
}

function findOwnedEntry(index: RelayStationIndex, stationId: string, opts: RelayStationsOptions): RelayStationIndexEntry {
  const owner = resolveOwnerScope(opts);
  const entry = index.stations.find((item) => item.id === stationId && entryOwnerScope(item) === owner);
  if (!entry) throw new ProviderAccountError(404, "station_not_found", `Relay station "${stationId}" not found`);
  return entry;
}

function readStationSecretOrThrow(
  paths: ReturnType<typeof resolveRelayPaths>,
  index: RelayStationIndex,
  entry: RelayStationIndexEntry,
  opts: RelayStationsOptions,
): string {
  const binding: RelaySecretBinding = {
    ownerScope: entryOwnerScope(entry),
    accountId: entry.id,
    keyRole: "api_key",
    credentialRevision: entryRevision(entry),
  };
  const res = readRelaySecretFileWithMigration(paths.secretPath(entry.id), binding, { masterSecret: opts.masterSecret });
  if (!res) throw new ProviderAccountError(500, "missing_station_secret", "Stored relay station API key is missing");
  if (res.migrated && entry.encryptedAtRest !== true) {
    saveIndex(paths.relaysDir, paths.indexPath, index.stations.map((i) => (i.id === entry.id ? { ...i, encryptedAtRest: true } : i)));
  }
  return res.apiKey;
}

export function getAgyRelayStatus(opts: RelayStationsOptions = {}): AgyRelayStatus {
  const active = readAgyRelayActiveWithMigration(resolveRelayPaths(opts).agyActivePath, { masterSecret: opts.masterSecret });
  if (!active || !active.enabled || !active.apiKey || !active.baseUrl) {
    return { enabled: false, stationId: null, label: null, baseUrl: null, defaultModel: null, maskedApiKey: null, updatedAt: active?.updatedAt ?? null };
  }
  return {
    enabled: true,
    stationId: active.stationId,
    label: active.label || null,
    baseUrl: active.baseUrl,
    defaultModel: active.defaultModel,
    maskedApiKey: maskRelayApiKey(active.apiKey),
    updatedAt: active.updatedAt,
  };
}

export function resolveActiveAgyRelayEnv(opts: { dataDir?: string; masterSecret?: Buffer } = {}): Record<string, string> {
  const active = readAgyRelayActiveWithMigration(resolveRelayPaths({ dataDir: opts.dataDir }).agyActivePath, { masterSecret: opts.masterSecret });
  if (!active || !active.enabled || !active.apiKey || !active.baseUrl) return {};
  const out: Record<string, string> = { GEMINI_API_KEY: active.apiKey, GOOGLE_GEMINI_BASE_URL: active.baseUrl };
  if (active.defaultModel) out.GEMINI_MODEL = active.defaultModel;
  return out;
}

export function setAgyRelayEnabled(enabled: boolean, opts: RelayStationsOptions = {}): AgyRelayStatus {
  const paths = resolveRelayPaths(opts);
  const now = opts.now ?? Date.now();
  const existing = readAgyRelayActiveWithMigration(paths.agyActivePath, { masterSecret: opts.masterSecret });
  if (!enabled) {
    if (existing) writeAgyRelayActiveV2(paths.agyActivePath, { ...existing, enabled: false, updatedAt: now }, { masterSecret: opts.masterSecret });
    return getAgyRelayStatus(opts);
  }
  if (!existing || !existing.apiKey || !existing.baseUrl) {
    throw new ProviderAccountError(404, "agy_relay_not_configured", "No saved AGY relay configuration to enable");
  }
  writeAgyRelayActiveV2(paths.agyActivePath, { ...existing, enabled: true, updatedAt: now }, { masterSecret: opts.masterSecret });
  return getAgyRelayStatus(opts);
}

/** Internal helper for localCliDiscovery to inspect owner stations with fingerprints. */
export function listRelayStationIndexEntries(opts: RelayStationsOptions = {}): RelayStationIndexEntry[] {
  const owner = resolveOwnerScope(opts);
  return loadIndex(resolveRelayPaths(opts).indexPath).stations.filter((e) => entryOwnerScope(e) === owner);
}

export function listRelayStations(opts: RelayStationsOptions = {}): { stations: RelayStationSummary[]; agyRelay: AgyRelayStatus } {
  return { stations: listRelayStationIndexEntries(opts).map(toSummary), agyRelay: getAgyRelayStatus(opts) };
}

export function createRelayStation(
  input: CreateRelayStationInput,
  opts: RelayStationsOptions = {},
): { station: RelayStationSummary; stations: RelayStationSummary[]; agyRelay: AgyRelayStatus } {
  const canonical = validateAndClassifyRelayUrl(input.baseUrl, input.networkClass);
  const baseUrl = canonical.baseUrl.replace(/\/v1$/i, "").replace(/\/+$/, "");
  const apiKey = validateApiKey(input.apiKey);
  const ownerUserId = resolveOwnerScope(opts);
  const paths = resolveRelayPaths(opts);
  const now = opts.now ?? Date.now();
  const id = `relay-${crypto.randomUUID().slice(0, 8)}`;

  writeRelaySecretFileV2(
    paths.secretPath(id),
    apiKey,
    { ownerScope: ownerUserId, accountId: id, keyRole: "api_key", credentialRevision: 1 },
    { masterSecret: opts.masterSecret },
  );

  const entry: RelayStationIndexEntry = {
    id,
    ownerUserId,
    name: (input.name?.trim() || new URL(baseUrl).host || "Relay").slice(0, 80),
    baseUrl,
    maskedApiKey: maskRelayApiKey(apiKey),
    defaultModel: normalizeDefaultModel(input.defaultModel),
    wireApi: input.wireApi === "chat" ? "chat" : "responses",
    claudeAuthField: normalizeClaudeAuth(input.claudeAuthField),
    targets: normalizeTargets(input.targets),
    appliedTargets: [],
    discoveredModels: [],
    lastTestedAt: null,
    lastTestOk: null,
    lastTestError: null,
    syncedModelGateway: false,
    syncedRelayQuota: false,
    kind: normalizeKind(input.kind, canonical.networkClass),
    adapter: normalizeAdapter(input.adapter),
    networkClass: canonical.networkClass,
    scopes: normalizeScopes(input.scopes),
    credentialRevision: 1,
    encryptedAtRest: true,
    managementConfigured: false,
    managementUserId: null,
    maskedManagementToken: null,
    managementCredentialRevision: 0,
    boundNewApiToken: input.boundNewApiToken ?? null,
    importSource: input.importSource ?? null,
    createdAt: now,
    updatedAt: now,
  };
  saveIndex(paths.relaysDir, paths.indexPath, [...loadIndex(paths.indexPath).stations, entry]);
  return { station: toSummary(entry), ...listRelayStations(opts) };
}

export function updateRelayStation(
  stationId: string,
  input: UpdateRelayStationInput,
  opts: RelayStationsOptions = {},
): { station: RelayStationSummary; stations: RelayStationSummary[]; agyRelay: AgyRelayStatus } {
  const safeId = assertValidId(stationId);
  const paths = resolveRelayPaths(opts);
  const index = loadIndex(paths.indexPath);
  const existing = findOwnedEntry(index, safeId, opts);
  const canonical = input.baseUrl !== undefined || input.networkClass !== undefined
    ? validateAndClassifyRelayUrl(input.baseUrl ?? existing.baseUrl, input.networkClass)
    : null;
  const nextBaseUrl = canonical ? canonical.baseUrl.replace(/\/v1$/i, "").replace(/\/+$/, "") : existing.baseUrl;
  const nextNetworkClass = canonical ? canonical.networkClass : inferNetworkClass(existing);

  let nextMasked = existing.maskedApiKey;
  let nextRevision = entryRevision(existing);
  let nextEncrypted = existing.encryptedAtRest !== false;
  if (typeof input.apiKey === "string" && input.apiKey.trim().length > 0) {
    const apiKey = validateApiKey(input.apiKey);
    nextRevision += 1;
    writeRelaySecretFileV2(
      paths.secretPath(safeId),
      apiKey,
      { ownerScope: entryOwnerScope(existing), accountId: safeId, keyRole: "api_key", credentialRevision: nextRevision },
      { masterSecret: opts.masterSecret },
    );
    nextMasked = maskRelayApiKey(apiKey);
    nextEncrypted = true;
  }

  const updated: RelayStationIndexEntry = {
    ...existing,
    name: input.name !== undefined && input.name.trim() ? input.name.trim().slice(0, 80) : existing.name,
    baseUrl: nextBaseUrl,
    maskedApiKey: nextMasked,
    defaultModel: input.defaultModel === undefined ? existing.defaultModel : normalizeDefaultModel(input.defaultModel),
    wireApi: input.wireApi === undefined ? existing.wireApi : input.wireApi === "chat" ? "chat" : "responses",
    claudeAuthField: input.claudeAuthField === undefined ? existing.claudeAuthField : normalizeClaudeAuth(input.claudeAuthField),
    targets: input.targets !== undefined ? normalizeTargets(input.targets) : existing.targets,
    kind: input.kind !== undefined ? normalizeKind(input.kind, nextNetworkClass) : normalizeKind(existing.kind, nextNetworkClass),
    adapter: input.adapter !== undefined ? normalizeAdapter(input.adapter) : normalizeAdapter(existing.adapter),
    networkClass: nextNetworkClass,
    scopes: input.scopes !== undefined ? normalizeScopes(input.scopes) : normalizeScopes(existing.scopes),
    credentialRevision: nextRevision,
    encryptedAtRest: nextEncrypted,
    importSource: input.importSource !== undefined ? input.importSource : (existing.importSource ?? null),
    updatedAt: opts.now ?? Date.now(),
  };

  saveIndex(paths.relaysDir, paths.indexPath, index.stations.map((e) => (e.id === safeId ? updated : e)));
  return { station: toSummary(updated), ...listRelayStations(opts) };
}

export function deleteRelayStation(
  stationId: string,
  opts: RelayStationsOptions = {},
): { stations: RelayStationSummary[]; agyRelay: AgyRelayStatus } {
  const safeId = assertValidId(stationId);
  const paths = resolveRelayPaths(opts);
  const index = loadIndex(paths.indexPath);
  findOwnedEntry(index, safeId, opts);
  const secretFile = paths.secretPath(safeId);
  if (fs.existsSync(secretFile)) fs.unlinkSync(secretFile);
  const mgmtSecretFile = paths.managementSecretPath(safeId);
  if (fs.existsSync(mgmtSecretFile)) fs.unlinkSync(mgmtSecretFile);

  const agyActive = readAgyRelayActiveWithMigration(paths.agyActivePath, { masterSecret: opts.masterSecret });
  if (agyActive && agyActive.stationId === safeId) {
    writeAgyRelayActiveV2(paths.agyActivePath, { ...agyActive, enabled: false, stationId: null, updatedAt: opts.now ?? Date.now() }, { masterSecret: opts.masterSecret });
  }
  saveIndex(paths.relaysDir, paths.indexPath, index.stations.filter((e) => e.id !== safeId));
  return listRelayStations(opts);
}

/**
 * Server-side scoped credential lease for Phase 2 consumers (Direct Model Gateway,
 * Image Studio, Voice, Relay Quota). Never expose returned `apiKey` over HTTP.
 */
export function resolveRelayStationCredential(
  stationId: string,
  opts: RelayStationsOptions & { userId?: string; requiredScope?: RelayScopeId } = {},
): { station: RelayStationSummary; apiKey: string; credentialRevision: number; networkClass: ModelNetworkClass } {
  const scopedOpts: RelayStationsOptions = { ...opts, ...(opts.userId ? { ownerUserId: opts.userId } : {}) };
  const safeId = assertValidId(stationId);
  const paths = resolveRelayPaths(scopedOpts);
  const index = loadIndex(paths.indexPath);
  const entry = findOwnedEntry(index, safeId, scopedOpts);
  const summary = toSummary(entry);
  if (opts.requiredScope && !summary.scopes.includes(opts.requiredScope)) {
    throw new ProviderAccountError(403, "scope_not_permitted", `Provider account does not allow scope "${opts.requiredScope}"`);
  }
  const apiKey = readStationSecretOrThrow(paths, index, entry, scopedOpts);
  return { station: summary, apiKey, credentialRevision: summary.credentialRevision, networkClass: summary.networkClass };
}

export function setRelayStationManagementCredential(
  stationId: string,
  input: { managementUserId?: string | null; managementToken?: string | null; clear?: boolean },
  opts: RelayStationsOptions = {},
): { station: RelayStationSummary; stations: RelayStationSummary[]; agyRelay: AgyRelayStatus } {
  const safeId = assertValidId(stationId);
  const paths = resolveRelayPaths(opts);
  const index = loadIndex(paths.indexPath);
  const existing = findOwnedEntry(index, safeId, opts);
  const mgmtPath = paths.managementSecretPath(safeId);
  const now = opts.now ?? Date.now();
  if (input.clear === true) {
    if (fs.existsSync(mgmtPath)) fs.unlinkSync(mgmtPath);
    const cleared: RelayStationIndexEntry = { ...existing, managementConfigured: false, managementUserId: null, maskedManagementToken: null, updatedAt: now };
    saveIndex(paths.relaysDir, paths.indexPath, index.stations.map((e) => (e.id === safeId ? cleared : e)));
    return { station: toSummary(cleared), ...listRelayStations(opts) };
  }
  const hasNewToken = typeof input.managementToken === "string" && input.managementToken.trim().length > 0;
  const nextUserId = input.managementUserId !== undefined && input.managementUserId !== null
    ? validateManagementUserId(input.managementUserId)
    : existing.managementUserId ? validateManagementUserId(existing.managementUserId) : null;
  if (!nextUserId) throw new ProviderAccountError(400, "invalid_management_user_id", "Please provide a valid NewAPI management user ID");
  let nextMgmtRev = entryMgmtRevision(existing);
  let nextMasked = existing.managementConfigured ? (existing.maskedManagementToken ?? null) : null;
  if (hasNewToken) {
    const token = validateManagementToken(input.managementToken);
    nextMgmtRev += 1;
    writeRelaySecretFileV2(mgmtPath, token, { ownerScope: entryOwnerScope(existing), accountId: safeId, keyRole: "management_token", credentialRevision: nextMgmtRev }, { masterSecret: opts.masterSecret });
    nextMasked = maskRelayApiKey(token);
  } else if (!existing.managementConfigured || nextMgmtRev < 1 || !fs.existsSync(mgmtPath)) {
    throw new ProviderAccountError(400, "invalid_management_token", "Please provide a valid management access token");
  }
  const updated: RelayStationIndexEntry = { ...existing, managementConfigured: true, managementUserId: nextUserId, maskedManagementToken: nextMasked, managementCredentialRevision: nextMgmtRev, updatedAt: now };
  saveIndex(paths.relaysDir, paths.indexPath, index.stations.map((e) => (e.id === safeId ? updated : e)));
  return { station: toSummary(updated), ...listRelayStations(opts) };
}

export function resolveRelayStationManagementCredential(
  stationId: string,
  opts: RelayStationsOptions & { userId?: string } = {},
): { station: RelayStationSummary; managementUserId: string; managementToken: string; managementCredentialRevision: number; networkClass: ModelNetworkClass } {
  const scopedOpts: RelayStationsOptions = { ...opts, ...(opts.userId ? { ownerUserId: opts.userId } : {}) };
  const safeId = assertValidId(stationId);
  const paths = resolveRelayPaths(scopedOpts);
  const entry = findOwnedEntry(loadIndex(paths.indexPath), safeId, scopedOpts);
  const summary = toSummary(entry);
  const mgmtRev = entryMgmtRevision(entry);
  if (!summary.managementConfigured || !summary.managementUserId || mgmtRev < 1) {
    throw new ProviderAccountError(400, "management_credential_required", "Configure a NewAPI management user ID and access token first");
  }
  const binding: RelaySecretBinding = { ownerScope: entryOwnerScope(entry), accountId: entry.id, keyRole: "management_token", credentialRevision: mgmtRev };
  const res = readRelaySecretFileWithMigration(paths.managementSecretPath(entry.id), binding, { masterSecret: scopedOpts.masterSecret });
  if (!res) throw new ProviderAccountError(400, "management_credential_required", "Stored management access token is missing");
  return { station: summary, managementUserId: summary.managementUserId, managementToken: res.apiKey, managementCredentialRevision: mgmtRev, networkClass: summary.networkClass };
}

export function bindRelayStationApiKey(
  stationId: string,
  input: { apiKey: string; boundNewApiToken: RelayBoundNewApiTokenSummary },
  opts: RelayStationsOptions = {},
): { station: RelayStationSummary; stations: RelayStationSummary[]; agyRelay: AgyRelayStatus } {
  const safeId = assertValidId(stationId);
  const apiKey = validateApiKey(input.apiKey);
  const paths = resolveRelayPaths(opts);
  const index = loadIndex(paths.indexPath);
  const existing = findOwnedEntry(index, safeId, opts);
  const nextRevision = entryRevision(existing) + 1;
  writeRelaySecretFileV2(paths.secretPath(safeId), apiKey, { ownerScope: entryOwnerScope(existing), accountId: safeId, keyRole: "api_key", credentialRevision: nextRevision }, { masterSecret: opts.masterSecret });
  const updated: RelayStationIndexEntry = { ...existing, maskedApiKey: maskRelayApiKey(apiKey), credentialRevision: nextRevision, encryptedAtRest: true, boundNewApiToken: input.boundNewApiToken, updatedAt: opts.now ?? Date.now() };
  saveIndex(paths.relaysDir, paths.indexPath, index.stations.map((e) => (e.id === safeId ? updated : e)));
  return { station: toSummary(updated), ...listRelayStations(opts) };
}

export function recordAppliedRelayTargets(stationId: string, appliedTargetsInput: RelayTargetId[], opts: RelayStationsOptions = {}): void {
  const safeId = assertValidId(stationId);
  const added = normalizeTargets(appliedTargetsInput);
  if (added.length === 0) return;
  const paths = resolveRelayPaths(opts);
  const owner = resolveOwnerScope(opts);
  const now = opts.now ?? Date.now();
  saveIndex(paths.relaysDir, paths.indexPath, loadIndex(paths.indexPath).stations.map((entry) =>
    entry.id === safeId && entryOwnerScope(entry) === owner
      ? { ...entry, appliedTargets: [...new Set([...normalizeTargets(entry.appliedTargets), ...added])], updatedAt: now }
      : entry,
  ));
}

export function getRelayStationSecretForSync(
  stationId: string,
  opts: RelayStationsOptions = {},
): { entry: RelayStationSummary; apiKey: string } {
  const resolved = resolveRelayStationCredential(stationId, opts);
  return { entry: resolved.station, apiKey: resolved.apiKey };
}

export function markRelayStationSynced(
  stationId: string,
  flags: { modelGateway?: boolean; relayQuota?: boolean },
  opts: RelayStationsOptions = {},
): void {
  const paths = resolveRelayPaths(opts);
  const owner = resolveOwnerScope(opts);
  const stations = loadIndex(paths.indexPath).stations.map((entry) =>
    entry.id === stationId && entryOwnerScope(entry) === owner
      ? {
          ...entry,
          syncedModelGateway: flags.modelGateway ?? entry.syncedModelGateway,
          syncedRelayQuota: flags.relayQuota ?? entry.syncedRelayQuota,
          updatedAt: opts.now ?? Date.now(),
        }
      : entry,
  );
  saveIndex(paths.relaysDir, paths.indexPath, stations);
}

export function applyRelayStation(
  stationId: string,
  targetsInput: RelayTargetId[],
  opts: RelayStationsOptions = {},
): { appliedTargets: RelayTargetId[]; warnings: string[]; stations: RelayStationSummary[]; agyRelay: AgyRelayStatus } {
  const safeId = assertValidId(stationId);
  const targets = normalizeTargets(targetsInput);
  if (targets.length === 0) throw new ProviderAccountError(400, "invalid_targets", "Select at least one target CLI");
  const paths = resolveRelayPaths(opts);
  const now = opts.now ?? Date.now();
  const index = loadIndex(paths.indexPath);
  const entry = findOwnedEntry(index, safeId, opts);
  const apiKey = readStationSecretOrThrow(paths, index, entry, opts);
  const codexOpts: CodexAccountsOptions = { ...(opts.dataDir ? { dataDir: opts.dataDir } : {}), ...opts.codexOptions, now };
  const claudeOpts: ClaudeAccountsOptions = { ...(opts.dataDir ? { dataDir: opts.dataDir } : {}), ...opts.claudeOptions, now };
  const appliedTargets: RelayTargetId[] = [];

  if (targets.includes("codex")) {
    const saved = addCodexRelayAccount({ label: entry.name, baseUrl: normalizeRelayCodexUrl(entry.baseUrl), apiKey, wireApi: entry.wireApi, defaultModel: entry.defaultModel }, codexOpts);
    switchCodexAccount(saved.accountId, codexOpts);
    appliedTargets.push("codex");
  }
  if (targets.includes("claude-code")) {
    const saved = addClaudeRelayAccount({ label: entry.name, baseUrl: normalizeRelayClaudeUrl(entry.baseUrl), apiKey, authField: entry.claudeAuthField, defaultModel: entry.defaultModel }, claudeOpts);
    switchClaudeAccount(saved.accountId, claudeOpts);
    appliedTargets.push("claude-code");
  }
  if (targets.includes("agy")) {
    const prevAgy = readAgyRelayActiveWithMigration(paths.agyActivePath, { masterSecret: opts.masterSecret });
    writeAgyRelayActiveV2(
      paths.agyActivePath,
      { enabled: true, stationId: entry.id, label: entry.name, baseUrl: normalizeRelayAgyUrl(entry.baseUrl), apiKey, defaultModel: entry.defaultModel, updatedAt: now, revision: (prevAgy?.revision ?? 0) + 1 },
      { masterSecret: opts.masterSecret },
    );
    appliedTargets.push("agy");
  }

  saveIndex(paths.relaysDir, paths.indexPath, index.stations.map((i) => (i.id === safeId ? { ...i, targets, appliedTargets, updatedAt: now } : i)));
  return { appliedTargets, warnings: [], ...listRelayStations(opts) };
}

export async function discoverRelayModels(
  stationId: string,
  opts: RelayStationsOptions = {},
): Promise<{ ok: boolean; models: string[]; error: string | null; station: RelayStationSummary; stations: RelayStationSummary[]; agyRelay: AgyRelayStatus }> {
  const safeId = assertValidId(stationId);
  const paths = resolveRelayPaths(opts);
  const now = opts.now ?? Date.now();
  const index = loadIndex(paths.indexPath);
  const existing = findOwnedEntry(index, safeId, opts);
  const apiKey = readStationSecretOrThrow(paths, index, existing, opts);
  const fetchResult = await fetchRelayModelsSafe({
    modelsUrl: `${normalizeRelayCodexUrl(existing.baseUrl)}/models`,
    apiKey,
    networkClass: inferNetworkClass(existing),
    fetchFn: opts.fetchFn,
    lookupFn: opts.lookupFn,
  });

  const updated: RelayStationIndexEntry = {
    ...existing,
    discoveredModels: fetchResult.ok ? fetchResult.models : existing.discoveredModels,
    lastTestedAt: now,
    lastTestOk: fetchResult.ok,
    lastTestError: fetchResult.error,
    updatedAt: now,
  };
  saveIndex(paths.relaysDir, paths.indexPath, index.stations.map((i) => (i.id === safeId ? updated : i)));
  return { ok: fetchResult.ok, models: fetchResult.ok ? fetchResult.models : updated.discoveredModels, error: fetchResult.error, station: toSummary(updated), ...listRelayStations(opts) };
}
