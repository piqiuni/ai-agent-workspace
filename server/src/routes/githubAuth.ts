import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import express, { type Request, type Response } from "express";
import type { DatabaseSync } from "node:sqlite";
import { atomicWritePrivateFile } from "../accounts/agyAccounts.js";
import {
  currentUser,
  hashPassword,
  requireAdmin,
  requireUser,
  setSessionCookie,
  type AuthenticatedRequest,
} from "../auth.js";
import { createUser, db as defaultDb, findUserById, findUserByName, type User } from "../db.js";
import {
  deleteGitHubLinkByUserId,
  ensureGitHubAuthSchema,
  getGitHubAuthConfig,
  getGitHubLinkByGitHubUserId,
  getGitHubLinkByUserId,
  GitHubLinkConflictError,
  saveGitHubAuthConfig,
  upsertGitHubLink,
  type GitHubOAuthLinkRow,
} from "../db/githubAuthSchema.js";
import { env } from "../env.js";
import { parseJsonStripBom } from "../jsonBom.js";
import {
  GitHubOAuthService,
  sanitizeGitHubInput,
  validateGitHubClientId,
  validatePublicCallbackUrl,
  type FetchLike,
  type GitHubProfile,
} from "../auth/githubOAuth.js";

/**
 * Public Client ID of the official "Sovrel" GitHub OAuth App (Device Flow).
 * Leave empty until registered; NEVER embed a `client_secret` here.
 * Precedence: saved DB `clientId` -> `CODEX_HUB_GITHUB_CLIENT_ID` env -> this constant.
 */
export const DEFAULT_SOVREL_GITHUB_CLIENT_ID = "";

const execFileAsync = promisify(execFile);

export interface LocalGhCliStatus {
  available: boolean;
  authenticated: boolean;
  username: string | null;
}

export async function probeLocalGhCliStatus(): Promise<LocalGhCliStatus> {
  try {
    const result = await execFileAsync("gh", ["auth", "status"], {
      encoding: "utf8",
      timeout: 3_000,
      windowsHide: true,
    });
    const text = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    const userMatch = /Logged in to [^\s]+ (?:account|as) ([A-Za-z0-9._-]+)/i.exec(text);
    return {
      available: true,
      authenticated: true,
      username: userMatch?.[1] ?? null,
    };
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
    if (err.code === "ENOENT") {
      return { available: false, authenticated: false, username: null };
    }
    const text = `${err.stdout ?? ""}\n${err.stderr ?? ""}`;
    const loggedIn = /Logged in to/i.test(text);
    const userMatch = /Logged in to [^\s]+ (?:account|as) ([A-Za-z0-9._-]+)/i.exec(text);
    return {
      available: true,
      authenticated: loggedIn,
      username: loggedIn ? (userMatch?.[1] ?? null) : null,
    };
  }
}

export interface GitHubAuthRouterOptions {
  database?: DatabaseSync;
  fetchFn?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
  dataDir?: string;
  getClientSecret?: () => string;
  getEnvClientId?: () => string;
  getDefaultClientId?: () => string;
  getAllowRegistration?: () => boolean;
  probeGhCliStatus?: () => Promise<LocalGhCliStatus>;
  fetchGhCliUser?: () => Promise<GitHubProfile>;
}

export async function readLocalGhCliUser(): Promise<GitHubProfile> {
  const result = await execFileAsync("gh", ["api", "user"], {
    encoding: "utf8",
    timeout: 5_000,
    windowsHide: true,
  });
  const payload = JSON.parse(result.stdout ?? "{}") as Record<string, unknown>;
  const rawId = payload.id;
  const rawLogin = payload.login;
  if (
    (typeof rawId !== "number" && typeof rawId !== "string") ||
    !String(rawId).trim() ||
    typeof rawLogin !== "string" ||
    !rawLogin.trim()
  ) {
    throw new Error("github_cli_profile_incomplete");
  }
  const avatarRaw = typeof payload.avatar_url === "string" ? payload.avatar_url.trim() : "";
  let avatarUrl: string | null = null;
  if (avatarRaw) {
    try {
      const parsed = new URL(avatarRaw);
      if (parsed.protocol === "https:" && !parsed.username && !parsed.password) {
        avatarUrl = parsed.toString();
      }
    } catch {
      avatarUrl = null;
    }
  }
  return {
    id: String(rawId).trim(),
    login: rawLogin.trim().slice(0, 100),
    name: typeof payload.name === "string" && payload.name.trim() ? payload.name.trim().slice(0, 120) : null,
    avatarUrl,
  };
}

