import crypto from "node:crypto";
import express, { type Request, type Response } from "express";
import {
  authenticate,
  clearSessionCookie,
  createSessionToken,
  currentUser,
  hashPassword,
  maybeRefreshSessionCookie,
  requireAdmin,
  requireUser,
  roleOf,
  setSessionCookie,
  type AuthenticatedRequest,
} from "../auth.js";
import { isLocalOwnerMode } from "../localOwner.js";
import {
  createInitialAdmin,
  createUser,
  deleteUser,
  findUserByName,
  listUsers,
  noteLoginAttempt,
  recentLoginAttempts,
  setPassword,
} from "../db.js";
import { env } from "../env.js";
import { dropUserConnections } from "../hub.js";
import {
  cancelActivePairingIntent,
  createPairingIntent,
  describeCreatedPairingIntent,
  describeDevicePairing,
  probePairingRequest,
  redeemPairingRequest,
} from "../devicePairing.js";
import { remoteEntryRouter } from "./remoteEntry.js";
import { devicesRouter } from "./devices.js";
import { githubAuthRouter, sovrelRelayConfigRouter } from "./githubAuth.js";
import { createCsrfToken, requestUsesHttps, setCsrfCookie } from "../csrf.js";
import { effectiveRemoteSecurityMode } from "../remoteSecurity.js";

export const authRouter = express.Router();

authRouter.use("/remote-entry", remoteEntryRouter);
authRouter.use("/github", githubAuthRouter);
authRouter.use("/relay-config", sovrelRelayConfigRouter);
authRouter.use(devicesRouter);

authRouter.get("/device-pairing", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  res.setHeader("Cache-Control", "no-store");
  res.json(describeDevicePairing(user.id));
});

authRouter.get("/csrf", requireUser, (req: Request, res: Response) => {
  const token = createCsrfToken();
  setCsrfCookie(res, token, requestUsesHttps(req));
  res.setHeader("Cache-Control", "no-store");
  res.json({ token, mode: effectiveRemoteSecurityMode(env.host, env.remoteSecurityMode) });
});

authRouter.post("/device-pairing", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  res.setHeader("Cache-Control", "no-store");
  const result = createPairingIntent(user.id, req.body?.requestedScope);
  if (!result.ok) {
    if (result.reason === "invalid_scope") {
      res.status(400).json({
        error: "requested scope must contain explicit profile/provider/host objects",
        code: "pairing_scope_invalid",
      });
      return;
    }
    res.status(409).json({
      error: "a pairing intent is already pending",
      code: "pairing_intent_active",
    });
    return;
  }
  res.status(201).json(describeCreatedPairingIntent(result.intent));
});

authRouter.post("/device-pairing/redeem", (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  const result = redeemPairingRequest({
    code: String(req.body?.code ?? ""),
    publicBundle: req.body?.publicBundle,
    requestedScope: req.body?.requestedScope,
    signature: String(req.body?.signature ?? ""),
    nonce: String(req.body?.nonce ?? ""),
    issuedAt: Number(req.body?.issuedAt),
  });
  if (!result.ok) {
    res.status(result.httpStatus).json({ error: result.error, code: result.code });
    return;
  }
  res.status(201).json({
    requestId: result.requestId,
    keyFingerprint: result.keyFingerprint,
    status: result.status,
    pending: true,
  });
});

authRouter.delete("/device-pairing", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  res.setHeader("Cache-Control", "no-store");
  const cancelled = cancelActivePairingIntent(user.id);
  res.json({ ok: true, cancelled, ...describeDevicePairing(user.id) });
});

authRouter.get("/device-pairing/request/:id", (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  // GET cannot carry a JSON body from browser fetch. Accept the canonical
  // bundle in headers as well; device clients send these fields directly.
  let headerBundle: unknown;
  const rawBundle = req.headers["x-device-public-bundle"];
  if (typeof rawBundle === "string" && rawBundle) {
    try {
      headerBundle = JSON.parse(rawBundle);
    } catch {
      headerBundle = null;
    }
  }
  const result = probePairingRequest({
    requestId: String(req.params.id),
    publicBundle: req.body?.publicBundle ?? headerBundle,
    signature: String(req.body?.signature ?? req.headers["x-device-signature"] ?? ""),
    nonce: String(req.body?.nonce ?? req.headers["x-device-nonce"] ?? ""),
    issuedAt: Number(req.body?.issuedAt ?? req.headers["x-device-issued-at"]),
  });
  if (!result.ok) {
    res.status(result.httpStatus).json({ error: result.error, code: result.code });
    return;
  }
  if (result.status === "approved") {
    res.json({
      requestId: result.requestId,
      status: result.status,
      keyFingerprint: result.keyFingerprint,
      deviceId: result.deviceId,
    });
    return;
  }
  res.json({ requestId: result.requestId, status: result.status });
});

authRouter.get("/setup-status", (_req: Request, res: Response) => {
  const localOwnerMode = isLocalOwnerMode();
  res.json({ required: !localOwnerMode && env.allowInitialSetup && listUsers().length === 0, localOwnerMode });
});

