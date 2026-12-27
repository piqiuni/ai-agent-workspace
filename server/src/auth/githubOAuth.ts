import crypto from "node:crypto";

export const GITHUB_DEVICE_CODE_URL = "https://github.com/login/device/code";
export const GITHUB_OAUTH_TOKEN_URL = "https://github.com/login/oauth/access_token";
export const GITHUB_OAUTH_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
export const GITHUB_USER_API_URL = "https://api.github.com/user";

export const GITHUB_REQUEST_TIMEOUT_MS = 15_000;
const MAX_ACTIVE_FLOWS = 64;
const MAX_OAUTH_STATES = 64;
const MIN_DEVICE_TTL_MS = 60_000;
const MAX_DEVICE_TTL_MS = 15 * 60_000;
const OAUTH_STATE_TTL_MS = 10 * 60_000;
const MIN_POLL_INTERVAL_SECONDS = 5;
const MAX_POLL_INTERVAL_SECONDS = 60;

export type FetchLike = typeof fetch;

export interface GitHubProfile {
  id: string;
  login: string;
  name: string | null;
  avatarUrl: string | null;
}

export interface DeviceFlowStartResult {
  flowId: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export type DeviceFlowPollResult =
  | { status: "pending"; interval: number }
  | { status: "slow_down"; interval: number }
  | { status: "expired" }
  | { status: "denied" }
  | { status: "forbidden" }
  | { status: "error"; error: string }
  | { status: "authorized"; profile: GitHubProfile };

export interface OAuthStartResult {
  authorizeUrl: string;
  expiresIn: number;
}

export type OAuthCallbackResult =
  | { ok: true; mode: "login" | "link"; userId: string | null; profile: GitHubProfile }
  | { ok: false; code: string; error: string };

interface DeviceFlowRecord {
  flowId: string;
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  clientId: string;
  ownerUserId: string | null;
  createdAt: number;
  expiresAt: number;
  intervalSeconds: number;
}

interface OAuthStateRecord {
  state: string;
  mode: "login" | "link";
  userId: string | null;
  clientId: string;
  callbackUrl: string;
  createdAt: number;
  expiresAt: number;
}

export interface GitHubOAuthServiceOptions {
  fetchFn?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
}

const GITHUB_TOKEN_PREFIX_RE = /^(?:ghp_|github_pat_|gho_|ghu_|ghs_|ghr_)/;

/**
 * Strip optional `KEY=` assignment prefix and surrounding quotes from pasted
 * GitHub Client IDs or personal access tokens.
 */
export function sanitizeGitHubInput(raw: string): string {
  let value = String(raw ?? "").trim();
  const eqMatch = /^[A-Z0-9_]{2,64}\s*=\s*(.+)$/i.exec(value);
  if (eqMatch?.[1]) {
    value = eqMatch[1].trim();
  }
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    value = value.slice(1, -1).trim();
  }
  return value;
}

export function classifyGitHubCredentialInput(
  raw: string,
): { kind: "empty" | "pat" | "oauth_client_id" | "invalid"; value: string } {
  const value = sanitizeGitHubInput(raw);
  if (!value) return { kind: "empty", value: "" };
  if (GITHUB_TOKEN_PREFIX_RE.test(value)) return { kind: "pat", value };
  if (/^[A-Za-z0-9._-]{8,128}$/.test(value)) {
    return { kind: "oauth_client_id", value };
  }
  return { kind: "invalid", value };
}

export function validateGitHubClientId(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const classified = classifyGitHubCredentialInput(raw);
  if (classified.kind === "empty") return { ok: true, value: "" };
  if (classified.kind === "pat") {
    return {
      ok: false,
      error: "GitHub access tokens (ghp_*/github_pat_*/gho_*) cannot be saved as an OAuth Client ID; use one-time token linking instead",
    };
  }
  if (classified.kind !== "oauth_client_id") {
    return { ok: false, error: "GitHub Client ID must be 8-128 characters [A-Za-z0-9._-]" };
  }
  return { ok: true, value: classified.value };
}

export function validatePublicCallbackUrl(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: "" };
  if (trimmed.length > 512) {
    return { ok: false, error: "Callback URL must be at most 512 characters" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Callback URL must be a valid URL" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Callback URL must not include embedded credentials" };
  }
  if (parsed.hash) {
    return { ok: false, error: "Callback URL must not include a URL fragment" };
  }
  const isLoopbackHttp =
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");
  if (parsed.protocol !== "https:" && !isLoopbackHttp) {
    return { ok: false, error: "Callback URL must use https:// (or http://127.0.0.1 / localhost)" };
  }
  return { ok: true, value: parsed.toString() };
}

