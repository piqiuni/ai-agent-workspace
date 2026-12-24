import crypto from "node:crypto";
import net from "node:net";
import type { DatabaseSync } from "node:sqlite";
import { db } from "../db/core.js";
import { ensureUserSettingsSchema, getUserSetting, setUserSetting } from "../db/userSettings.js";
import {
  AUTOMATION_ACTION_KINDS,
  AutomationError,
  DEFAULT_APPROVAL_TTL_MS,
  DEFAULT_CDP_ENDPOINT,
  MAX_ALLOWED_HOSTS,
  MAX_APPROVAL_TTL_MS,
  isAutomationActionKind,
  isDesktopBridgeMode,
  type AutomationActionKind,
  type AutomationActionRequest,
  type AutomationApprovalRecord,
  type AutomationApprovalStatus,
  type AutomationPolicy,
  type AutomationPolicyUpdate,
} from "./types.js";

export const AUTOMATION_POLICY_SETTING_KEY = "automation_policy_v1";

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const METADATA_HOSTNAMES = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.google.com",
  "instance-data",
  "instance-data.ec2.internal",
]);
const SECRET_QUERY_KEYS = new Set([
  "key",
  "api_key",
  "apikey",
  "token",
  "access_token",
  "auth",
  "authorization",
  "secret",
  "password",
  "passwd",
  "cookie",
  "session",
  "sig",
  "signature",
]);

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

function ensureAutomationTables(database: DatabaseSync = db): void {
  ensureUserSettingsSchema(database);
  database.exec(`
CREATE TABLE IF NOT EXISTS automation_approvals (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action_kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  url TEXT,
  payload_digest TEXT NOT NULL,
  summary TEXT NOT NULL,
  reason TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'consumed', 'expired')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER,
  consumed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_automation_approvals_user_time
  ON automation_approvals(user_id, created_at DESC);
`);
}

export function defaultAutomationPolicy(): AutomationPolicy {
  return {
    readOnlyEnabled: true,
    allowScreenshots: true,
    actionsEnabled: false,
    requireApproval: true,
    cdpEndpoint: DEFAULT_CDP_ENDPOINT,
    desktopBridgeMode: "read-only",
    allowedUrlHosts: [],
    allowedActionKinds: [],
    updatedAt: 0,
  };
}

function normalizeHostPattern(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!cleaned || CONTROL_CHAR_RE.test(cleaned) || cleaned.length > 253) {
    throw new AutomationError(400, "invalid_allowlist_host", "Invalid allowlist host entry");
  }
  if (cleaned.includes("/") || cleaned.includes("://") || cleaned.includes("@") || cleaned.includes(" ")) {
    throw new AutomationError(400, "invalid_allowlist_host", "Allowlist entries must be hostnames without scheme or path");
  }
  if (cleaned === "*" || cleaned === "*.") {
    throw new AutomationError(400, "wildcard_host_forbidden", "Unbounded wildcard hosts are forbidden");
  }
  if (cleaned.startsWith("*.")) {
    const suffix = cleaned.slice(2);
    if (!suffix || suffix.includes("*") || !suffix.includes(".")) {
      throw new AutomationError(400, "invalid_allowlist_host", "Wildcard host must follow *.domain.tld format");
    }
    return `*.${suffix}`;
  }
  if (cleaned.includes("*")) {
    throw new AutomationError(400, "invalid_allowlist_host", "Wildcards are only supported as a leading *. prefix");
  }
  return cleaned;
}

function stripBrackets(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
}

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(stripBrackets(hostname));
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  if (parts.some((p) => !/^(?:0|[1-9]\d{0,2})$/.test(p))) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums as [number, number, number, number];
}

function isBlockedNonLoopbackIpv4(octets: [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0 || a >= 224) return true; // unspecified, multicast, reserved
  if (a === 10) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / cloud internal
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  return false;
}