authRouter.post("/setup", (req: Request, res: Response) => {
  if (!env.allowInitialSetup) {
    res.status(403).json({ error: "initial setup is disabled", code: "forbidden" });
    return;
  }
  if (listUsers().length > 0) {
    res.status(409).json({
      error: "initial setup has already been completed",
      code: "conflict",
    });
    return;
  }

  const username = String(req.body?.username ?? "").trim();
  const password = String(req.body?.password ?? "");
  if (!/^[A-Za-z0-9._-]{3,64}$/.test(username)) {
    res.status(400).json({
      error: "username must be 3-64 chars [A-Za-z0-9._-]",
      code: "validation_failed",
    });
    return;
  }
  if (password.length < 8) {
    res.status(400).json({
      error: "password must be at least 8 characters",
      code: "validation_failed",
    });
    return;
  }

  const user = createInitialAdmin({
    id: crypto.randomUUID(),
    username,
    passwordHash: hashPassword(password),
  });
  if (!user) {
    res.status(409).json({
      error: "initial setup has already been completed",
      code: "conflict",
    });
    return;
  }
  setSessionCookie(res, user.id);
  res.json({ user: { id: user.id, username: user.username, role: user.role } });
});

authRouter.post("/login", (req: Request, res: Response) => {
  const username = String(req.body?.username ?? "").trim();
  const password = String(req.body?.password ?? "");
  if (!username || !password) {
    res.status(400).json({ error: "username and password are required" });
    return;
  }
  if (recentLoginAttempts(username, 10 * 60_000) > 20) {
    res.status(429).json({ error: "too many attempts, try again later" });
    return;
  }
  noteLoginAttempt(username);
  const user = authenticate(username, password);
  if (!user) {
    res.status(401).json({ error: "invalid credentials" });
    return;
  }
  setSessionCookie(res, user.id);
  res.json({ user: { id: user.id, username: user.username, role: user.role } });
});

authRouter.post("/logout", (_req: Request, res: Response) => {
  clearSessionCookie(res);
  res.json({ ok: true, localOwnerMode: isLocalOwnerMode() });
});

authRouter.get("/me", (req: Request, res: Response) => {
  const user = currentUser(req);
  if (!user) {
    res.status(401).json({ error: "unauthenticated" });
    return;
  }
  maybeRefreshSessionCookie(req, res);
  res.json({
    user: { id: user.id, username: user.username, role: user.role },
    authMode: isLocalOwnerMode() ? "local-owner" : "session",
  });
});

authRouter.post("/password", requireUser, (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  const user = (req as AuthenticatedRequest).user!;
  const currentPassword = String(req.body?.currentPassword ?? "");
  const newPassword = String(req.body?.newPassword ?? "");
  if (!currentPassword) {
    res.status(400).json({ error: "current password is required", code: "validation_failed" });
    return;
  }
  if (newPassword.length < 8) {
    res.status(400).json({ error: "password must be at least 8 characters", code: "validation_failed" });
    return;
  }
  const attemptKey = `password:${user.username}`;
  if (recentLoginAttempts(attemptKey, 10 * 60_000) > 20) {
    res.status(429).json({ error: "too many attempts, try again later", code: "rate_limited" });
    return;
  }
  if (!authenticate(user.username, currentPassword)) {
    noteLoginAttempt(attemptKey);
    res.status(401).json({ error: "current password is incorrect", code: "invalid_credentials" });
    return;
  }
  setPassword(user.username, hashPassword(newPassword));
  res.json({ ok: true });
});

export const usersRouter = express.Router();

usersRouter.get("/", requireAdmin, (_req: Request, res: Response) => {
  res.json({
    users: listUsers().map((user) => ({
      id: user.id,
      username: user.username,
      role: user.role,
      createdAt: user.createdAt,
    })),
  });
});

usersRouter.post("/", requireAdmin, (req: Request, res: Response) => {
  const username = String(req.body?.username ?? "").trim().slice(0, 64);
  const password = String(req.body?.password ?? "");
  if (!/^[A-Za-z0-9._-]{3,64}$/.test(username)) {
    res.status(400).json({ error: "username must be 3-64 chars [A-Za-z0-9._-]" });
    return;
  }
  if (password.length < 8) {
    res.status(400).json({ error: "password must be at least 8 characters" });
    return;
  }
  if (findUserByName(username)) {
    res.status(409).json({ error: "username already exists" });
    return;
  }
  const user = createUser({
    id: crypto.randomUUID(),
    username,
    passwordHash: hashPassword(password),
    role: roleOf(req.body?.role),
  });
  res.json({ user: { id: user.id, username: user.username, role: user.role } });
});

usersRouter.delete("/:id", requireAdmin, (req: Request, res: Response) => {
  const id = String(req.params.id);
  dropUserConnections(id);
  deleteUser(id);
  res.json({ ok: true });
});

usersRouter.post("/:id/password", requireAdmin, (req: Request, res: Response) => {
  const user = listUsers().find((entry) => entry.id === String(req.params.id));
  const password = String(req.body?.password ?? "");
  if (!user) {
    res.status(404).json({ error: "user not found" });
    return;
  }
  if (password.length < 8) {
    res.status(400).json({ error: "password must be at least 8 characters" });
    return;
  }
  setPassword(user.username, hashPassword(password));
  res.json({ ok: true });
});

/**
 * First boot bootstrap: creates the admin account from the environment so the
 * deployment never needs a default password baked into the build.
 */
export function bootstrapAdmin(): void {
  if (!env.adminUser || !env.adminPassword) return;
  if (findUserByName(env.adminUser)) return;
  createUser({
    id: crypto.randomUUID(),
    username: env.adminUser,
    passwordHash: hashPassword(env.adminPassword),
    role: "admin",
  });
}

export { createSessionToken };
