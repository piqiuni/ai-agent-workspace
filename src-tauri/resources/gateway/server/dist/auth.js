import crypto from "node:crypto";
import { findUserById, findUserByName, passwordHashOf } from "./db.js";
import { env, loadSecret } from "./env.js";
const COOKIE_NAME = "ch_session";
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const secret = loadSecret();
export function hashPassword(password) {
    const salt = crypto.randomBytes(16);
    const hash = crypto.scryptSync(password, salt, 32, {
        N: SCRYPT_N,
        r: SCRYPT_R,
        p: SCRYPT_P,
        maxmem: 64 * 1024 * 1024,
    });
    return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}
export function verifyPassword(password, stored) {
    const parts = stored.split("$");
    if (parts.length !== 6 || parts[0] !== "scrypt")
        return false;
    const [, n, r, p, salt, expected] = parts;
    const hash = crypto.scryptSync(password, Buffer.from(salt, "base64url"), 32, {
        N: Number(n),
        r: Number(r),
        p: Number(p),
        maxmem: 64 * 1024 * 1024,
    });
    const want = Buffer.from(expected, "base64url");
    return hash.length === want.length && crypto.timingSafeEqual(hash, want);
}
function sign(value) {
    return crypto.createHmac("sha256", secret).update(value).digest("base64url");
}
export function createSessionToken(userId) {
    const payload = { uid: userId, exp: Date.now() + env.sessionTtlMs };
    const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    return `${body}.${sign(body)}`;
}
export function readSessionToken(token) {
    if (!token)
        return null;
    const dot = token.lastIndexOf(".");
    if (dot <= 0)
        return null;
    const body = token.slice(0, dot);
    const mac = token.slice(dot + 1);
    if (sign(body) !== mac)
        return null;
    try {
        const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
        if (!payload.uid || !Number.isFinite(payload.exp) || payload.exp < Date.now())
            return null;
        return payload;
    }
    catch {
        return null;
    }
}
export function setSessionCookie(res, userId) {
    const token = createSessionToken(userId);
    res.cookie(COOKIE_NAME, token, {
        httpOnly: true,
        sameSite: "lax",
        secure: false,
        maxAge: env.sessionTtlMs,
        path: "/",
    });
}
export function clearSessionCookie(res) {
    res.clearCookie(COOKIE_NAME, { path: "/" });
}
export function currentUser(req) {
    const payload = readSessionToken(req.cookies?.[COOKIE_NAME]);
    if (!payload)
        return null;
    return findUserById(payload.uid);
}
export function requireUser(req, res, next) {
    const user = currentUser(req);
    if (!user) {
        res.status(401).json({ error: "unauthenticated" });
        return;
    }
    req.user = user;
    next();
}
export function requireAdmin(req, res, next) {
    const user = currentUser(req);
    if (!user) {
        res.status(401).json({ error: "unauthenticated" });
        return;
    }
    if (user.role !== "admin") {
        res.status(403).json({ error: "admin required" });
        return;
    }
    req.user = user;
    next();
}
export function authenticate(username, password) {
    const stored = passwordHashOf(username);
    if (!stored)
        return null;
    if (!verifyPassword(password, stored))
        return null;
    return findUserByName(username);
}
export function isAdmin(user) {
    return user.role === "admin";
}
export function roleOf(value) {
    return value === "admin" ? "admin" : "member";
}
//# sourceMappingURL=auth.js.map