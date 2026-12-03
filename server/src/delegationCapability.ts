import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { env } from "./env.js";

/**
 * One-time, process-local capability files for the CLI delegation entry.
 *
 * The file name is the bearer secret. Gateway boot replaces `.boot`, so files
 * minted by an earlier process can never be replayed. Issuance is reachable
 * only through the direct-loopback control-bearer endpoint used by the native
 * Tauri shell; the browser never receives that control secret.
 */

export const DELEGATION_CAPABILITY_TTL_MS = 60_000;
const CAPABILITY_DIRECTORY = "agent-capabilities";
const BOOT_MARKER = ".boot";
const CONTROL_MARKER = ".control";
const CONTROL_SECRET_PATTERN = /^[0-9a-f]{64}$/;
const MAX_CONSUMED_NONCES = 4_096;
const MAX_CLEANUP_ENTRIES = 1_024;
const NONCE_PATTERN = /^[0-9a-f]{64}$/;
const CONTROL_MAX_BYTES = 256;
const CAPABILITY_MAX_BYTES = 8 * 1024;
const ISSUANCE_MIN_INTERVAL_MS = 2_000;
const ISSUANCE_WINDOW_MS = 60_000;
const ISSUANCE_MAX_PER_WINDOW = 8;

const BOOT_NONCE = crypto.randomBytes(24).toString("hex");
// Read only by the local Tauri process. It never crosses the browser boundary
// and is regenerated on boot, so a stale caller cannot keep minting.
const CONTROL_SECRET = crypto.randomBytes(32).toString("hex");
const consumedNonces = new Set<string>();
let issuanceWindow: number[] = [];
let lastIssuanceReservationAt: number | null = null;

/**
 * Windows ACLs are not inspected. Managed Gateways use a per-user app-local
 * data directory, but CODEX_HUB_DATA can point elsewhere and Node cannot verify
 * the effective ACL. Callers must not present this as private to other Windows
 * identities. Even on POSIX, the 0700/0600 mode does not stop another process
 * running as the same user; the one-use nonce, not filesystem privacy, is the
 * capability boundary.
 */
export const DELEGATION_CAPABILITY_ACL_UNVERIFIED = process.platform === "win32";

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
  aclUnverified: boolean;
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

function controlMarkerPath(): string {
  return path.join(capabilityDirectory(), CONTROL_MARKER);
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function assertMarkerDestinationSafe(marker: string): void {
  const existing = fs.lstatSync(marker, { throwIfNoEntry: false });
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error("delegation capability marker must be a regular file");
  }
}

function ensureCapabilityDirectory(): string {
  const directory = capabilityDirectory();
  const existing = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error("delegation capability directory must be a real directory");
    }
  } else {
    // The Gateway data directory already exists. Creating only this leaf keeps
    // recursive traversal from accepting a symlinked ancestor.
    fs.mkdirSync(directory, { mode: 0o700 });
  }
  if (process.platform !== "win32") {
    // mkdir mode only applies on first creation; a legacy directory must not
    // let other OS users list nonce filenames.
    fs.chmodSync(directory, 0o700);
  }
  const parentReal = fs.realpathSync(path.dirname(directory));
  const directoryReal = fs.realpathSync(directory);
  if (!samePath(directoryReal, path.join(parentReal, path.basename(directory)))) {
    throw new Error("delegation capability directory resolves through a link");
  }
  return directory;
}

function atomicWriteMarker(marker: string, content: string): void {
  const directory = capabilityDirectory();
  const directoryReal = fs.realpathSync(directory);
  const temporary = path.join(
    directory,
    `.${path.basename(marker)}.${crypto.randomUUID()}.tmp`,
  );
  try {
    const handle = fs.openSync(temporary, "wx", 0o600);
    try {
      fs.writeFileSync(handle, content);
      fs.fsyncSync(handle);
    } finally {
      fs.closeSync(handle);
    }
    const temporaryReal = fs.realpathSync(temporary);
    if (!samePath(path.dirname(temporaryReal), directoryReal)) {
      throw new Error("delegation capability marker temporary escaped its directory");
    }
    // Rename replaces the destination entry itself and never writes through a
    // link. Recheck immediately before the atomic replace.
    assertMarkerDestinationSafe(marker);
    fs.renameSync(temporary, marker);
    const written = fs.lstatSync(marker);
    if (!written.isFile() || written.isSymbolicLink()) {
      throw new Error("delegation capability marker is not a regular file");
    }
    if (process.platform !== "win32") fs.chmodSync(marker, 0o600);
  } catch (error) {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      /* best effort */
    }
    throw error;
  }
  try {
    const directoryHandle = fs.openSync(directory, "r");
    try {
      fs.fsyncSync(directoryHandle);
    } finally {
      fs.closeSync(directoryHandle);
    }
  } catch {
    /* directory fsync is unsupported on some Windows volumes */
  }
}

