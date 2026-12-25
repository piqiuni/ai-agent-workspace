import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicWritePrivateFile } from "../accounts/agyAccounts.js";
import { getUserSetting, setUserSetting } from "../db.js";
import { parseJsonStripBom } from "../jsonBom.js";
import { env } from "../env.js";
import {
  type RelayQuotaAdapterId,
  type RelayQuotaListResponse,
  type RelayQuotaMonitorConfig,
  type RelayQuotaSnapshot,
} from "./types.js";

const SETTINGS_KEY = "usage_relay_quotas_v1";
const MAX_MONITORS = 12;
const MAX_NAME = 80;
const MAX_URL = 2_048;
const MAX_API_KEY = 4_096;
const MAX_RESPONSE_BYTES = 256 * 1_024;
const MIN_REFRESH_SEC = 30;
const MAX_REFRESH_SEC = 3_600;
const FETCH_TIMEOUT_MS = 8_000;
const ID_RE = /^relay-[a-z0-9-]{4,64}$/;

export class RelayQuotaError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "RelayQuotaError";
  }
}

interface StoredMonitor {
  id: string;
  name: string;
  adapter: RelayQuotaAdapterId;
  baseUrl: string;
  refreshIntervalSec: number;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

interface StoredSecret {
  apiKey: string;
}

const snapshotCache = new Map<string, Map<string, RelayQuotaSnapshot>>();
const inFlightRefreshes = new Map<string, Promise<RelayQuotaSnapshot>>();

function cacheKey(userId: string): string {
  return userId;
}

function parseStored(raw: string | null): StoredMonitor[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const monitors: StoredMonitor[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (
      typeof record.id !== "string" ||
      !ID_RE.test(record.id) ||
      typeof record.name !== "string" ||
      !record.name.trim() ||
      typeof record.baseUrl !== "string" ||
      typeof record.refreshIntervalSec !== "number" ||
      typeof record.enabled !== "boolean" ||
      record.adapter !== "sub2api"
    ) {
      continue;
    }
    monitors.push({
      id: record.id,
      name: record.name.trim().slice(0, MAX_NAME),
      adapter: "sub2api",
      baseUrl: record.baseUrl,
      refreshIntervalSec: Math.max(
        MIN_REFRESH_SEC,
        Math.min(MAX_REFRESH_SEC, Math.round(record.refreshIntervalSec)),
      ),
      enabled: record.enabled,
      createdAt: Number(record.createdAt) || 0,
      updatedAt: Number(record.updatedAt) || 0,
    });
  }
  return monitors.slice(0, MAX_MONITORS);
}

function readMonitors(userId: string): StoredMonitor[] {
  return parseStored(getUserSetting(userId, SETTINGS_KEY));
}

function writeMonitors(userId: string, monitors: readonly StoredMonitor[]): void {
  setUserSetting(userId, SETTINGS_KEY, JSON.stringify(monitors.slice(0, MAX_MONITORS)));
}

function safeUserId(userId: string): string {
  return crypto.createHash("sha256").update(userId).digest("hex").slice(0, 32);
}

function secretDir(userId: string): string {
  return path.join(env.dataDir, "relay-quota-secrets", safeUserId(userId));
}

function secretPath(userId: string, monitorId: string): string {
  return path.join(secretDir(userId), `${monitorId}.json`);
}

function readSecret(userId: string, monitorId: string): StoredSecret | null {
  try {
    const parsed = parseJsonStripBom(fs.readFileSync(secretPath(userId, monitorId), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const key = (parsed as Record<string, unknown>).apiKey;
    return typeof key === "string" && key.trim() ? { apiKey: key.trim() } : null;
  } catch {
    return null;
  }
}

function writeSecret(userId: string, monitorId: string, apiKey: string): void {
  fs.mkdirSync(secretDir(userId), { recursive: true, mode: 0o700 });
  atomicWritePrivateFile(
    secretPath(userId, monitorId),
    JSON.stringify({ apiKey }, null, 2),
    0o600,
  );
}

function deleteSecret(userId: string, monitorId: string): void {
  try {
    fs.unlinkSync(secretPath(userId, monitorId));
  } catch {
    /* already absent */
  }
}

function maskSecret(apiKey: string): string {
  const text = apiKey.trim();
  if (text.length <= 8) return "••••";
  return `••••${text.slice(-4)}`;
}

function publicMonitor(userId: string, monitor: StoredMonitor): RelayQuotaMonitorConfig {
  const secret = readSecret(userId, monitor.id);
  return {
    id: monitor.id,
    name: monitor.name,
    adapter: monitor.adapter,
    baseUrl: monitor.baseUrl,
    refreshIntervalSec: monitor.refreshIntervalSec,
    enabled: monitor.enabled,
    secretConfigured: Boolean(secret),
    maskedSecret: secret ? maskSecret(secret.apiKey) : null,
    createdAt: monitor.createdAt,
    updatedAt: monitor.updatedAt,
  };
}

function validateName(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new RelayQuotaError(400, "invalid_name", "Monitor name must be a string");
  }
  const name = raw.trim();
  if (!name || name.length > MAX_NAME || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new RelayQuotaError(400, "invalid_name", `Monitor name must be 1..${MAX_NAME} printable characters`);
  }
  return name;
}

function validateRelayBaseUrl(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new RelayQuotaError(400, "invalid_url", "Base URL must be a string");
  }
  const value = raw.trim();
  if (!value || value.length > MAX_URL || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new RelayQuotaError(400, "invalid_url", "Base URL is invalid or too long");
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new RelayQuotaError(400, "invalid_url", "Base URL is not a valid URL");
  }
  if (parsed.username || parsed.password) {
    throw new RelayQuotaError(400, "invalid_url", "Base URL must not contain credentials");
  }
  if (parsed.hash) {
    throw new RelayQuotaError(400, "invalid_url", "Base URL must not contain a fragment");
  }
  if (parsed.search) {
    throw new RelayQuotaError(400, "invalid_url", "Base URL must not contain query parameters");
  }
  if (parsed.protocol === "https:") return parsed.toString();
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const loopback = host === "localhost" || host === "127.0.0.1" || host === "::1";
  if (parsed.protocol === "http:" && loopback) return parsed.toString();
  throw new RelayQuotaError(
    400,
    "invalid_url",
    "Base URL must use https:// or loopback http://127.0.0.1 / http://localhost",
  );
}

function validateRefresh(raw: unknown, fallback: number): number {
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < MIN_REFRESH_SEC || value > MAX_REFRESH_SEC) {
    throw new RelayQuotaError(
      400,
      "invalid_refresh_interval",
      `refreshIntervalSec must be ${MIN_REFRESH_SEC}..${MAX_REFRESH_SEC}`,
    );
  }
  return value;
}