interface StoredSovrelRelayConfig {
  serverUrl: string;
  routeId: string;
  token: string;
  updatedAt: number;
}

function relayConfigFilePath(dataDir?: string): string {
  return path.join(dataDir ?? env.dataDir, "sovrel-relay", "config.json");
}

function maskRelayToken(token: string): string {
  const clean = token.trim();
  if (!clean) return "";
  if (clean.length <= 8) return "••••";
  return `••••${clean.slice(-4)}`;
}

function readStoredRelayConfig(dataDir?: string): StoredSovrelRelayConfig | null {
  const filePath = relayConfigFilePath(dataDir);
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = parseJsonStripBom(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return {
      serverUrl: typeof parsed.serverUrl === "string" ? parsed.serverUrl.trim() : "",
      routeId: typeof parsed.routeId === "string" ? parsed.routeId.trim() : "",
      token: typeof parsed.token === "string" ? parsed.token.trim() : "",
      updatedAt: Number(parsed.updatedAt) || 0,
    };
  } catch {
    return null;
  }
}

function validateRelayServerUrl(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  const value = String(raw ?? "").trim();
  if (!value) return { ok: true, value: "" };
  if (value.length > 512 || /[\u0000-\u001f\u007f]/.test(value)) {
    return { ok: false, error: "Relay server URL is invalid" };
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, error: "Relay server URL must be a valid wss:// or https:// URL" };
  }
  if (parsed.protocol !== "wss:" && parsed.protocol !== "https:") {
    return { ok: false, error: "Relay server URL must use wss:// or https://" };
  }
  if (parsed.username || parsed.password || parsed.hash) {
    return { ok: false, error: "Relay server URL must not contain embedded credentials or fragments" };
  }
  return { ok: true, value: parsed.toString().replace(/\/+$/, "") };
}

function serializeRelayConfig(cfg: StoredSovrelRelayConfig | null) {
  const token = cfg?.token ?? "";
  return {
    configured: Boolean(cfg?.serverUrl), serverUrl: cfg?.serverUrl ?? "", routeId: cfg?.routeId ?? "",
    tokenConfigured: Boolean(token), maskedToken: token ? maskRelayToken(token) : "", updatedAt: cfg?.updatedAt || null,
  };
}

