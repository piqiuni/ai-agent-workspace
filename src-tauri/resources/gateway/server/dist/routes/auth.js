import crypto from "node:crypto";
import express from "express";
import { authenticate, clearSessionCookie, createSessionToken, currentUser, hashPassword, requireAdmin, roleOf, setSessionCookie, } from "../auth.js";
import { createInitialAdmin, createUser, deleteUser, findUserByName, listUsers, noteLoginAttempt, recentLoginAttempts, setPassword, } from "../db.js";
import { env } from "../env.js";
import { dropUserConnections } from "../hub.js";
export const authRouter = express.Router();
authRouter.get("/setup-status", (_req, res) => {
    res.json({ required: env.allowInitialSetup && listUsers().length === 0 });
});
authRouter.post("/setup", (req, res) => {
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
authRouter.post("/login", (req, res) => {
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
authRouter.post("/logout", (_req, res) => {
    clearSessionCookie(res);
    res.json({ ok: true });
});
authRouter.get("/me", (req, res) => {
    const user = currentUser(req);
    if (!user) {
        res.status(401).json({ error: "unauthenticated" });
        return;
    }
    res.json({ user: { id: user.id, username: user.username, role: user.role } });
});
export const usersRouter = express.Router();
usersRouter.get("/", requireAdmin, (_req, res) => {
    res.json({
        users: listUsers().map((user) => ({
            id: user.id,
            username: user.username,
            role: user.role,
            createdAt: user.createdAt,
        })),
    });
});
usersRouter.post("/", requireAdmin, (req, res) => {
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
usersRouter.delete("/:id", requireAdmin, (req, res) => {
    const id = String(req.params.id);
    dropUserConnections(id);
    deleteUser(id);
    res.json({ ok: true });
});
usersRouter.post("/:id/password", requireAdmin, (req, res) => {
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
export function bootstrapAdmin() {
    if (!env.adminUser || !env.adminPassword)
        return;
    if (findUserByName(env.adminUser))
        return;
    createUser({
        id: crypto.randomUUID(),
        username: env.adminUser,
        passwordHash: hashPassword(env.adminPassword),
        role: "admin",
    });
}
export { createSessionToken };
//# sourceMappingURL=auth.js.map