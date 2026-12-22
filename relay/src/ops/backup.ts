import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { validatePublicRelayState } from "../control/snapshot.js";
import {
  PUBLIC_RELAY_BACKUP_VERSION,
  type PublicRelayStateSnapshot,
} from "../control/types.js";
import {
  deriveKey,
  isRecord,
  isSha256Hex,
  requireSafeInteger,
  validateSecretKey,
} from "../control/validation.js";
import {
  PublicStateStoreError,
  readPublicRelayStateFile,
  writePublicRelayStateFile,
} from "./stateStore.js";

const MAX_BACKUP_BYTES = 16 * 1024 * 1024;
const BACKUP_KEYS = [
  "schemaVersion",
  "createdAt",
  "snapshot",
  "sha256",
  "hmacSha256",
] as const;

export interface PublicRelayBackupEnvelope {
  readonly schemaVersion: typeof PUBLIC_RELAY_BACKUP_VERSION;
  readonly createdAt: number;
  readonly snapshot: PublicRelayStateSnapshot;
  readonly sha256: string;
  readonly hmacSha256: string;
}

export type BackupErrorCode =
  | "backup_file_exists"
  | "backup_integrity_mismatch"
  | "backup_invalid_json"
  | "backup_key_invalid"
  | "backup_read_failed"
  | "backup_restore_failed"
  | "backup_size_invalid"
  | "backup_snapshot_invalid"
  | "backup_state_invalid"
  | "backup_write_failed"
  | "invalid_path"
  | "restore_target_exists";

export class BackupError extends Error {
  readonly code: BackupErrorCode;

  constructor(code: BackupErrorCode, message: string) {
    super(message);
    this.name = "BackupError";
    this.code = code;
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  const fields = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  return `{${fields.join(",")}}`;
}

function integrityPayload(
  snapshot: PublicRelayStateSnapshot,
  createdAt: number,
): string {
  return canonicalJson({
    schemaVersion: PUBLIC_RELAY_BACKUP_VERSION,
    createdAt,
    snapshot,
  });
}

function backupAuthKey(rootKey: Uint8Array): Buffer {
  let validRoot: Buffer;
  try {
    validRoot = validateSecretKey(rootKey, "backup root key");
  } catch {
    throw new BackupError("backup_key_invalid", "backup root key must contain 32 to 64 bytes");
  }
  return deriveKey(validRoot, "sovrel-relay-public-backup-auth-v1");
}

function safeEqualHex(expected: string, actual: string): boolean {
  if (!isSha256Hex(expected) || !isSha256Hex(actual)) return false;
  return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(actual, "hex"));
}

export function createPublicRelayBackup(
  snapshot: PublicRelayStateSnapshot,
  options: { readonly rootKey: Uint8Array; readonly createdAt: number },
): PublicRelayBackupEnvelope {
  let validated: PublicRelayStateSnapshot;
  try {
    validated = validatePublicRelayState(snapshot);
    requireSafeInteger(options.createdAt, "createdAt", 0);
  } catch {
    throw new BackupError("backup_snapshot_invalid", "backup snapshot is invalid");
  }
  const authKey = backupAuthKey(options.rootKey);
  const payload = integrityPayload(validated, options.createdAt);
  const sha256 = createHash("sha256").update(payload, "utf8").digest("hex");
  const hmacSha256 = createHmac("sha256", authKey).update(payload, "utf8").digest("hex");
  return Object.freeze({
    schemaVersion: PUBLIC_RELAY_BACKUP_VERSION,
    createdAt: options.createdAt,
    snapshot: validated,
    sha256,
    hmacSha256,
  });
}

