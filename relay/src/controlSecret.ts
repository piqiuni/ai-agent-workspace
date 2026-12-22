import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { windowsFileAclIsProtectedForHandle } from "./windowsFileAcl.js";

export { validateWindowsControlSecretAclSddl } from "./windowsFileAcl.js";

export interface ControlSecretFileMetadata {
  readonly platform: NodeJS.Platform;
  readonly isSymbolicLink: boolean;
  readonly isFile: boolean;
  readonly size: number;
  readonly mode: number;
  readonly uid: number;
  readonly expectedUid: number | null;
}

export function validateControlSecretFileMetadata(input: ControlSecretFileMetadata): boolean {
  if (
    input.isSymbolicLink ||
    !input.isFile ||
    input.size < 32 ||
    input.size > 4_097
  ) {
    return false;
  }
  if (input.platform === "win32") return true;
  return (
    input.expectedUid !== null &&
    input.uid === input.expectedUid &&
    (input.mode & 0o7777) === 0o600
  );
}

export function loadGatewayControlSecret(filePath: string): Buffer {
  try {
    if (lstatSync(filePath).isSymbolicLink()) throw new Error("secret file is a symlink");
    const noFollow =
      (constants as unknown as { readonly O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
    const fd = openSync(filePath, constants.O_RDONLY | noFollow);
    try {
      const info = fstatSync(fd);
      const identity = fstatSync(fd, { bigint: true });
      if (
        !validateControlSecretFileMetadata({
          platform: process.platform,
          isSymbolicLink: false,
          isFile: info.isFile(),
          size: info.size,
          mode: info.mode,
          uid: info.uid,
          expectedUid: process.getuid?.() ?? null,
        })
      ) {
        throw new Error("secret file metadata is unsafe");
      }
      if (
        process.platform === "win32" &&
        !windowsFileAclIsProtectedForHandle(filePath, {
          dev: identity.dev,
          ino: identity.ino,
        })
      ) {
        throw new Error("Windows secret file ACL is not protected");
      }
      const raw = new TextDecoder("utf-8", { fatal: true })
        .decode(readFileSync(fd))
        .replace(/[\r\n]+$/u, "");
      if (/[\u0000-\u001f\u007f]/u.test(raw)) throw new Error("invalid bytes");
      const secret = Buffer.from(raw, "utf8");
      if (secret.byteLength < 32 || secret.byteLength > 4_096) {
        throw new Error("invalid size");
      }
      return secret;
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new Error("invalid secret");
  }
}
