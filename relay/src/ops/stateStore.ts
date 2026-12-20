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
import { randomBytes } from "node:crypto";
import path from "node:path";
import { stateSnapshotError, validatePublicRelayState } from "../control/snapshot.js";
import {
  PUBLIC_RELAY_STATE_VERSION,
  type PublicRelayStateSnapshot,
} from "../control/types.js";

export const PUBLIC_RELAY_STATE_MAX_BYTES = 16 * 1024 * 1024;

export type PublicStateStoreErrorCode =
  | "invalid_path"
  | "state_file_exists"
  | "state_file_missing"
  | "state_invalid"
  | "state_read_failed"
  | "state_size_invalid"
  | "state_write_failed";

export class PublicStateStoreError extends Error {
  constructor(
    readonly code: PublicStateStoreErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PublicStateStoreError";
  }
}

function assertAbsolutePath(filePath: string): string {
  if (typeof filePath !== "string" || filePath.length === 0 || !path.isAbsolute(filePath)) {
    throw new PublicStateStoreError("invalid_path", "state path must be absolute");
  }
  return filePath;
}

function assertMaxBytes(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 64 * 1024 * 1024) {
    throw new RangeError("maxBytes must be an integer from 1 to 67108864");
  }
  return value;
}

export function emptyPublicRelayState(exportedAt: number): PublicRelayStateSnapshot {
  if (!Number.isSafeInteger(exportedAt) || exportedAt < 0) {
    throw new RangeError("exportedAt must be a non-negative integer");
  }
  return Object.freeze({
    schemaVersion: PUBLIC_RELAY_STATE_VERSION,
    exportedAt,
    accounts: Object.freeze([]),
    devices: Object.freeze([]),
    routes: Object.freeze([]),
    credentials: Object.freeze([]),
    pushCredentials: Object.freeze([]),
    audit: Object.freeze([]),
    accessMetadata: Object.freeze([]),
  });
}

export function publicRelayStateFileExists(filePath: string): boolean {
  const absolute = assertAbsolutePath(filePath);
  try {
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new PublicStateStoreError("invalid_path", "state path must be a regular file");
    }
    return true;
  } catch (error) {
    if (error instanceof PublicStateStoreError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new PublicStateStoreError("state_read_failed", "state file status could not be read");
  }
}

export function serializePublicRelayState(snapshot: PublicRelayStateSnapshot): string {
  let validated: PublicRelayStateSnapshot;
  try {
    validated = validatePublicRelayState(snapshot);
  } catch (error) {
    throw new PublicStateStoreError("state_invalid", stateSnapshotError(error));
  }
  return `${JSON.stringify(validated)}\n`;
}

export function readPublicRelayStateFile(
  filePath: string,
  options: { readonly maxBytes?: number } = {},
): PublicRelayStateSnapshot {
  const absolute = assertAbsolutePath(filePath);
  const maxBytes = assertMaxBytes(options.maxBytes ?? PUBLIC_RELAY_STATE_MAX_BYTES);
  let buffer: Buffer;
  try {
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new PublicStateStoreError("invalid_path", "state path must be a regular file");
    }
    if (stat.size < 1 || stat.size > maxBytes) {
      throw new PublicStateStoreError("state_size_invalid", "state file size is invalid");
    }
    buffer = readFileSync(absolute);
  } catch (error) {
    if (error instanceof PublicStateStoreError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new PublicStateStoreError("state_file_missing", "state file does not exist");
    }
    throw new PublicStateStoreError("state_read_failed", "state file could not be read");
  }
  if (buffer.byteLength > maxBytes) {
    throw new PublicStateStoreError("state_size_invalid", "state file exceeds the size limit");
  }
  let parsed: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    parsed = JSON.parse(text);
  } catch {
    throw new PublicStateStoreError("state_invalid", "state file is not valid UTF-8 JSON");
  }
  try {
    return validatePublicRelayState(parsed);
  } catch (error) {
    throw new PublicStateStoreError("state_invalid", stateSnapshotError(error));
  }
}

export function writePublicRelayStateFile(
  filePath: string,
  snapshot: PublicRelayStateSnapshot,
  options: { readonly overwrite?: boolean; readonly maxBytes?: number } = {},
): void {
  const absolute = assertAbsolutePath(filePath);
  const maxBytes = assertMaxBytes(options.maxBytes ?? PUBLIC_RELAY_STATE_MAX_BYTES);
  const data = Buffer.from(serializePublicRelayState(snapshot), "utf8");
  if (data.byteLength > maxBytes) {
    throw new PublicStateStoreError("state_size_invalid", "state snapshot exceeds the size limit");
  }
  const parent = path.dirname(absolute);
  let tempPath: string | null = null;
  try {
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    if (!statSync(parent).isDirectory()) {
      throw new PublicStateStoreError("invalid_path", "state parent must be a directory");
    }
    if (publicRelayStateFileExists(absolute) && !(options.overwrite ?? true)) {
      throw new PublicStateStoreError("state_file_exists", "state file already exists");
    }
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
    try {
      chmodSync(absolute, 0o600);
    } catch {
      /* mode bits are best effort on Windows */
    }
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
  } catch (error) {
    if (tempPath && existsSync(tempPath)) {
      try {
        rmSync(tempPath, { force: true });
      } catch {
        /* ignore cleanup failure */
      }
    }
    if (error instanceof PublicStateStoreError) throw error;
    throw new PublicStateStoreError("state_write_failed", "state file could not be written");
  }
}