function validateApiKey(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") {
    throw new RelayQuotaError(400, "invalid_api_key", "apiKey must be a string");
  }
  const key = raw.trim();
  if (!key || key.length > MAX_API_KEY || /[\u0000-\u001f\u007f]/.test(key)) {
    throw new RelayQuotaError(400, "invalid_api_key", "apiKey is empty, too long, or contains control characters");
  }
  return key;
}

function snapshotFor(userId: string, monitor: StoredMonitor, now: number): RelayQuotaSnapshot {
  const cached = snapshotCache.get(cacheKey(userId))?.get(monitor.id);
  if (!cached) {
    return {
      configId: monitor.id,
      status: "unknown",
      account: null,
      currency: null,
      remaining: null,
      used: null,
      limit: null,
      resetAt: null,
      sampledAt: null,
      stale: false,
      errorCode: null,
      error: null,
    };
  }
  const stale =
    cached.sampledAt !== null &&
    now - cached.sampledAt > Math.max(monitor.refreshIntervalSec * 2, 120) * 1_000;
  return { ...cached, stale };
}

export function listRelayQuotas(userId: string, now = Date.now()): RelayQuotaListResponse {
  const monitors = readMonitors(userId);
  return {
    monitors: monitors.map((monitor) => publicMonitor(userId, monitor)),
    snapshots: monitors.map((monitor) => snapshotFor(userId, monitor, now)),
  };
}