function isBlockedNonLoopbackIpv6(rawIp: string): boolean {
  const ip = stripBrackets(rawIp);
  if (ip === "::1") return false;
  if (ip === "::" || ip.includes("%")) return true;
  if (ip.startsWith("::ffff:")) {
    const mapped = ip.slice(7);
    const octets = parseIpv4Octets(mapped);
    if (!octets) return true;
    return octets[0] === 127 ? false : isBlockedNonLoopbackIpv4(octets);
  }
  if (ip.startsWith("fc") || ip.startsWith("fd")) return true; // ULA
  if (/^fe[89ab]/.test(ip)) return true; // link-local
  if (ip.startsWith("ff")) return true; // multicast
  return false;
}

/** Validates that a CDP HTTP or WebSocket endpoint is strictly loopback-only. */
export function assertLoopbackCdpEndpoint(
  rawUrl: string,
  allowedProtocols: readonly string[] = ["http:", "https:", "ws:", "wss:"],
): URL {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || trimmed.length > 2_048) {
    throw new AutomationError(400, "invalid_cdp_endpoint", "CDP endpoint URL is invalid");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AutomationError(400, "invalid_cdp_endpoint", "CDP endpoint URL could not be parsed");
  }
  if (!allowedProtocols.includes(parsed.protocol)) {
    throw new AutomationError(400, "cdp_scheme_rejected", `CDP scheme ${parsed.protocol} is not allowed`);
  }
  if (parsed.username || parsed.password) {
    throw new AutomationError(400, "cdp_credentials_forbidden", "CDP endpoint must not contain credentials");
  }
  if (!isLoopbackHost(parsed.hostname)) {
    throw new AutomationError(
      400,
      "cdp_non_loopback_forbidden",
      "CDP endpoint must point strictly to localhost or a loopback IP literal",
    );
  }
  if (parsed.port) {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new AutomationError(400, "invalid_cdp_endpoint", "CDP endpoint port is out of range");
    }
  }
  return parsed;
}

export function matchesHostAllowlist(hostname: string, allowedHosts: readonly string[]): boolean {
  const normalized = stripBrackets(hostname);
  if (!normalized) return false;
  for (const entry of allowedHosts) {
    const pattern = entry.trim().toLowerCase().replace(/\.$/, "");
    if (!pattern) continue;
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(2);
      if (normalized.endsWith(`.${suffix}`) && normalized.length > suffix.length + 1) {
        return true;
      }
    } else if (stripBrackets(pattern) === normalized) {
      return true;
    }
  }
  return false;
}

/** Validates navigation URLs against scheme, SSRF/IP, metadata, and host allowlist policy. */
export function assertSafeNavigationUrl(
  rawUrl: string,
  allowedUrlHosts: readonly string[],
): URL {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || trimmed.length > 2_048) {
    throw new AutomationError(400, "invalid_navigation_url", "Navigation URL is invalid");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AutomationError(400, "invalid_navigation_url", "Navigation URL could not be parsed");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new AutomationError(
      403,
      "navigation_scheme_blocked",
      `Navigation scheme ${parsed.protocol} is blocked`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new AutomationError(403, "navigation_credentials_blocked", "Embedded URL credentials are forbidden");
  }
  const hostname = stripBrackets(parsed.hostname);
  if (!hostname || METADATA_HOSTNAMES.has(hostname)) {
    throw new AutomationError(403, "navigation_ssrf_blocked", "Navigation target host is blocked by SSRF guard");
  }
  if (net.isIPv4(hostname)) {
    const octets = parseIpv4Octets(hostname);
    if (!octets) {
      throw new AutomationError(403, "navigation_ssrf_blocked", "Malformed IPv4 navigation target blocked");
    }
    if (octets[0] !== 127 && isBlockedNonLoopbackIpv4(octets)) {
      throw new AutomationError(403, "navigation_ssrf_blocked", "Private or metadata IPv4 target is blocked");
    }
  } else if (net.isIPv6(hostname)) {
    if (isBlockedNonLoopbackIpv6(hostname)) {
      throw new AutomationError(403, "navigation_ssrf_blocked", "Private or reserved IPv6 target is blocked");
    }
  }
  if (!matchesHostAllowlist(hostname, allowedUrlHosts)) {
    throw new AutomationError(
      403,
      "navigation_host_not_allowed",
      `Navigation host "${hostname}" is not in the automation URL allowlist`,
    );
  }
  return parsed;
}

