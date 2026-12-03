import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { env } from "./env.js";

/**
 * One-time, process-local capability files for the CLI delegation entry.
 *
 * The file name is the bearer secret. Gateway boot replaces `.boot`, so files
 * minted by an earlier process can never be replayed. Issuance is deliberately
 * not mounted on an HTTP route; a trusted local caller must select the bound
 * main session and invoke `issueDelegationCapability` in-process.
 */

export const DELEGATION_CAPABILITY_TTL_MS = 60_000;
const CAPABILITY_DIRECTORY = "agent-capabilities";
const BOOT_MARKER = ".boot";
const MAX_CONSUMED_NONCES = 4_096;
const MAX_CLEANUP_ENTRIES = 1_024;
const NONCE_PATTERN = /^[0-9a-f]{64}$/;

const BOOT_NONCE = crypto.randomBytes(24).toString("hex");
const consumedNonces = new Set<string>();

export interface DelegationCapabilityBinding {
  userId: string;
  sourceAgentId: string;
  sourceHostId: string;
  sourceSessionId: string;
}

interface DelegationCapabilityFile extends DelegationCapabilityBinding {
  version: 1;
  nonce: string;
  bootNonce: string;
  issuedAt: number;
  expiresAt: number;
}

export interface IssuedDelegationCapability {
  nonce: string;
  filePath: string;
  issuedAt: number;
  expiresAt: number;
}

export interface IssueDelegationCapabilityOptions {
  /** Deterministic seam for the O_EXCL collision test. */
  nonce?: string;
  now?: number;
}

function capabilityDirectory(): string {
  return path.join(env.dataDir, CAPABILITY_DIRECTORY);
}

function capabilityPath(nonce: string): string {
  return path.join(capabilityDirectory(), `${nonce}.token`);
}

function bootMarkerPath(): string {
  return path.join(capabilityDirectory(), BOOT_MARKER);
}

function ensureCapabilityDirectory(): string {
  const directory = capabilityDirectory();
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    // mkdir mode only applies on first creation; a legacy directory must not
    // let other OS users list nonce filenames.
    fs.chmodSync(directory, 0o700);
  }
  return directory;
}

function validBindingPart(value: string, maximum: number): boolean {
  return value.length > 0 && value.length <= maximum && !/[\u0000-\u001f]/.test(value);
}

function parseStoredCapability(
  token: string,
  raw: string,
  now: number,
): DelegationCapabilityBinding | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const file = value as Partial<DelegationCapabilityFile>;
  const issuedAt = file.issuedAt;
  const expiresAt = file.expiresAt;
  if (
    file.version !== 1 ||
    file.nonce !== token ||
    file.bootNonce !== BOOT_NONCE ||
    typeof issuedAt !== "number" ||
    typeof expiresAt !== "number" ||
    !Number.isInteger(issuedAt) ||
    !Number.isInteger(expiresAt) ||
    expiresAt !== issuedAt + DELEGATION_CAPABILITY_TTL_MS ||
    issuedAt > now + 1_000 ||
    expiresAt <= now
  ) {
    return null;
  }
  if (
    typeof file.userId !== "string" ||
    typeof file.sourceAgentId !== "string" ||
    typeof file.sourceHostId !== "string" ||
    typeof file.sourceSessionId !== "string" ||
    !validBindingPart(file.userId, 100) ||
    !validBindingPart(file.sourceAgentId, 100) ||
    !validBindingPart(file.sourceHostId, 100) ||
    !validBindingPart(file.sourceSessionId, 512)
  ) {
    return null;
  }
  return {
    userId: file.userId,
    sourceAgentId: file.sourceAgentId,
    sourceHostId: file.sourceHostId,
    sourceSessionId: file.sourceSessionId,
  };
}

/**
 * Called once by Gateway startup. The new boot marker invalidates every token
 * minted by an earlier process; stale files are removed on a best-effort basis.
 */