export function createSovrelRelayConfigRouter(options: { dataDir?: string; fetchFn?: FetchLike; now?: () => number } = {}): express.Router {
  const router = express.Router();
  const nowFn = options.now ?? (() => Date.now());
  const fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
  router.use(requireUser, (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });
  router.get("/", (_req: Request, res: Response) => { res.json(serializeRelayConfig(readStoredRelayConfig(options.dataDir))); });
  router.put("/", (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const urlCheck = validateRelayServerUrl(body.serverUrl);
    if (!urlCheck.ok) { res.status(400).json({ error: urlCheck.error, code: "validation_failed" }); return; }
    const routeId = String(body.routeId ?? "").trim().slice(0, 128);
    if (routeId && !/^[A-Za-z0-9._:/-]+$/.test(routeId)) { res.status(400).json({ error: "Route ID contains invalid characters", code: "validation_failed" }); return; }
    const existing = readStoredRelayConfig(options.dataDir);
    const rawToken = typeof body.token === "string" ? body.token.trim() : "";
    const nextToken = body.clearToken === true ? "" : rawToken || existing?.token || "";
    if (nextToken.length > 4_096 || /[\u0000-\u001f\u007f]/.test(nextToken)) { res.status(400).json({ error: "Relay token is invalid", code: "validation_failed" }); return; }
    const nextConfig: StoredSovrelRelayConfig = { serverUrl: urlCheck.value, routeId, token: nextToken, updatedAt: nowFn() };
    const filePath = relayConfigFilePath(options.dataDir);
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    atomicWritePrivateFile(filePath, JSON.stringify(nextConfig, null, 2), 0o600);
    res.json(serializeRelayConfig(nextConfig));
  });
  router.post("/test", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const stored = readStoredRelayConfig(options.dataDir);
    const candidateUrl = typeof body.serverUrl === "string" && body.serverUrl.trim() ? body.serverUrl.trim() : stored?.serverUrl ?? "";
    const urlCheck = validateRelayServerUrl(candidateUrl);
    if (!urlCheck.ok || !urlCheck.value) { res.status(400).json({ ok: false, error: urlCheck.ok ? "Relay server URL is required" : urlCheck.error }); return; }
    const started = Date.now();
    try {
      const response = await fetchFn(urlCheck.value.replace(/^wss:\/\//i, "https://"), { method: "GET", signal: AbortSignal.timeout(5_000) });
      res.json({ ok: response.ok || response.status === 401 || response.status === 403 || response.status === 426, status: response.status, latencyMs: Date.now() - started, error: null });
    } catch (cause) {
      res.json({ ok: false, status: null, latencyMs: Date.now() - started, error: cause instanceof Error ? cause.message.slice(0, 160) : "Relay unreachable" });
    }
  });
  return router;
}

export const sovrelRelayConfigRouter = createSovrelRelayConfigRouter();

function serializeLinkedAccount(link: GitHubOAuthLinkRow | null) {
  if (!link) return null;
  return {
    githubUserId: link.githubUserId,
    login: link.githubLogin,
    name: link.githubName,
    avatarUrl: link.avatarUrl,
    linkedAt: link.linkedAt,
  };
}

function uniqueUsernameForGitHub(login: string): string {
  const cleaned = login.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^-+|-+$/g, "");
  const base = cleaned.length >= 3 ? cleaned.slice(0, 48) : `gh-${cleaned || "user"}`;
  if (!findUserByName(base)) return base;
  for (let i = 0; i < 12; i += 1) {
    const suffix = crypto.randomBytes(3).toString("hex");
    const candidate = `${base.slice(0, 56)}-${suffix}`;
    if (!findUserByName(candidate)) return candidate;
  }
  return `gh-${crypto.randomUUID().slice(0, 12)}`;
}

function resolveEffectiveClientId(
  database: DatabaseSync,
  envClientId: string,
  defaultClientId: string,
): {
  clientId: string;
  callbackUrl: string;
  clientIdSource: "db" | "env" | "default" | "none";
} {
  const stored = getGitHubAuthConfig(database);
  const storedId = stored.clientId.trim();
  const envId = envClientId.trim();
  const defId = defaultClientId.trim();
  const clientId = storedId || envId || defId;
  const clientIdSource = storedId ? "db" : envId ? "env" : defId ? "default" : "none";
  return {
    clientId,
    callbackUrl: stored.callbackUrl.trim(),
    clientIdSource,
  };
}

function resolveLoginUserFromGitHub(
  database: DatabaseSync,
  profile: GitHubProfile,
  allowRegistration: boolean,
  now: number,
):
  | { ok: true; user: User; link: GitHubOAuthLinkRow }
  | { ok: false; status: number; code: string; error: string } {
  const existingLink = getGitHubLinkByGitHubUserId(database, profile.id);
  if (existingLink) {
    const localUser = findUserById(existingLink.userId);
    if (!localUser) {
      return {
        ok: false,
        status: 403,
        code: "github_account_not_linked",
        error: "No local account is linked to this GitHub account",
      };
    }
    const refreshed = upsertGitHubLink(database, {
      userId: localUser.id,
      githubUserId: profile.id,
      githubLogin: profile.login,
      githubName: profile.name,
      avatarUrl: profile.avatarUrl,
      now,
    });
    return { ok: true, user: localUser, link: refreshed };
  }

  if (!allowRegistration) {
    return {
      ok: false,
      status: 403,
      code: "github_account_not_linked",
      error: "No local account is linked to this GitHub account",
    };
  }

  const username = uniqueUsernameForGitHub(profile.login);
  const randomPassword = crypto.randomBytes(32).toString("base64url");
  const createdUser = createUser({
    id: crypto.randomUUID(),
    username,
    passwordHash: hashPassword(randomPassword),
    role: "member",
  });
  const link = upsertGitHubLink(database, {
    userId: createdUser.id,
    githubUserId: profile.id,
    githubLogin: profile.login,
    githubName: profile.name,
    avatarUrl: profile.avatarUrl,
    now,
  });
  return { ok: true, user: createdUser, link };
}