export function verifyPublicRelayBackup(
  value: unknown,
  options: { readonly rootKey: Uint8Array },
): PublicRelayBackupEnvelope {
  if (!isRecord(value)) {
    throw new BackupError("backup_integrity_mismatch", "backup envelope is invalid");
  }
  const actualKeys = Object.keys(value);
  if (
    actualKeys.length !== BACKUP_KEYS.length ||
    BACKUP_KEYS.some((key) => !Object.hasOwn(value, key)) ||
    value.schemaVersion !== PUBLIC_RELAY_BACKUP_VERSION ||
    !Number.isSafeInteger(value.createdAt) ||
    (value.createdAt as number) < 0 ||
    !isSha256Hex(value.sha256) ||
    !isSha256Hex(value.hmacSha256)
  ) {
    throw new BackupError("backup_integrity_mismatch", "backup envelope is invalid");
  }
  let snapshot: PublicRelayStateSnapshot;
  try {
    snapshot = validatePublicRelayState(value.snapshot);
  } catch {
    throw new BackupError("backup_snapshot_invalid", "backup snapshot is invalid");
  }
  const authKey = backupAuthKey(options.rootKey);
  const createdAt = value.createdAt as number;
  const payload = integrityPayload(snapshot, createdAt);
  const sha256 = createHash("sha256").update(payload, "utf8").digest("hex");
  const hmacSha256 = createHmac("sha256", authKey).update(payload, "utf8").digest("hex");
  if (!safeEqualHex(value.sha256, sha256) || !safeEqualHex(value.hmacSha256, hmacSha256)) {
    throw new BackupError("backup_integrity_mismatch", "backup integrity check failed");
  }
  return Object.freeze({
    schemaVersion: PUBLIC_RELAY_BACKUP_VERSION,
    createdAt,
    snapshot,
    sha256,
    hmacSha256,
  });
}

function assertAbsolutePath(filePath: string): string {
  if (typeof filePath !== "string" || !path.isAbsolute(filePath)) {
    throw new BackupError("invalid_path", "file path must be absolute");
  }
  return filePath;
}

export function assertDistinctPublicRelayPaths(
  stateFile: string,
  backupFile: string,
  field = "backup path",
): void {
  const state = assertAbsolutePath(stateFile);
  const backup = assertAbsolutePath(backupFile);
  const left = process.platform === "win32" ? state.toLowerCase() : state;
  const right = process.platform === "win32" ? backup.toLowerCase() : backup;
  if (path.resolve(left) === path.resolve(right)) {
    throw new BackupError("invalid_path", `${field} must differ from the state path`);
  }
}

export function publicRelayBackupFileExists(filePath: string): boolean {
  const absolute = assertAbsolutePath(filePath);
  try {
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink()) {
      throw new BackupError("invalid_path", "state or backup file must not be a symbolic link");
    }
    return true;
  } catch (error) {
    if (error instanceof BackupError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new BackupError("backup_read_failed", "backup file status could not be read");
  }
}

export function serializePublicRelayBackup(envelope: PublicRelayBackupEnvelope): string {
  return `${canonicalJson(envelope)}\n`;
}