/** Redacts credentials, tokens, query secrets, personal home paths, and private IPv4 literals. */
export function redactAutomationText(input: string, maxChars = 0): string {
  let out = String(input ?? "");
  out = out
    .replace(/Bearer\s+[A-Za-z0-9._\-+=]+/gi, "Bearer [REDACTED]")
    .replace(/Basic\s+[A-Za-z0-9+/=]{8,}/gi, "Basic [REDACTED]")
    .replace(/\b(?:sk|pk|ghp|gho|ghu|ghs|glpat|xoxb|xoxp|AIza)[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_TOKEN]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g, "[REDACTED_JWT]")
    .replace(
      /((?:api[_-]?key|access[_-]?token|token|secret|password|passwd|cookie|authorization)["']?\s*[:=]\s*["']?)[^\s"'&,;)]+/gi,
      "$1[REDACTED]",
    )
    .replace(/[A-Za-z]:\\Users\\[^\\/:*?"<>|\r\n]+/gi, "<USER_HOME>")
    .replace(/[A-Za-z]:\/Users\/[^/:*?"<>|\r\n]+/gi, "<USER_HOME>")
    .replace(/\/Users\/[^/\s"'<>]+/g, "<USER_HOME>")
    .replace(/\/home\/[^/\s"'<>]+/g, "<USER_HOME>")
    .replace(/\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g, (match, s1, s2, s3, s4) => {
      const octets = [Number(s1), Number(s2), Number(s3), Number(s4)] as [number, number, number, number];
      if (octets.some((n) => n < 0 || n > 255)) return match;
      if (octets[0] === 127) return match;
      return isBlockedNonLoopbackIpv4(octets) ? "[PRIVATE_IP]" : match;
    });
  if (maxChars > 0 && out.length > maxChars) {
    return `${out.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
  }
  return out;
}

export function sanitizeUrlForDisplay(rawUrl: string): string {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return `${parsed.protocol}[blocked-scheme]`;
    }
    parsed.username = "";
    parsed.password = "";
    for (const key of [...parsed.searchParams.keys()]) {
      if (SECRET_QUERY_KEYS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, "REDACTED");
      }
    }
    return redactAutomationText(parsed.toString(), 512);
  } catch {
    return redactAutomationText(trimmed, 256);
  }
}

export function normalizePolicyUpdate(
  current: AutomationPolicy,
  patch: AutomationPolicyUpdate,
): AutomationPolicy {
  const next: AutomationPolicy = {
    ...current,
    allowedUrlHosts: [...current.allowedUrlHosts],
    allowedActionKinds: [...current.allowedActionKinds],
  };

  if (patch.readOnlyEnabled !== undefined) {
    if (typeof patch.readOnlyEnabled !== "boolean") {
      throw new AutomationError(400, "invalid_policy", "readOnlyEnabled must be a boolean");
    }
    next.readOnlyEnabled = patch.readOnlyEnabled;
  }
  if (patch.allowScreenshots !== undefined) {
    if (typeof patch.allowScreenshots !== "boolean") {
      throw new AutomationError(400, "invalid_policy", "allowScreenshots must be a boolean");
    }
    next.allowScreenshots = patch.allowScreenshots;
  }
  if (patch.actionsEnabled !== undefined) {
    if (typeof patch.actionsEnabled !== "boolean") {
      throw new AutomationError(400, "invalid_policy", "actionsEnabled must be a boolean");
    }
    next.actionsEnabled = patch.actionsEnabled;
  }
  if (patch.requireApproval !== undefined) {
    if (typeof patch.requireApproval !== "boolean") {
      throw new AutomationError(400, "invalid_policy", "requireApproval must be a boolean");
    }
    next.requireApproval = patch.requireApproval;
  }
  if (patch.cdpEndpoint !== undefined) {
    if (typeof patch.cdpEndpoint !== "string") {
      throw new AutomationError(400, "invalid_cdp_endpoint", "cdpEndpoint must be a string");
    }
    const validated = assertLoopbackCdpEndpoint(patch.cdpEndpoint, ["http:", "https:"]);
    next.cdpEndpoint = validated.origin;
  }
  if (patch.desktopBridgeMode !== undefined) {
    if (!isDesktopBridgeMode(patch.desktopBridgeMode)) {
      throw new AutomationError(400, "invalid_policy", "Invalid desktopBridgeMode");
    }
    next.desktopBridgeMode = patch.desktopBridgeMode;
  }
  if (patch.allowedUrlHosts !== undefined) {
    if (!Array.isArray(patch.allowedUrlHosts)) {
      throw new AutomationError(400, "invalid_policy", "allowedUrlHosts must be an array");
    }
    if (patch.allowedUrlHosts.length > MAX_ALLOWED_HOSTS) {
      throw new AutomationError(400, "invalid_policy", `allowedUrlHosts exceeds ${MAX_ALLOWED_HOSTS} entries`);
    }
    const dedup = new Set<string>();
    for (const raw of patch.allowedUrlHosts) {
      if (typeof raw !== "string") {
        throw new AutomationError(400, "invalid_allowlist_host", "Each allowlist host must be a string");
      }
      if (!raw.trim()) continue;
      dedup.add(normalizeHostPattern(raw));
    }
    next.allowedUrlHosts = [...dedup];
  }
  if (patch.allowedActionKinds !== undefined) {
    if (!Array.isArray(patch.allowedActionKinds)) {
      throw new AutomationError(400, "invalid_policy", "allowedActionKinds must be an array");
    }
    const dedup = new Set<AutomationActionKind>();
    for (const raw of patch.allowedActionKinds) {
      if (!isAutomationActionKind(raw)) {
        throw new AutomationError(
          400,
          "invalid_action_kind",
          `Action kind must be one of: ${AUTOMATION_ACTION_KINDS.join(", ")}`,
        );
      }
      dedup.add(raw);
    }
    next.allowedActionKinds = [...dedup];
  }

  next.updatedAt = Date.now();
  return next;
}

export function getAutomationPolicy(userId: string): AutomationPolicy {
  ensureAutomationTables(db);
  const raw = getUserSetting(userId, AUTOMATION_POLICY_SETTING_KEY);
  if (!raw) return defaultAutomationPolicy();
  try {
    const parsed = JSON.parse(raw) as Partial<AutomationPolicy>;
    const normalized = normalizePolicyUpdate(defaultAutomationPolicy(), {
      readOnlyEnabled: typeof parsed.readOnlyEnabled === "boolean" ? parsed.readOnlyEnabled : undefined,
      allowScreenshots: typeof parsed.allowScreenshots === "boolean" ? parsed.allowScreenshots : undefined,
      actionsEnabled: typeof parsed.actionsEnabled === "boolean" ? parsed.actionsEnabled : undefined,
      requireApproval: typeof parsed.requireApproval === "boolean" ? parsed.requireApproval : undefined,
      cdpEndpoint: typeof parsed.cdpEndpoint === "string" ? parsed.cdpEndpoint : undefined,
      desktopBridgeMode: parsed.desktopBridgeMode,
      allowedUrlHosts: Array.isArray(parsed.allowedUrlHosts) ? parsed.allowedUrlHosts : undefined,
      allowedActionKinds: Array.isArray(parsed.allowedActionKinds) ? parsed.allowedActionKinds : undefined,
    });
    normalized.updatedAt = typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0;
    return normalized;
  } catch {
    return defaultAutomationPolicy();
  }
}

export function setAutomationPolicy(userId: string, patch: AutomationPolicyUpdate): AutomationPolicy {
  ensureAutomationTables(db);
  const current = getAutomationPolicy(userId);
  const next = normalizePolicyUpdate(current, patch);
  setUserSetting(userId, AUTOMATION_POLICY_SETTING_KEY, JSON.stringify(next));
  return next;
}

export function computeActionDigest(input: {
  actionKind: AutomationActionKind;
  targetId: string;
  url?: string;
  selector?: string;
  text?: string;
  key?: string;
  deltaY?: number;
}): string {
  const canonical = JSON.stringify({
    actionKind: input.actionKind,
    targetId: input.targetId.trim(),
    url: input.url?.trim() || null,
    selector: input.selector?.trim() || null,
    text: input.text ?? null,
    key: input.key ?? null,
    deltaY: typeof input.deltaY === "number" ? input.deltaY : null,
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

function mapApprovalRow(row: Record<string, unknown>, now = Date.now()): AutomationApprovalRecord {
  const storedStatus = String(row.status) as AutomationApprovalStatus;
  const expiresAt = Number(row.expires_at);
  const effectiveStatus: AutomationApprovalStatus =
    (storedStatus === "pending" || storedStatus === "approved") && now >= expiresAt
      ? "expired"
      : storedStatus;
  return {
    id: String(row.id),
    userId: String(row.user_id),
    actionKind: String(row.action_kind) as AutomationActionKind,
    targetId: String(row.target_id),
    url: typeof row.url === "string" ? row.url : null,
    payloadDigest: String(row.payload_digest),
    summary: String(row.summary),
    reason: typeof row.reason === "string" ? row.reason : null,
    status: effectiveStatus,
    createdAt: Number(row.created_at),
    expiresAt,
    decidedAt: typeof row.decided_at === "number" ? row.decided_at : null,
    consumedAt: typeof row.consumed_at === "number" ? row.consumed_at : null,
  };
}

export function createAutomationApproval(
  userId: string,
  policy: AutomationPolicy,
  input: Omit<AutomationActionRequest, "approvalId"> & { reason?: string; ttlMs?: number },
): AutomationApprovalRecord {
  ensureAutomationTables(db);
  if (!policy.actionsEnabled) {
    throw new AutomationError(403, "automation_actions_disabled", "Automation actions are disabled by policy");
  }
  if (!policy.allowedActionKinds.includes(input.actionKind)) {
    throw new AutomationError(
      403,
      "automation_action_not_allowed",
      `Action kind "${input.actionKind}" is not allowed by policy`,
    );
  }
  const targetId = String(input.targetId ?? "").trim();
  if (!targetId || CONTROL_CHAR_RE.test(targetId) || targetId.length > 256) {
    throw new AutomationError(400, "invalid_target_id", "targetId is required");
  }
  let safeUrl: string | null = null;
  if (input.actionKind === "navigate") {
    safeUrl = assertSafeNavigationUrl(input.url ?? "", policy.allowedUrlHosts).toString();
  }
  const ttlRaw = typeof input.ttlMs === "number" && Number.isFinite(input.ttlMs) ? input.ttlMs : DEFAULT_APPROVAL_TTL_MS;
  const ttlMs = Math.max(5_000, Math.min(MAX_APPROVAL_TTL_MS, Math.floor(ttlRaw)));
  const now = Date.now();
  const id = `ap_${crypto.randomBytes(12).toString("base64url")}`;
  const digest = computeActionDigest({ ...input, targetId, url: safeUrl ?? input.url });
  const summary = redactAutomationText(
    safeUrl ? `${input.actionKind} -> ${sanitizeUrlForDisplay(safeUrl)}` : `${input.actionKind} on ${targetId}`,
    200,
  );
  const reason = input.reason ? redactAutomationText(input.reason, 300) : null;
  db.prepare(
    `INSERT INTO automation_approvals
     (id, user_id, action_kind, target_id, url, payload_digest, summary, reason, status, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
  ).run(id, userId, input.actionKind, targetId, safeUrl ? sanitizeUrlForDisplay(safeUrl) : null, digest, summary, reason, now, now + ttlMs);
  return {
    id,
    userId,
    actionKind: input.actionKind,
    targetId,
    url: safeUrl ? sanitizeUrlForDisplay(safeUrl) : null,
    payloadDigest: digest,
    summary,
    reason,
    status: "pending",
    createdAt: now,
    expiresAt: now + ttlMs,
    decidedAt: null,
    consumedAt: null,
  };
}

export function listAutomationApprovals(userId: string, limit = 30): AutomationApprovalRecord[] {
  ensureAutomationTables(db);
  const capped = Math.max(1, Math.min(100, Math.floor(limit)));
  const rows = db
    .prepare(
      `SELECT * FROM automation_approvals WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
    )
    .all(userId, capped) as Array<Record<string, unknown>>;
  const now = Date.now();
  return rows.map((row) => mapApprovalRow(row, now));
}

export function decideAutomationApproval(
  userId: string,
  approvalId: string,
  decision: "approved" | "denied",
): AutomationApprovalRecord {
  ensureAutomationTables(db);
  const now = Date.now();
  const row = db
    .prepare("SELECT * FROM automation_approvals WHERE id = ? AND user_id = ?")
    .get(approvalId, userId) as Record<string, unknown> | undefined;
  if (!row) {
    throw new AutomationError(404, "approval_not_found", "Automation approval not found");
  }
  const current = mapApprovalRow(row, now);
  if (current.status === "expired") {
    db.prepare("UPDATE automation_approvals SET status = 'expired' WHERE id = ? AND user_id = ?").run(approvalId, userId);
    throw new AutomationError(409, "approval_expired", "Automation approval has expired");
  }
  if (current.status !== "pending") {
    throw new AutomationError(409, "approval_not_pending", `Approval is already ${current.status}`);
  }
  db.prepare(
    "UPDATE automation_approvals SET status = ?, decided_at = ? WHERE id = ? AND user_id = ? AND status = 'pending'",
  ).run(decision, now, approvalId, userId);
  return { ...current, status: decision, decidedAt: now };
}

/** Fail-closed gate for browser and desktop actions. Atomically consumes approval when required. */
export function authorizeAutomationAction(
  userId: string,
  policy: AutomationPolicy,
  request: AutomationActionRequest,
): { safeUrl: URL | null; consumedApprovalId: string | null } {
  ensureAutomationTables(db);
  if (!policy.actionsEnabled) {
    throw new AutomationError(403, "automation_actions_disabled", "Automation actions are disabled by policy");
  }
  if (!policy.allowedActionKinds.includes(request.actionKind)) {
    throw new AutomationError(
      403,
      "automation_action_not_allowed",
      `Action kind "${request.actionKind}" is not allowed by policy`,
    );
  }
  const targetId = String(request.targetId ?? "").trim();
  if (!targetId || CONTROL_CHAR_RE.test(targetId) || targetId.length > 256) {
    throw new AutomationError(400, "invalid_target_id", "targetId is required");
  }
  const safeUrl =
    request.actionKind === "navigate"
      ? assertSafeNavigationUrl(request.url ?? "", policy.allowedUrlHosts)
      : null;

  if (!policy.requireApproval) {
    return { safeUrl, consumedApprovalId: null };
  }

  const approvalId = String(request.approvalId ?? "").trim();
  if (!approvalId) {
    throw new AutomationError(
      403,
      "approval_required",
      "Explicit user approval is required before executing automation actions",
    );
  }

  const now = Date.now();
  const row = db
    .prepare("SELECT * FROM automation_approvals WHERE id = ? AND user_id = ?")
    .get(approvalId, userId) as Record<string, unknown> | undefined;
  if (!row) {
    throw new AutomationError(403, "approval_not_found", "Matching approval was not found for this user");
  }
  const approval = mapApprovalRow(row, now);
  if (approval.status === "expired") {
    db.prepare("UPDATE automation_approvals SET status = 'expired' WHERE id = ? AND user_id = ?").run(approvalId, userId);
    throw new AutomationError(403, "approval_expired", "Automation approval has expired");
  }
  if (approval.status !== "approved") {
    throw new AutomationError(403, "approval_not_approved", `Approval status is ${approval.status}`);
  }
  const digest = computeActionDigest({
    ...request,
    targetId,
    url: safeUrl ? safeUrl.toString() : request.url,
  });
  if (approval.payloadDigest !== digest) {
    throw new AutomationError(403, "approval_digest_mismatch", "Approval does not match the requested action payload");
  }

  const update = db
    .prepare(
      `UPDATE automation_approvals
       SET status = 'consumed', consumed_at = ?
       WHERE id = ? AND user_id = ? AND status = 'approved' AND expires_at > ?`,
    )
    .run(now, approvalId, userId, now);
  if (Number(update.changes ?? 0) !== 1) {
    throw new AutomationError(409, "approval_already_consumed", "Approval was already consumed or expired");
  }
  return { safeUrl, consumedApprovalId: approvalId };
}