export function createGitHubAuthRouter(options: GitHubAuthRouterOptions = {}): express.Router {
  const database = options.database ?? defaultDb;
  ensureGitHubAuthSchema(database);

  const nowFn = options.now ?? (() => Date.now());
  const getClientSecret =
    options.getClientSecret ?? (() => String(process.env.CODEX_HUB_GITHUB_CLIENT_SECRET ?? "").trim());
  const getEnvClientId =
    options.getEnvClientId ?? (() => String(process.env.CODEX_HUB_GITHUB_CLIENT_ID ?? "").trim());
  const getDefaultClientId =
    options.getDefaultClientId ?? (() => DEFAULT_SOVREL_GITHUB_CLIENT_ID);
  const getAllowRegistration = options.getAllowRegistration ?? (() => env.allowRegistration);
  const probeGh = options.probeGhCliStatus ?? probeLocalGhCliStatus;
  const fetchGhUser = options.fetchGhCliUser ?? readLocalGhCliUser;

  const service = new GitHubOAuthService({
    fetchFn: options.fetchFn,
    now: nowFn,
    timeoutMs: options.timeoutMs,
  });

  const router = express.Router();

  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  router.get("/cli-status", requireUser, async (_req: Request, res: Response) => {
    res.json(await probeGh());
  });

  router.post("/token-link", requireUser, async (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    const rawToken = sanitizeGitHubInput(String(req.body?.token ?? ""));
    if (!rawToken || rawToken.length < 10) { res.status(400).json({ error: "Please provide a valid GitHub access token", code: "validation_failed" }); return; }
    let profile: GitHubProfile;
    try { profile = await service.verifyAccessTokenProfile(rawToken); }
    catch (cause) { res.status(400).json({ error: "Could not verify GitHub access token", code: cause instanceof Error ? cause.message : "github_token_verify_failed" }); return; }
    try {
      const link = upsertGitHubLink(database, { userId: user.id, githubUserId: profile.id, githubLogin: profile.login, githubName: profile.name, avatarUrl: profile.avatarUrl, now: nowFn() });
      res.json({ status: "linked", linkedAccount: serializeLinkedAccount(link) });
    } catch (cause) {
      if (cause instanceof GitHubLinkConflictError) { res.status(409).json({ status: "conflict", error: cause.message, code: cause.code }); return; }
      res.status(500).json({ error: "Could not save GitHub link", code: "internal_error" });
    }
  });

  router.post("/cli-link", requireUser, async (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    let profile: GitHubProfile;
    try { profile = await fetchGhUser(); }
    catch { res.status(400).json({ error: "Could not read GitHub profile from local gh CLI (run `gh auth login` first)", code: "github_cli_unavailable" }); return; }
    try {
      const link = upsertGitHubLink(database, { userId: user.id, githubUserId: profile.id, githubLogin: profile.login, githubName: profile.name, avatarUrl: profile.avatarUrl, now: nowFn() });
      res.json({ status: "linked", linkedAccount: serializeLinkedAccount(link) });
    } catch (cause) {
      if (cause instanceof GitHubLinkConflictError) { res.status(409).json({ status: "conflict", error: cause.message, code: cause.code }); return; }
      res.status(500).json({ error: "Could not save GitHub link", code: "internal_error" });
    }
  });

  router.get("/status", (req: Request, res: Response) => {
    const user = currentUser(req);
    const { clientId, callbackUrl, clientIdSource } = resolveEffectiveClientId(
      database,
      getEnvClientId(),
      getDefaultClientId(),
    );
    const configured = clientId.length > 0;
    const deviceFlowEnabled = configured;
    const oauthFlowEnabled = configured && callbackUrl.length > 0 && getClientSecret().length > 0;

    if (!user) {
      res.json({
        configured,
        deviceFlowEnabled,
        oauthFlowEnabled,
        clientIdSource,
      });
      return;
    }

    const link = getGitHubLinkByUserId(database, user.id);
    const isAdminUser = user.role === "admin";
    res.json({
      configured,
      deviceFlowEnabled,
      oauthFlowEnabled,
      clientIdSource,
      ...(isAdminUser ? { clientId, callbackUrl } : {}),
      linkedAccount: serializeLinkedAccount(link),
    });
  });

  router.put("/config", requireAdmin, (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    const rawClientId = String(req.body?.clientId ?? "");
    const rawCallback = String(req.body?.publicCallbackUrl ?? req.body?.callbackUrl ?? "");

    const clientCheck = validateGitHubClientId(rawClientId);
    if (!clientCheck.ok) {
      res.status(400).json({ error: clientCheck.error, code: "validation_failed" });
      return;
    }
    const callbackCheck = validatePublicCallbackUrl(rawCallback);
    if (!callbackCheck.ok) {
      res.status(400).json({ error: callbackCheck.error, code: "validation_failed" });
      return;
    }

    const saved = saveGitHubAuthConfig(database, {
      clientId: clientCheck.value,
      callbackUrl: callbackCheck.value,
      updatedBy: user.id,
      now: nowFn(),
    });
    const effective = resolveEffectiveClientId(database, getEnvClientId(), getDefaultClientId());
    const configured = effective.clientId.length > 0;
    res.json({
      ok: true,
      configured,
      deviceFlowEnabled: configured,
      oauthFlowEnabled:
        configured && effective.callbackUrl.length > 0 && getClientSecret().length > 0,
      clientIdSource: effective.clientIdSource,
      clientId: saved.clientId,
      callbackUrl: saved.callbackUrl,
    });
  });

  router.post("/device/start", async (req: Request, res: Response) => {
    const { clientId } = resolveEffectiveClientId(database, getEnvClientId(), getDefaultClientId());
    if (!clientId) {
      res.status(400).json({
        error: "GitHub OAuth Client ID is not configured",
        code: "github_not_configured",
      });
      return;
    }
    const user = currentUser(req);
    try {
      const started = await service.startDeviceFlow({
        clientId,
        ownerUserId: user ? user.id : null,
      });
      res.json(started);
    } catch (cause) {
      const code = cause instanceof Error ? cause.message : "github_device_start_failed";
      res.status(502).json({
        error: "Could not start GitHub Device Flow",
        code,
      });
    }
  });

  router.post("/device/poll", async (req: Request, res: Response) => {
    const flowId = String(req.body?.flowId ?? "").trim();
    const mode = req.body?.mode === "link" ? "link" : req.body?.mode === "login" ? "login" : null;
    if (!flowId || !mode) {
      res.status(400).json({
        error: "flowId and mode ('login' | 'link') are required",
        code: "validation_failed",
      });
      return;
    }

    const user = currentUser(req);
    if (mode === "link" && !user) {
      res.status(401).json({ error: "unauthenticated", code: "unauthenticated" });
      return;
    }

    const polled = await service.pollDeviceFlow({
      flowId,
      mode,
      currentUserId: user ? user.id : null,
    });

    if (polled.status === "forbidden") {
      res.status(403).json({
        error: "Device authorization flow does not belong to this session",
        code: "github_flow_forbidden",
      });
      return;
    }
    if (polled.status === "pending" || polled.status === "slow_down") {
      res.json({ status: polled.status, interval: polled.interval });
      return;
    }
    if (polled.status === "expired" || polled.status === "denied") {
      res.json({ status: polled.status });
      return;
    }
    if (polled.status === "error") {
      res.status(502).json({
        status: "error",
        error: "GitHub authorization check failed",
        code: polled.error,
      });
      return;
    }

    if (mode === "link") {
      try {
        const link = upsertGitHubLink(database, {
          userId: user!.id,
          githubUserId: polled.profile.id,
          githubLogin: polled.profile.login,
          githubName: polled.profile.name,
          avatarUrl: polled.profile.avatarUrl,
          now: nowFn(),
        });
        res.json({
          status: "linked",
          linkedAccount: serializeLinkedAccount(link),
        });
      } catch (cause) {
        if (cause instanceof GitHubLinkConflictError) {
          res.status(409).json({
            status: "conflict",
            error: cause.message,
            code: cause.code,
          });
          return;
        }
        res.status(500).json({ error: "Could not save GitHub link", code: "internal_error" });
      }
      return;
    }

    const resolved = resolveLoginUserFromGitHub(
      database,
      polled.profile,
      getAllowRegistration(),
      nowFn(),
    );
    if (!resolved.ok) {
      res.status(resolved.status).json({
        status: "unlinked",
        error: resolved.error,
        code: resolved.code,
      });
      return;
    }

    setSessionCookie(res, resolved.user.id);
    res.json({
      status: "authenticated",
      user: {
        id: resolved.user.id,
        username: resolved.user.username,
        role: resolved.user.role,
      },
      linkedAccount: serializeLinkedAccount(resolved.link),
    });
  });

  router.delete("/link", requireUser, (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    const unlinked = deleteGitHubLinkByUserId(database, user.id);
    res.json({ ok: true, unlinked });
  });

  router.post("/oauth/start", (req: Request, res: Response) => {
    const mode = req.body?.mode === "link" ? "link" : req.body?.mode === "login" ? "login" : null;
    if (!mode) {
      res.status(400).json({ error: "mode ('login' | 'link') is required", code: "validation_failed" });
      return;
    }
    const user = currentUser(req);
    if (mode === "link" && !user) {
      res.status(401).json({ error: "unauthenticated", code: "unauthenticated" });
      return;
    }
    const { clientId, callbackUrl } = resolveEffectiveClientId(
      database,
      getEnvClientId(),
      getDefaultClientId(),
    );
    if (!clientId || !callbackUrl || !getClientSecret()) {
      res.status(400).json({
        error: "Standard GitHub OAuth requires Client ID, callback URL, and server client secret",
        code: "github_oauth_not_configured",
      });
      return;
    }

    const started = service.startOAuthFlow({
      mode,
      userId: mode === "link" ? user!.id : null,
      clientId,
      callbackUrl,
    });
    res.json(started);
  });

  router.get("/oauth/callback", async (req: Request, res: Response) => {
    const upstreamError = String(req.query.error ?? "").trim();
    if (upstreamError) {
      res.redirect(302, "/?github_auth_error=denied");
      return;
    }

    const code = String(req.query.code ?? "").trim();
    const state = String(req.query.state ?? "").trim();
    const result = await service.completeOAuthCallback({
      code,
      state,
      clientSecret: getClientSecret(),
    });
    if (!result.ok) {
      res.status(400).json({ error: result.error, code: result.code });
      return;
    }

    if (result.mode === "link") {
      const sessionUser = currentUser(req);
      if (!sessionUser || sessionUser.id !== result.userId) {
        res.status(403).json({
          error: "OAuth callback session does not match the linking user",
          code: "github_oauth_session_mismatch",
        });
        return;
      }
      try {
        upsertGitHubLink(database, {
          userId: sessionUser.id,
          githubUserId: result.profile.id,
          githubLogin: result.profile.login,
          githubName: result.profile.name,
          avatarUrl: result.profile.avatarUrl,
          now: nowFn(),
        });
      } catch (cause) {
        if (cause instanceof GitHubLinkConflictError) {
          res.redirect(302, "/?github_auth_error=already_linked");
          return;
        }
        res.redirect(302, "/?github_auth_error=link_failed");
        return;
      }
      res.redirect(302, "/?github_auth=linked");
      return;
    }

    const resolved = resolveLoginUserFromGitHub(
      database,
      result.profile,
      getAllowRegistration(),
      nowFn(),
    );
    if (!resolved.ok) {
      res.redirect(302, "/?github_auth_error=not_linked");
      return;
    }
    setSessionCookie(res, resolved.user.id);
    res.redirect(302, "/?github_auth=authenticated");
  });

  return router;
}

export const githubAuthRouter = createGitHubAuthRouter();