export function initializeDelegationCapabilities(): void {
  const directory = ensureCapabilityDirectory();
  fs.writeFileSync(
    bootMarkerPath(),
    `${JSON.stringify({ bootNonce: BOOT_NONCE, startedAt: Date.now() })}\n`,
    { mode: 0o600 },
  );
  if (process.platform !== "win32") fs.chmodSync(bootMarkerPath(), 0o600);

  const now = Date.now();
  let inspected = 0;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (inspected >= MAX_CLEANUP_ENTRIES) break;
    if (!entry.isFile() || !entry.name.endsWith(".token")) continue;
    inspected += 1;
    const filePath = path.join(directory, entry.name);
    const token = entry.name.slice(0, -".token".length);
    let raw = "";
    try {
      const stat = fs.statSync(filePath);
      if (now - stat.mtimeMs > DELEGATION_CAPABILITY_TTL_MS) {
        fs.unlinkSync(filePath);
        continue;
      }
      raw = fs.readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    if (!parseStoredCapability(token, raw, now)) {
      try {
        fs.unlinkSync(filePath);
      } catch {
        /* best effort */
      }
    }
  }
}

/**
 * Local-only issuer helper. It is intentionally not imported by any route.
 * The caller must already have selected a user, source Agent, Host and main
 * session; this function only freezes that binding into a one-use capability.
 */
export function issueDelegationCapability(
  binding: DelegationCapabilityBinding,
  options: IssueDelegationCapabilityOptions = {},
): IssuedDelegationCapability {
  if (
    !validBindingPart(String(binding.userId ?? ""), 100) ||
    !validBindingPart(String(binding.sourceAgentId ?? ""), 100) ||
    !validBindingPart(String(binding.sourceHostId ?? ""), 100) ||
    !validBindingPart(String(binding.sourceSessionId ?? ""), 512)
  ) {
    throw new Error("delegation capability binding is invalid");
  }

  const nonce = options.nonce ?? crypto.randomBytes(32).toString("hex");
  if (!NONCE_PATTERN.test(nonce)) {
    throw new Error("delegation capability nonce is invalid");
  }
  const issuedAt = options.now ?? Date.now();
  const expiresAt = issuedAt + DELEGATION_CAPABILITY_TTL_MS;
  ensureCapabilityDirectory();

  const file: DelegationCapabilityFile = {
    version: 1,
    nonce,
    userId: binding.userId,
    sourceAgentId: binding.sourceAgentId,
    sourceHostId: binding.sourceHostId,
    sourceSessionId: binding.sourceSessionId,
    bootNonce: BOOT_NONCE,
    issuedAt,
    expiresAt,
  };
  const filePath = capabilityPath(nonce);
  // `wx` is O_WRONLY|O_CREAT|O_EXCL|O_TRUNC: a caller-chosen nonce can never
  // overwrite an outstanding capability.
  fs.writeFileSync(filePath, `${JSON.stringify(file)}\n`, { flag: "wx", mode: 0o600 });
  return { nonce, filePath, issuedAt, expiresAt };
}

function markConsumed(nonce: string): void {
  consumedNonces.add(nonce);
  while (consumedNonces.size > MAX_CONSUMED_NONCES) {
    const oldest = consumedNonces.values().next().value as string | undefined;
    if (oldest === undefined) break;
    consumedNonces.delete(oldest);
  }
}

function safeTokenFile(token: string): boolean {
  return NONCE_PATTERN.test(token) && capabilityPath(token).startsWith(capabilityDirectory() + path.sep);
}

function modeIsPrivate(filePath: string): boolean {
  if (process.platform === "win32") return true;
  const stat = fs.statSync(filePath);
  return (stat.mode & 0o077) === 0;
}

/**
 * Validate and consume one capability. The token is marked used before the
 * caller performs any other work, and its file is unlinked even if later plan
 * validation rejects the request.
 */
export function takeDelegationCapability(
  token: string,
  now = Date.now(),
): DelegationCapabilityBinding | null {
  if (!safeTokenFile(token) || consumedNonces.has(token)) return null;
  const filePath = capabilityPath(token);
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || !modeIsPrivate(filePath)) return null;
    const binding = parseStoredCapability(token, fs.readFileSync(filePath, "utf8"), now);
    if (!binding) return null;
    markConsumed(token);
    try {
      fs.unlinkSync(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return binding;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