export function updateRelayQuotaMonitor(
  userId: string,
  input: unknown,
  now = Date.now(),
): RelayQuotaMonitorConfig {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new RelayQuotaError(400, "invalid_request", "Relay monitor payload must be an object");
  }
  const body = input as Record<string, unknown>;
  const allowed = new Set([
    "id",
    "name",
    "adapter",
    "baseUrl",
    "refreshIntervalSec",
    "enabled",
    "apiKey",
    "clearApiKey",
  ]);
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) {
      throw new RelayQuotaError(400, "invalid_request", `Unknown relay monitor field "${key}"`);
    }
  }
  if (body.adapter !== "sub2api") {
    throw new RelayQuotaError(400, "unsupported_adapter", "Only the sub2api adapter is currently supported");
  }
  const monitors = readMonitors(userId);
  const requestedId =
    typeof body.id === "string" && body.id.trim() ? body.id.trim() : null;
  let existing: StoredMonitor | undefined;
  if (requestedId) {
    if (!ID_RE.test(requestedId)) {
      throw new RelayQuotaError(400, "invalid_id", "Monitor ID is invalid");
    }
    existing = monitors.find((entry) => entry.id === requestedId);
    if (!existing) {
      throw new RelayQuotaError(404, "not_found", "Relay monitor was not found");
    }
  }
  if (!existing && monitors.length >= MAX_MONITORS) {
    throw new RelayQuotaError(409, "limit_reached", `At most ${MAX_MONITORS} relay monitors are allowed`);
  }
  if (typeof body.enabled !== "boolean") {
    throw new RelayQuotaError(400, "invalid_enabled", "enabled must be a boolean");
  }
  if (body.clearApiKey !== undefined && typeof body.clearApiKey !== "boolean") {
    throw new RelayQuotaError(400, "invalid_clear_key", "clearApiKey must be a boolean");
  }
  const id = existing?.id ?? `relay-${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const monitor: StoredMonitor = {
    id,
    name: validateName(body.name),
    adapter: "sub2api",
    baseUrl: validateRelayBaseUrl(body.baseUrl),
    refreshIntervalSec: validateRefresh(body.refreshIntervalSec, existing?.refreshIntervalSec ?? 300),
    enabled: body.enabled,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  if (body.clearApiKey === true) deleteSecret(userId, id);
  const apiKey = validateApiKey(body.apiKey);
  if (apiKey) writeSecret(userId, id, apiKey);
  const next = existing
    ? monitors.map((entry) => (entry.id === id ? monitor : entry))
    : [...monitors, monitor];
  writeMonitors(userId, next);
  return publicMonitor(userId, monitor);
}

export function deleteRelayQuotaMonitor(userId: string, id: string): void {
  if (!ID_RE.test(id)) {
    throw new RelayQuotaError(400, "invalid_id", "Monitor ID is invalid");
  }
  const monitors = readMonitors(userId);
  if (!monitors.some((entry) => entry.id === id)) {
    throw new RelayQuotaError(404, "not_found", "Relay monitor was not found");
  }
  writeMonitors(userId, monitors.filter((entry) => entry.id !== id));
  deleteSecret(userId, id);
  snapshotCache.get(cacheKey(userId))?.delete(id);
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function nested(record: Record<string, unknown>, key: string): Record<string, unknown> | null {
  const value = record[key];
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function firstNumber(records: readonly Record<string, unknown>[], keys: readonly string[]): number | null {
  for (const record of records) {
    for (const key of keys) {
      const value = finiteNumber(record[key]);
      if (value !== null) return value;
    }
  }
  return null;
}

function firstString(records: readonly Record<string, unknown>[], keys: readonly string[]): string | null {
  for (const record of records) {
    for (const key of keys) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  return null;
}

function timestampMs(value: unknown): number | null {
  const number = finiteNumber(value);
  if (number === null || number <= 0) return null;
  return number < 100_000_000_000 ? Math.round(number * 1_000) : Math.round(number);
}

function firstTimestamp(records: readonly Record<string, unknown>[]): number | null {
  for (const record of records) {
    for (const key of ["resetAt", "resetsAt", "reset_at", "resets_at", "expiresAt", "expires_at"]) {
      const value = timestampMs(record[key]);
      if (value !== null) return value;
    }
  }
  return null;
}

function parseSub2Api(payload: unknown): RelayQuotaSnapshot {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new RelayQuotaError(502, "invalid_json", "Relay response is not a JSON object");
  }
  const root = payload as Record<string, unknown>;
  const records = [root];
  for (const key of ["data", "result", "account", "user", "quota"]) {
    const record = nested(root, key);
    if (record) records.push(record);
  }
  for (const key of ["data", "account", "user"]) {
    const outer = nested(root, key);
    if (!outer) continue;
    for (const innerKey of ["account", "user", "quota"]) {
      const inner = nested(outer, innerKey);
      if (inner) records.push(inner);
    }
  }
  const remaining = firstNumber(
    records,
    ["remaining", "remainingUsd", "remaining_usd", "balance", "credits", "available"],
  );
  const used = firstNumber(records, ["used", "usedUsd", "used_usd", "consumed", "spent"]);
  const limit = firstNumber(records, ["limit", "quota", "total", "creditLimit", "credit_limit"]);
  if (remaining === null && used === null && limit === null) {
    throw new RelayQuotaError(
      502,
      "invalid_json",
      "Relay response does not contain a recognized balance, used amount, or limit",
    );
  }
  return {
    configId: "",
    status: "ok",
    account: firstString(records, ["account", "email", "username", "name", "label"]),
    currency: firstString(records, ["currency", "unit"]),
    remaining,
    used,
    limit,
    resetAt: firstTimestamp(records),
    sampledAt: Date.now(),
    stale: false,
    errorCode: null,
    error: null,
  };
}

async function boundedBody(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        throw new RelayQuotaError(502, "response_too_large", "Relay response exceeded the size limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
}

function errorSnapshot(monitor: StoredMonitor, status: RelayQuotaSnapshot["status"], code: string, error: string, now: number): RelayQuotaSnapshot {
  return {
    configId: monitor.id,
    status,
    account: null,
    currency: null,
    remaining: null,
    used: null,
    limit: null,
    resetAt: null,
    sampledAt: now,
    stale: false,
    errorCode: code,
    error,
  };
}

async function fetchSub2Api(monitor: StoredMonitor, apiKey: string): Promise<RelayQuotaSnapshot> {
  let response: Response;
  try {
    response = await fetch(monitor.baseUrl, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${apiKey}`,
        "X-API-Key": apiKey,
      },
      redirect: "error",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (cause) {
    const text = cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);
    if (/timeout|timed out|abort/i.test(text)) {
      return errorSnapshot(monitor, "timeout", "timeout", "Relay request timed out", Date.now());
    }
    if (/certificate|tls|ssl|self[- ]signed/i.test(text)) {
      return errorSnapshot(monitor, "tls_error", "tls_error", "Relay TLS certificate validation failed", Date.now());
    }
    return errorSnapshot(monitor, "http_error", "network_error", "Relay request failed", Date.now());
  }
  if (!response.ok) {
    return errorSnapshot(
      monitor,
      "http_error",
      `http_${response.status}`,
      `Relay returned HTTP ${response.status}`,
      Date.now(),
    );
  }
  let text: string;
  try {
    text = await boundedBody(response);
  } catch (cause) {
    if (cause instanceof RelayQuotaError) {
      return errorSnapshot(monitor, "invalid_json", cause.code, cause.message, Date.now());
    }
    return errorSnapshot(monitor, "http_error", "body_read_failed", "Relay response could not be read", Date.now());
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return errorSnapshot(monitor, "invalid_json", "invalid_json", "Relay returned non-JSON content", Date.now());
  }
  try {
    const snapshot = parseSub2Api(payload);
    return { ...snapshot, configId: monitor.id };
  } catch (cause) {
    const code = cause instanceof RelayQuotaError ? cause.code : "invalid_json";
    const message = cause instanceof Error ? cause.message : "Relay returned an unsupported JSON shape";
    return errorSnapshot(monitor, "invalid_json", code, message, Date.now());
  }
}