function sanitizeVerificationUri(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) {
    return "https://github.com/login/device";
  }
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === "https:" && parsed.hostname === "github.com") {
      return parsed.toString();
    }
  } catch {
    // Fall through to canonical GitHub verification URI.
  }
  return "https://github.com/login/device";
}

function sanitizeAvatarUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === "https:" && !parsed.username && !parsed.password) {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

function sanitizeUpstreamError(code: unknown): string {
  if (typeof code === "string" && /^[a-z0-9_.-]{1,64}$/i.test(code.trim())) {
    return code.trim().toLowerCase();
  }
  return "github_oauth_error";
}

function clampTimeout(timeoutMs?: number): number {
  if (!Number.isFinite(timeoutMs) || !timeoutMs || timeoutMs <= 0) {
    return GITHUB_REQUEST_TIMEOUT_MS;
  }
  return Math.min(Math.max(100, Math.floor(timeoutMs)), GITHUB_REQUEST_TIMEOUT_MS);
}

function pruneMap<T extends { expiresAt: number; createdAt: number }>(
  map: Map<string, T>,
  now: number,
  maxSize: number,
): void {
  for (const [key, entry] of map.entries()) {
    if (entry.expiresAt <= now) {
      map.delete(key);
    }
  }
  while (map.size >= maxSize) {
    let oldestKey: string | null = null;
    let oldestTime = Infinity;
    for (const [key, entry] of map.entries()) {
      if (entry.createdAt < oldestTime) {
        oldestTime = entry.createdAt;
        oldestKey = key;
      }
    }
    if (!oldestKey) break;
    map.delete(oldestKey);
  }
}

export class GitHubOAuthService {
  private readonly fetchFn: FetchLike;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly deviceFlows = new Map<string, DeviceFlowRecord>();
  private readonly oauthStates = new Map<string, OAuthStateRecord>();

  constructor(options: GitHubOAuthServiceOptions = {}) {
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.now = options.now ?? (() => Date.now());
    this.timeoutMs = clampTimeout(options.timeoutMs);
  }

  private async postGitHubForm(url: string, params: Record<string, string>): Promise<Record<string, unknown>> {
    // Defense-in-depth: strictly enforce hardcoded github.com endpoints.
    if (url !== GITHUB_DEVICE_CODE_URL && url !== GITHUB_OAUTH_TOKEN_URL) {
      throw new Error("forbidden upstream endpoint");
    }
    const body = new URLSearchParams(params);
    const response = await this.fetchFn(url, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "Sovrel-Workspace",
      },
      body: body.toString(),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) {
      throw new Error(`github_http_${response.status}`);
    }
    const payload = (await response.json()) as unknown;
    if (!payload || typeof payload !== "object") {
      throw new Error("github_invalid_payload");
    }
    return payload as Record<string, unknown>;
  }

  async verifyAccessTokenProfile(accessToken: string): Promise<GitHubProfile> {
    const clean = sanitizeGitHubInput(accessToken);
    if (!clean || clean.length < 10) {
      throw new Error("github_token_invalid");
    }
    return this.fetchGitHubProfile(clean);
  }

  private async fetchGitHubProfile(accessToken: string): Promise<GitHubProfile> {
    const response = await this.fetchFn(GITHUB_USER_API_URL, {
      method: "GET",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${accessToken}`,
        "User-Agent": "Sovrel-Workspace",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) {
      throw new Error(`github_user_http_${response.status}`);
    }
    const payload = (await response.json()) as Record<string, unknown>;
    const rawId = payload.id;
    const rawLogin = payload.login;
    if (
      (typeof rawId !== "number" && typeof rawId !== "string") ||
      !String(rawId).trim() ||
      typeof rawLogin !== "string" ||
      !rawLogin.trim()
    ) {
      throw new Error("github_profile_incomplete");
    }
    return {
      id: String(rawId).trim(),
      login: rawLogin.trim().slice(0, 100),
      name: typeof payload.name === "string" && payload.name.trim() ? payload.name.trim().slice(0, 120) : null,
      avatarUrl: sanitizeAvatarUrl(payload.avatar_url),
    };
  }

  async startDeviceFlow(input: {
    clientId: string;
    ownerUserId: string | null;
  }): Promise<DeviceFlowStartResult> {
    const payload = await this.postGitHubForm(GITHUB_DEVICE_CODE_URL, {
      client_id: input.clientId,
      scope: "read:user",
    });

    if (typeof payload.error === "string" && payload.error) {
      throw new Error(sanitizeUpstreamError(payload.error));
    }

    const deviceCode = typeof payload.device_code === "string" ? payload.device_code.trim() : "";
    const userCode = typeof payload.user_code === "string" ? payload.user_code.trim() : "";
    if (!deviceCode || !userCode) {
      throw new Error("github_device_code_missing");
    }

    const rawExpires = Number(payload.expires_in);
    const expiresMs = Number.isFinite(rawExpires)
      ? Math.min(Math.max(Math.floor(rawExpires * 1000), MIN_DEVICE_TTL_MS), MAX_DEVICE_TTL_MS)
      : MAX_DEVICE_TTL_MS;
    const rawInterval = Number(payload.interval);
    const intervalSeconds = Number.isFinite(rawInterval)
      ? Math.min(Math.max(Math.floor(rawInterval), MIN_POLL_INTERVAL_SECONDS), MAX_POLL_INTERVAL_SECONDS)
      : MIN_POLL_INTERVAL_SECONDS;
    const verificationUri = sanitizeVerificationUri(payload.verification_uri);

    const now = this.now();
    pruneMap(this.deviceFlows, now, MAX_ACTIVE_FLOWS);

    const flowId = crypto.randomBytes(24).toString("base64url");
    this.deviceFlows.set(flowId, {
      flowId,
      deviceCode,
      userCode,
      verificationUri,
      clientId: input.clientId,
      ownerUserId: input.ownerUserId,
      createdAt: now,
      expiresAt: now + expiresMs,
      intervalSeconds,
    });

    return {
      flowId,
      userCode,
      verificationUri,
      expiresIn: Math.floor(expiresMs / 1000),
      interval: intervalSeconds,
    };
  }

  async pollDeviceFlow(input: {
    flowId: string;
    mode: "login" | "link";
    currentUserId: string | null;
  }): Promise<DeviceFlowPollResult> {
    const now = this.now();
    const record = this.deviceFlows.get(input.flowId);
    if (!record) {
      return { status: "expired" };
    }
    if (record.expiresAt <= now) {
      this.deviceFlows.delete(input.flowId);
      return { status: "expired" };
    }

    // Enforce strict tenant/mode ownership so one user cannot poll or hijack
    // another user's linking flow or cross login/link contexts.
    if (input.mode === "link") {
      if (!input.currentUserId || record.ownerUserId !== input.currentUserId) {
        return { status: "forbidden" };
      }
    } else if (record.ownerUserId !== null) {
      return { status: "forbidden" };
    }

    let payload: Record<string, unknown>;
    try {
      payload = await this.postGitHubForm(GITHUB_OAUTH_TOKEN_URL, {
        client_id: record.clientId,
        device_code: record.deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      });
    } catch (cause) {
      const code = cause instanceof Error ? sanitizeUpstreamError(cause.message) : "github_poll_failed";
      return { status: "error", error: code };
    }

    const upstreamError = typeof payload.error === "string" ? payload.error.trim() : "";
    if (upstreamError === "authorization_pending") {
      return { status: "pending", interval: record.intervalSeconds };
    }
    if (upstreamError === "slow_down") {
      const requestedInterval = Number(payload.interval);
      const nextInterval = Number.isFinite(requestedInterval) && requestedInterval > record.intervalSeconds
        ? Math.min(Math.floor(requestedInterval), MAX_POLL_INTERVAL_SECONDS)
        : Math.min(record.intervalSeconds + 5, MAX_POLL_INTERVAL_SECONDS);
      record.intervalSeconds = nextInterval;
      return { status: "slow_down", interval: nextInterval };
    }
    if (upstreamError === "expired_token") {
      this.deviceFlows.delete(input.flowId);
      return { status: "expired" };
    }
    if (upstreamError === "access_denied") {
      this.deviceFlows.delete(input.flowId);
      return { status: "denied" };
    }
    if (upstreamError) {
      this.deviceFlows.delete(input.flowId);
      return { status: "error", error: sanitizeUpstreamError(upstreamError) };
    }

    // Consume the device flow immediately before touching the access token.
    this.deviceFlows.delete(input.flowId);

    const accessToken = typeof payload.access_token === "string" ? payload.access_token.trim() : "";
    if (!accessToken) {
      return { status: "error", error: "github_token_missing" };
    }

    // Use the ephemeral access token ONLY to read public identity, then discard it.
    try {
      const profile = await this.fetchGitHubProfile(accessToken);
      return { status: "authorized", profile };
    } catch (cause) {
      const code = cause instanceof Error ? sanitizeUpstreamError(cause.message) : "github_profile_failed";
      return { status: "error", error: code };
    }
  }

  startOAuthFlow(input: {
    mode: "login" | "link";
    userId: string | null;
    clientId: string;
    callbackUrl: string;
  }): OAuthStartResult {
    const now = this.now();
    pruneMap(this.oauthStates, now, MAX_OAUTH_STATES);

    const state = crypto.randomBytes(24).toString("base64url");
    this.oauthStates.set(state, {
      state,
      mode: input.mode,
      userId: input.userId,
      clientId: input.clientId,
      callbackUrl: input.callbackUrl,
      createdAt: now,
      expiresAt: now + OAUTH_STATE_TTL_MS,
    });

    const authorizeUrl = new URL(GITHUB_OAUTH_AUTHORIZE_URL);
    authorizeUrl.searchParams.set("client_id", input.clientId);
    authorizeUrl.searchParams.set("redirect_uri", input.callbackUrl);
    authorizeUrl.searchParams.set("scope", "read:user");
    authorizeUrl.searchParams.set("state", state);

    return {
      authorizeUrl: authorizeUrl.toString(),
      expiresIn: Math.floor(OAUTH_STATE_TTL_MS / 1000),
    };
  }

  async completeOAuthCallback(input: {
    code: string;
    state: string;
    clientSecret: string;
  }): Promise<OAuthCallbackResult> {
    const stateKey = input.state.trim();
    const record = stateKey ? this.oauthStates.get(stateKey) : undefined;
    if (!record) {
      return { ok: false, code: "invalid_oauth_state", error: "OAuth state is invalid or expired" };
    }
    // One-time state consumption prevents CSRF and replay attacks.
    this.oauthStates.delete(stateKey);

    if (record.expiresAt <= this.now()) {
      return { ok: false, code: "expired_oauth_state", error: "OAuth state has expired" };
    }
    const code = input.code.trim();
    if (!code) {
      return { ok: false, code: "missing_oauth_code", error: "Authorization code is required" };
    }
    if (!input.clientSecret.trim()) {
      return {
        ok: false,
        code: "oauth_secret_missing",
        error: "Server GitHub OAuth client secret is not configured",
      };
    }

    let payload: Record<string, unknown>;
    try {
      payload = await this.postGitHubForm(GITHUB_OAUTH_TOKEN_URL, {
        client_id: record.clientId,
        client_secret: input.clientSecret,
        code,
        redirect_uri: record.callbackUrl,
      });
    } catch (cause) {
      const errCode = cause instanceof Error ? sanitizeUpstreamError(cause.message) : "github_token_exchange_failed";
      return { ok: false, code: errCode, error: "Could not complete GitHub token exchange" };
    }

    if (typeof payload.error === "string" && payload.error) {
      return {
        ok: false,
        code: sanitizeUpstreamError(payload.error),
        error: "GitHub OAuth authorization was rejected",
      };
    }

    const accessToken = typeof payload.access_token === "string" ? payload.access_token.trim() : "";
    if (!accessToken) {
      return { ok: false, code: "github_token_missing", error: "GitHub did not return an access token" };
    }

    try {
      const profile = await this.fetchGitHubProfile(accessToken);
      return {
        ok: true,
        mode: record.mode,
        userId: record.userId,
        profile,
      };
    } catch (cause) {
      const errCode = cause instanceof Error ? sanitizeUpstreamError(cause.message) : "github_profile_failed";
      return { ok: false, code: errCode, error: "Could not read GitHub profile" };
    }
  }

  activeDeviceFlowCount(): number {
    return this.deviceFlows.size;
  }

  activeOAuthStateCount(): number {
    return this.oauthStates.size;
  }
}