/**
 * Read one regular file through a single handle. POSIX opens with O_NOFOLLOW;
 * Windows still skips reparse entries observed by lstat and rechecks the opened
 * handle. A same-user replacement during the lstat/open window remains a
 * documented residual risk.
 */
function readRegularFileNoFollow(filePath: string, maximum: number): string | null {
  try {
    const before = fs.lstatSync(filePath);
    if (!before.isFile() || before.isSymbolicLink() || before.size > maximum) return null;
    const parentReal = fs.realpathSync(path.dirname(filePath));
    const fileReal = fs.realpathSync(filePath);
    if (!samePath(path.dirname(fileReal), parentReal)) return null;

    const noFollow = process.platform === "win32" ? 0 : (fs.constants.O_NOFOLLOW ?? 0);
    const handle = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow);
    try {
      const opened = fs.fstatSync(handle);
      if (!opened.isFile() || opened.size > maximum) return null;
      if (
        process.platform !== "win32" &&
        (opened.mode & 0o077) !== 0
      ) {
        return null;
      }
      return fs.readFileSync(handle, "utf8");
    } finally {
      fs.closeSync(handle);
    }
  } catch {
    return null;
  }
}

/**
 * Per-boot issuance gate. The control bearer is random but not a human-facing
 * rate limit; replaying it must not mint an unbounded set of capability files.
 * Malformed, forbidden and unknown-session requests are rejected before this
 * reservation and therefore cost no issuance slot.
 */
export function reserveDelegationCapabilityIssuance(now = Date.now()): boolean {
  if (!Number.isSafeInteger(now) || now < 0) return false;
  if (lastIssuanceReservationAt !== null) {
    const elapsed = now - lastIssuanceReservationAt;
    if (elapsed < ISSUANCE_MIN_INTERVAL_MS) return false;
  }
  while (
    issuanceWindow.length > 0 &&
    issuanceWindow[0]! <= now - ISSUANCE_WINDOW_MS
  ) {
    issuanceWindow.shift();
  }
  if (issuanceWindow.length >= ISSUANCE_MAX_PER_WINDOW) return false;
  lastIssuanceReservationAt = now;
  issuanceWindow.push(now);
  return true;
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
  const bootMarker = bootMarkerPath();
  const controlMarker = controlMarkerPath();
  // Reject both links before replacing either marker so startup cannot leave a
  // half-rotated boot after following one path.
  assertMarkerDestinationSafe(bootMarker);
  assertMarkerDestinationSafe(controlMarker);
  atomicWriteMarker(
    bootMarker,
    `${JSON.stringify({ bootNonce: BOOT_NONCE, startedAt: Date.now() })}\n`,
  );
  atomicWriteMarker(controlMarker, `${CONTROL_SECRET}\n`);
  issuanceWindow = [];
  lastIssuanceReservationAt = null;

  const now = Date.now();
  let inspected = 0;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (inspected >= MAX_CLEANUP_ENTRIES) break;
    if (!entry.isFile() || !entry.name.endsWith(".token")) continue;
    inspected += 1;
    const filePath = path.join(directory, entry.name);
    const token = entry.name.slice(0, -".token".length);
    try {
      const stat = fs.lstatSync(filePath);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      if (now - stat.mtimeMs > DELEGATION_CAPABILITY_TTL_MS) {
        fs.unlinkSync(filePath);
        continue;
      }
    } catch {
      continue;
    }
    const raw = readRegularFileNoFollow(filePath, CAPABILITY_MAX_BYTES);
    if (raw === null) continue;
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
 * The control bearer belongs to this boot only. Matching the in-memory value
 * rejects a secret from an earlier process; re-reading the file rejects a
 * removed or externally rotated marker during this process.
 */
export function verifyDelegationControlSecret(presented: string): boolean {
  if (!CONTROL_SECRET_PATTERN.test(presented)) return false;
  if (!crypto.timingSafeEqual(Buffer.from(presented, "utf8"), Buffer.from(CONTROL_SECRET, "utf8"))) {
    return false;
  }
  const marker = readRegularFileNoFollow(controlMarkerPath(), CONTROL_MAX_BYTES);
  return marker?.trim() === CONTROL_SECRET;
}

/**
 * Mints a one-use capability after the trusted local caller has proven the
 * user, source Agent, Host and main session binding. This function only freezes
 * that binding; it never dispatches, executes or contacts a Provider.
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
  return {
    nonce,
    filePath,
    issuedAt,
    expiresAt,
    aclUnverified: DELEGATION_CAPABILITY_ACL_UNVERIFIED,
  };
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
    const raw = readRegularFileNoFollow(filePath, CAPABILITY_MAX_BYTES);
    if (raw === null) return null;
    const binding = parseStoredCapability(token, raw, now);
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