export function writePublicRelayBackupFile(
  filePath: string,
  envelope: PublicRelayBackupEnvelope,
  options: { readonly overwrite?: boolean } = {},
): void {
  const absolute = assertAbsolutePath(filePath);
  const parent = path.dirname(absolute);
  let tempPath: string | null = null;
  try {
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    if (!statSync(parent).isDirectory()) {
      throw new BackupError("invalid_path", "backup parent must be a directory");
    }
    const existing = publicRelayBackupFileExists(absolute);
    if (existing) {
      const stat = lstatSync(absolute);
      if (!stat.isFile()) {
        throw new BackupError("invalid_path", "backup target must be a regular file");
      }
      if (!options.overwrite) {
        throw new BackupError("backup_file_exists", "backup target already exists");
      }
    }
    const data = Buffer.from(serializePublicRelayBackup(envelope), "utf8");
    tempPath = `${absolute}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    const fd = openSync(tempPath, "wx", 0o600);
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tempPath, absolute);
    tempPath = null;
    if (process.platform !== "win32") {
      try {
        const dirFd = openSync(parent, "r");
        try {
          fsyncSync(dirFd);
        } finally {
          closeSync(dirFd);
        }
      } catch {
        /* directory fsync is best effort */
      }
    }
    try {
      chmodSync(absolute, 0o600);
    } catch {
      /* mode bits are best effort on Windows */
    }
  } catch (error) {
    if (tempPath && existsSync(tempPath)) {
      try {
        rmSync(tempPath, { force: true });
      } catch {
        /* ignore cleanup failure */
      }
    }
    if (error instanceof BackupError) throw error;
    throw new BackupError("backup_write_failed", "backup file could not be written");
  }
}

export function parsePublicRelayBackup(
  text: string,
  options: { readonly rootKey: Uint8Array },
): PublicRelayBackupEnvelope {
  if (Buffer.byteLength(text, "utf8") > MAX_BACKUP_BYTES) {
    throw new BackupError("backup_size_invalid", "backup file exceeds the size limit");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new BackupError("backup_invalid_json", "backup file is not valid JSON");
  }
  return verifyPublicRelayBackup(parsed, options);
}

export function readPublicRelayBackupFile(
  filePath: string,
  options: { readonly rootKey: Uint8Array; readonly maxBytes?: number },
): PublicRelayBackupEnvelope {
  const absolute = assertAbsolutePath(filePath);
  const maxBytes = options.maxBytes ?? MAX_BACKUP_BYTES;
  let buffer: Buffer;
  try {
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new BackupError("invalid_path", "backup file must be a regular non-symlink file");
    }
    if (stat.size < 1 || stat.size > maxBytes) {
      throw new BackupError("backup_size_invalid", "backup file size is invalid");
    }
    buffer = readFileSync(absolute);
  } catch (error) {
    if (error instanceof BackupError) throw error;
    throw new BackupError("backup_read_failed", "backup file could not be read");
  }
  if (buffer.byteLength > maxBytes) {
    throw new BackupError("backup_size_invalid", "backup file exceeds the size limit");
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    throw new BackupError("backup_invalid_json", "backup file is not valid UTF-8");
  }
  return parsePublicRelayBackup(text, options);
}

export function createPublicRelayBackupFromStateFile(
  stateFile: string,
  backupFile: string,
  options: {
    readonly rootKey: Uint8Array;
    readonly createdAt: number;
    readonly overwrite?: boolean;
  },
): PublicRelayBackupEnvelope {
  assertDistinctPublicRelayPaths(stateFile, backupFile);
  let snapshot: PublicRelayStateSnapshot;
  try {
    snapshot = readPublicRelayStateFile(stateFile);
  } catch {
    throw new BackupError("backup_state_invalid", "state file is missing or invalid");
  }
  const envelope = createPublicRelayBackup(snapshot, {
    rootKey: options.rootKey,
    createdAt: options.createdAt,
  });
  writePublicRelayBackupFile(backupFile, envelope, {
    overwrite: options.overwrite ?? false,
  });
  return envelope;
}

export function restorePublicRelayBackupToStateFile(
  backupFile: string,
  stateFile: string,
  options: {
    readonly rootKey: Uint8Array;
    readonly replace?: boolean;
    readonly maxBytes?: number;
  },
): PublicRelayBackupEnvelope {
  assertDistinctPublicRelayPaths(stateFile, backupFile);
  const envelope = readPublicRelayBackupFile(backupFile, {
    rootKey: options.rootKey,
    ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
  });
  try {
    writePublicRelayStateFile(stateFile, envelope.snapshot, {
      overwrite: options.replace ?? false,
      ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
    });
  } catch (error) {
    if (error instanceof PublicStateStoreError && error.code === "state_file_exists") {
      throw new BackupError("restore_target_exists", "state file already exists; use replace");
    }
    throw new BackupError("backup_restore_failed", "backup could not be restored to state");
  }
  return envelope;
}
