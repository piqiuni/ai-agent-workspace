import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { RemoteSecurityMode } from "./remoteSecurity.js";
import { resolveWebRoot } from "./webRoot.js";

const root = path.resolve(process.cwd());

export const env = {
  port: Number(process.env.PORT || 8060),
  host: process.env.HOST || "0.0.0.0",
  dataDir: path.resolve(process.env.CODEX_HUB_DATA || path.join(root, "data")),
  webDir: resolveWebRoot({
    override: process.env.CODEX_HUB_WEB,
    cwd: root,
    moduleUrl: import.meta.url,
  }),
  sessionTtlMs: Number(process.env.CODEX_HUB_SESSION_TTL_MS || 30 * 24 * 3600_000),
  adminUser: process.env.CODEX_HUB_ADMIN_USER || "",
  adminPassword: process.env.CODEX_HUB_ADMIN_PASSWORD || "",
  codexBin: process.env.CODEX_HUB_CODEX_BIN || "codex",
  // Explicit overrides for Claude Code and AGY CLIs. When these env vars are
  // unset, local Host probing auto-sniffs PATH and standard user install paths;
  // setting them to empty/whitespace deliberately disables auto-sniffing.
  claudeBin: process.env.CODEX_HUB_CLAUDE_BIN || "",
  agyBin: process.env.CODEX_HUB_AGY_BIN || "",
  allowRegistration: /^(1|true|yes)$/i.test(process.env.CODEX_HUB_ALLOW_REGISTRATION || ""),
  allowInitialSetup: /^(1|true|yes)$/i.test(process.env.CODEX_HUB_ALLOW_INITIAL_SETUP || ""),
  remoteSecurityMode: (process.env.CODEX_HUB_REMOTE_SECURITY_MODE === "remote-secure"
    ? "remote-secure"
    : "loopback-dev") as RemoteSecurityMode,
};

export function ensureDataDir(): void {
  fs.mkdirSync(env.dataDir, { recursive: true, mode: 0o700 });
}

/**
 * Session cookies are HMAC-signed, so the hub needs a stable secret. Honour an
 * explicit `CODEX_HUB_SECRET`; otherwise persist a random one next to the DB so
 * restarts do not invalidate every session.
 */
export function loadSecret(): Buffer {
  const explicit = process.env.CODEX_HUB_SECRET?.trim();
  if (explicit) return Buffer.from(explicit, "utf8");

  ensureDataDir();
  const secretPath = path.join(env.dataDir, "secret.key");
  try {
    const existing = fs.readFileSync(secretPath, "utf8").trim();
    if (existing.length >= 32) return Buffer.from(existing, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const created = crypto.randomBytes(32).toString("base64url");
  fs.writeFileSync(secretPath, `${created}\n`, { mode: 0o600 });
  return Buffer.from(created, "utf8");
}