export async function refreshRelayQuota(
  userId: string,
  id: string,
  now = Date.now(),
): Promise<RelayQuotaSnapshot> {
  if (!ID_RE.test(id)) {
    throw new RelayQuotaError(400, "invalid_id", "Monitor ID is invalid");
  }
  const monitor = readMonitors(userId).find((entry) => entry.id === id);
  if (!monitor) {
    throw new RelayQuotaError(404, "not_found", "Relay monitor was not found");
  }
  if (!monitor.enabled) {
    throw new RelayQuotaError(409, "monitor_paused", "Relay monitor is paused");
  }
  const key = `${userId}\0${id}`;
  const existing = inFlightRefreshes.get(key);
  if (existing) return existing;
  const task = (async () => {
    const secret = readSecret(userId, id);
    let snapshot: RelayQuotaSnapshot;
    if (!secret) {
      snapshot = errorSnapshot(monitor, "no_key", "no_key", "No API key is configured", now);
    } else {
      snapshot = await fetchSub2Api(monitor, secret.apiKey);
    }
    const userCache =
      snapshotCache.get(cacheKey(userId)) ?? new Map<string, RelayQuotaSnapshot>();
    userCache.set(id, snapshot);
    snapshotCache.set(cacheKey(userId), userCache);
    return snapshotFor(userId, monitor, Date.now());
  })();
  inFlightRefreshes.set(key, task);
  try {
    return await task;
  } finally {
    if (inFlightRefreshes.get(key) === task) inFlightRefreshes.delete(key);
  }
}

export function resetRelayQuotaStateForTests(): void {
  snapshotCache.clear();
  inFlightRefreshes.clear();
}
