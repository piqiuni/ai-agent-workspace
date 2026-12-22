import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { windowsFileAclIsProtectedForHandle } from "./windowsFileAcl.js";

export type RegularFileFailure = "unreadable" | "invalid" | "size" | "permissions";

export class RegularFileReadError extends Error {
  constructor(readonly reason: RegularFileFailure) {
    super(`regular file rejected: ${reason}`);
    this.name = "RegularFileReadError";
  }
}

export interface ProtectedFileMetadata {
  readonly platform: NodeJS.Platform;
  readonly isSymbolicLink: boolean;
  readonly isFile: boolean;
  readonly size: number;
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly expectedUid: number | null;
  readonly expectedGid: number | null;
  readonly allowedGids: readonly number[];
  readonly minBytes: number;
  readonly maxBytes: number;
  readonly aclProtected?: boolean;
}

export interface CurrentFileAccess {
  readonly uid: number | null;
  readonly gid: number | null;
  readonly gids: readonly number[];
}

export function currentFileAccess(): CurrentFileAccess {
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const gid = typeof process.getegid === "function" ? process.getegid() : null;
  const groups = typeof process.getgroups === "function" ? process.getgroups() : [];
  return {
    uid,
    gid,
    gids: [...new Set([...(gid === null ? [] : [gid]), ...groups])],
  };
}

/**
 * Private keys and secret files must not be executable or accessible to
 * unrelated users. Group read is accepted only for a group the process owns.
 */
export function validateProtectedFileMetadata(input: ProtectedFileMetadata): boolean {
  if (
    input.isSymbolicLink ||
    !input.isFile ||
    input.size < input.minBytes ||
    input.size > input.maxBytes
  ) {
    return false;
  }
  if (input.platform === "win32") return input.aclProtected === true;
  if (input.expectedUid === null || input.expectedGid === null) return false;
  if (input.uid !== input.expectedUid && input.uid !== 0) return false;
  const permissions = input.mode & 0o7777;
  if ((permissions & 0o400) === 0) return false;
  if ((permissions & 0o7137) !== 0) return false;
  if ((permissions & 0o040) !== 0 && !input.allowedGids.includes(input.gid)) return false;
  return true;
}

export interface ReadBoundedRegularFileOptions {
  readonly minBytes?: number;
  readonly maxBytes: number;
  readonly requireProtected?: boolean;
}

export function readBoundedRegularFile(
  filePath: string,
  options: ReadBoundedRegularFileOptions,
): Buffer {
  const minBytes = options.minBytes ?? 1;
  let before;
  try {
    before = lstatSync(filePath, { bigint: true });
  } catch {
    throw new RegularFileReadError("unreadable");
  }
  if (before.isSymbolicLink() || !before.isFile()) throw new RegularFileReadError("invalid");
  if (before.size < BigInt(minBytes) || before.size > BigInt(options.maxBytes)) {
    throw new RegularFileReadError("size");
  }
  let fd: number | null = null;
  try {
    const noFollow =
      (constants as unknown as { readonly O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
    fd = openSync(filePath, constants.O_RDONLY | noFollow);
    const after = fstatSync(fd);
    const identity = fstatSync(fd, { bigint: true });
    if (
      !after.isFile() ||
      identity.size < BigInt(minBytes) ||
      identity.size > BigInt(options.maxBytes) ||
      (before.ino !== 0n &&
        identity.ino !== 0n &&
        (before.ino !== identity.ino || before.dev !== identity.dev))
    ) {
      throw new RegularFileReadError("invalid");
    }
    if (options.requireProtected) {
      const access = currentFileAccess();
      const aclProtected =
        process.platform === "win32"
          ? windowsFileAclIsProtectedForHandle(filePath, {
              dev: identity.dev,
              ino: identity.ino,
            })
          : true;
      if (
        !validateProtectedFileMetadata({
          platform: process.platform,
          isSymbolicLink: false,
          isFile: after.isFile(),
          size: after.size,
          mode: after.mode,
          uid: after.uid,
          gid: after.gid,
          expectedUid: access.uid,
          expectedGid: access.gid,
          allowedGids: access.gids,
          minBytes,
          maxBytes: options.maxBytes,
          aclProtected,
        })
      ) {
        throw new RegularFileReadError("permissions");
      }
    }
    const buffer = readFileSync(fd);
    const finalIdentity = fstatSync(fd, { bigint: true });
    if (
      finalIdentity.dev !== identity.dev ||
      finalIdentity.ino !== identity.ino ||
      finalIdentity.size !== identity.size ||
      buffer.byteLength !== Number(identity.size)
    ) {
      throw new RegularFileReadError("invalid");
    }
    if (buffer.byteLength < minBytes || buffer.byteLength > options.maxBytes) {
      throw new RegularFileReadError("size");
    }
    return buffer;
  } catch (error) {
    if (error instanceof RegularFileReadError) throw error;
    throw new RegularFileReadError("unreadable");
  } finally {
    if (fd !== null) closeSync(fd);
  }
}
