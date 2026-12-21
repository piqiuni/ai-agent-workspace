import fs from "node:fs";
import path from "node:path";
import type { HostPathSemantics } from "../contracts.js";
import type { HostRow } from "../db.js";
import { isHostPathWithinScope } from "../hostPath.js";
import { sameHostPath } from "../hostPathRealPath.js";
import { runRemoteAsync } from "../rpc/host-connection.js";
import {
  runWindowsPinnedImageReader,
  WindowsPinnedImageReaderUnavailableError,
} from "../windowsPinnedImageReader.js";
import type { MediaRef } from "./types.js";

export const SUPPORTED_IMAGE_MIMES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
] as const;
export type SupportedImageMime = (typeof SUPPORTED_IMAGE_MIMES)[number];

export const MAX_CLAUDE_IMAGES = 20;
export const MAX_CLAUDE_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_CLAUDE_TOTAL_IMAGE_BYTES = 25 * 1024 * 1024;
export const MAX_AGY_IMAGES = 20;
export const MAX_AGY_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_AGY_TOTAL_IMAGE_BYTES = 24 * 1024 * 1024;

const PINNED_REMOTE_READ_HEADER = "SOVREL_IMAGE_READ_V1";
const PINNED_REMOTE_READ_SCRIPT = String.raw`
import base64
import errno
import os
import stat
import sys

root_arg, target_arg, max_arg = sys.argv[1:4]
max_bytes = int(max_arg)
if not hasattr(os, "O_NOFOLLOW") or not hasattr(os, "O_DIRECTORY") or not hasattr(os, "O_CLOEXEC"):
    sys.exit(11)
if os.open not in getattr(os, "supports_dir_fd", set()):
    sys.exit(11)

O_CLOEXEC = os.O_CLOEXEC
O_NOFOLLOW = os.O_NOFOLLOW
O_DIRECTORY = os.O_DIRECTORY
O_NONBLOCK = getattr(os, "O_NONBLOCK", 0)

def open_directory_chain(directory):
    if not os.path.isabs(directory):
        sys.exit(7)
    current = os.open(os.path.sep, os.O_RDONLY | O_DIRECTORY | O_CLOEXEC)
    try:
        for part in (value for value in directory.split(os.path.sep) if value):
            if part in (".", ".."):
                sys.exit(7)
            try:
                following = os.open(
                    part,
                    os.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC,
                    dir_fd=current,
                )
            except FileNotFoundError:
                sys.exit(6)
            except OSError as exc:
                sys.exit(7 if exc.errno in (errno.ELOOP, errno.ENOTDIR) else 11)
            os.close(current)
            current = following
        return current
    except BaseException:
        try:
            os.close(current)
        except OSError:
            pass
        raise

real_root = ""
walk_root = os.path.sep
reported_target = os.path.abspath(target_arg)
if root_arg:
    if not os.path.isdir(root_arg):
        sys.exit(6)
    real_root = os.path.realpath(root_arg)
    walk_root = real_root
else:
    target_abs = os.path.abspath(target_arg)
    walk_root = os.path.realpath(os.path.dirname(target_abs))
    reported_target = os.path.normpath(os.path.join(walk_root, os.path.basename(target_abs)))

try:
    if os.path.commonpath([walk_root, reported_target]) != walk_root:
        sys.exit(7)
except ValueError:
    sys.exit(7)
relative = os.path.relpath(reported_target, walk_root)
if relative == ".":
    sys.exit(8)
parts = relative.split(os.path.sep)
if not parts or any(part in ("", ".", "..") for part in parts):
    sys.exit(7)

parent_fds = []
fd = None
try:
    parent = open_directory_chain(walk_root)
    parent_fds.append(parent)
    for part in parts[:-1]:
        try:
            parent = os.open(
                part,
                os.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC,
                dir_fd=parent,
            )
        except FileNotFoundError:
            sys.exit(4)
        except OSError as exc:
            sys.exit(7 if exc.errno in (errno.ELOOP, errno.ENOTDIR) else 11)
        parent_fds.append(parent)
    try:
        fd = os.open(
            parts[-1],
            os.O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK,
            dir_fd=parent,
        )
    except FileNotFoundError:
        sys.exit(4)
    except OSError as exc:
        sys.exit(7 if exc.errno in (errno.ELOOP, errno.ENOTDIR) else 11)

    details = os.fstat(fd)
    if not stat.S_ISREG(details.st_mode):
        sys.exit(8)
    if details.st_size <= 0:
        sys.exit(9)
    if details.st_size > max_bytes:
        sys.exit(10)

    out = sys.stdout.buffer
    out.write(b"SOVREL_IMAGE_READ_V1\n")
    root_value = base64.b64encode(os.fsencode(real_root)) or b"-"
    target_value = base64.b64encode(os.fsencode(reported_target)) or b"-"
    out.write(root_value + b"\n")
    out.write(target_value + b"\n")
    remaining = details.st_size
    while remaining:
        chunk = os.read(fd, min(65535, remaining))
        if not chunk:
            sys.exit(11)
        out.write(base64.b64encode(chunk))
        remaining -= len(chunk)
    out.write(b"\n")
finally:
    if fd is not None:
        os.close(fd)
    for parent in reversed(parent_fds):
        try:
            os.close(parent)
        except OSError:
            pass
`;

export function pinnedRemoteImageReadCommand(
  root: string,
  absolutePath: string,
  maxBytes: number,
): string[] {
  return [
    "python3",
    "-c",
    PINNED_REMOTE_READ_SCRIPT,
    root,
    absolutePath,
    String(maxBytes),
  ];
}

const MIME_EXTENSION: Record<SupportedImageMime, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

export class ImageAttachmentError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = "ImageAttachmentError";
  }
}

export interface SessionImageAttachment {
  name: string;
  mimeHint: string | null;
  bytesHint: number | null;
  /** Canonical Host path after token/workspace verification. Never serialized to the browser. */
  path?: string;
  /** Host-side containment authority captured with the verified path. */
  readScope?: VerifiedAttachmentReadScope;
  /** Only for bounded browser fallbacks that already carry a data URL. */
  dataUrl?: string;
  /** Browser-safe media reference for transcript visibility. */
  media: MediaRef;
}

export interface VerifiedAttachmentReadScope {
  root: string;
  semantics: HostPathSemantics;
}

export interface ImagePayloadRuntime {
  /** Test seam for deterministic SSH read results. */
  runRemoteAsync?: typeof runRemoteAsync;
}

export interface PreparedImagePayload {
  name: string;
  mimeType: SupportedImageMime;
  bytes: number;
  base64: string;
  media: MediaRef;
}

export interface ParsedDataImageUrl {
  mime: string;
  base64: string;
  bytes: number;
}

export function isSupportedImageMime(value: string): value is SupportedImageMime {
  return (SUPPORTED_IMAGE_MIMES as readonly string[]).includes(value);
}

export function imageExtensionForMime(mime: string): string {
  return isSupportedImageMime(mime) ? MIME_EXTENSION[mime] : "img";
}

export function sniffImageMime(buffer: Buffer): SupportedImageMime | null {
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "image/png";
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (buffer.length >= 6) {
    const header = buffer.subarray(0, 6).toString("ascii");
    if (header === "GIF87a" || header === "GIF89a") return "image/gif";
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

function decodeBase64Strict(raw: string): Buffer | null {
  const compact = raw.replace(/\s+/g, "");
  if (!compact || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    return null;
  }
  return Buffer.from(compact, "base64");
}

export function parseDataImageUrl(value: string): ParsedDataImageUrl | null {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(value.trim());
  if (!match) return null;
  const mime = match[1]!.toLowerCase();
  const base64 = match[2]!.replace(/\s+/g, "");
  const buffer = decodeBase64Strict(base64);
  if (!buffer) return null;
  return { mime, base64, bytes: buffer.byteLength };
}

export function imageMediaRefFromBase64(
  mime: string,
  base64: string,
  name?: string | null,
): MediaRef | null {
  const normalizedMime = mime.toLowerCase();
  if (!isSupportedImageMime(normalizedMime)) return null;
  const decoded = decodeBase64Strict(base64);
  if (!decoded || decoded.byteLength === 0) return null;
  if (sniffImageMime(decoded) !== normalizedMime) return null;
  const normalizedBase64 = base64.replace(/\s+/g, "");
  return {
    kind: "image",
    url: `data:${normalizedMime};base64,${normalizedBase64}`,
    mime: normalizedMime,
    name: name?.trim() || `image.${imageExtensionForMime(normalizedMime)}`,
    bytes: decoded.byteLength,
  };
}

function changedImageError(): ImageAttachmentError {
  return new ImageAttachmentError(
    "image attachment changed after path verification",
    409,
    "media_unreadable",
  );
}

export function hasReliableLocalFileIdentity(
  stat: Pick<fs.BigIntStats, "dev" | "ino">,
): boolean {
  return stat.dev !== 0n && stat.ino !== 0n;
}

function localRealPath(absolutePath: string): string {
  try {
    return typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native(absolutePath)
      : fs.realpathSync(absolutePath);
  } catch {
    throw changedImageError();
  }
}

function checkIdentity(handle: fs.BigIntStats, current: fs.BigIntStats): void {
  if (handle.dev !== current.dev || handle.ino !== current.ino) {
    throw changedImageError();
  }
}

function readPinnedLocalBytes(
  fd: number,
  stat: fs.BigIntStats,
  maxBytes: number,
): Buffer {
  if (!stat.isFile()) {
    throw new ImageAttachmentError("image attachment is not a file", 400, "invalid_image");
  }
  if (stat.size <= 0) {
    throw new ImageAttachmentError("image attachment is empty", 422, "media_empty");
  }
  if (stat.size > maxBytes) {
    throw new ImageAttachmentError(
      `image attachment exceeds ${maxBytes} bytes`,
      413,
      "media_too_large",
    );
  }
  const length = Number(stat.size);
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const read = fs.readSync(fd, buffer, offset, length - offset, offset);
    if (read === 0) {
      throw changedImageError();
    }
    offset += read;
  }
  return buffer;
}

/** Unscoped Hub upload tokens only; workspace/local-artifact reads use the pinned root-relative path. */
function readLocalImageBytes(
  absolutePath: string,
  maxBytes: number,
): Buffer {
  const noFollow =
    typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
  let fd: number;
  try {
    fd = fs.openSync(absolutePath, fs.constants.O_RDONLY | noFollow);
  } catch {
    throw new ImageAttachmentError("image attachment is not readable", 404, "media_not_found");
  }
  try {
    const handleStat = fs.fstatSync(fd, { bigint: true });
    if (!hasReliableLocalFileIdentity(handleStat)) {
      throw changedImageError();
    }
    const realTarget = localRealPath(absolutePath);
    let current: fs.BigIntStats;
    try {
      current = fs.statSync(realTarget, { bigint: true });
    } catch {
      throw changedImageError();
    }
    checkIdentity(handleStat, current);
    return readPinnedLocalBytes(fd, handleStat, maxBytes);
  } finally {
    fs.closeSync(fd);
  }
}

function remoteReadError(code: number | null, maxBytes: number): ImageAttachmentError {
  if (code === 4) {
    return new ImageAttachmentError("image attachment is not readable", 404, "media_not_found");
  }
  if (code === 8) {
    return new ImageAttachmentError("image attachment is not a file", 400, "invalid_image");
  }
  if (code === 9) {
    return new ImageAttachmentError("image attachment is empty", 422, "media_empty");
  }
  if (code === 10) {
    return new ImageAttachmentError(
      `image attachment exceeds ${maxBytes} bytes`,
      413,
      "media_too_large",
    );
  }
  if (code === 6 || code === 7) {
    return changedImageError();
  }
  if (code === 5 || code === 11 || code === 127) {
    return new ImageAttachmentError(
      "Host cannot read a pinned image file safely",
      409,
      "media_unreadable",
    );
  }
  return new ImageAttachmentError("image attachment is not readable", 502, "media_unreadable");
}

function decodeRemotePath(value: string): string | null {
  if (value === "-") return "";
  const decoded = decodeBase64Strict(value);
  return decoded ? decoded.toString("utf8") : null;
}

async function readRemoteImageBytes(
  host: HostRow,
  absolutePath: string,
  maxBytes: number,
  readScope: VerifiedAttachmentReadScope | undefined,
  runtime: ImagePayloadRuntime,
  signal?: AbortSignal,
): Promise<Buffer> {
  const run = runtime.runRemoteAsync ?? runRemoteAsync;
  let result: {
    ok: boolean;
    stdout: string;
    stderr: string;
    code: number | null;
    timedOut: boolean;
    stdoutOverflow?: boolean;
  };
  if (host.config.kind === "local" && process.platform === "win32") {
    try {
      result = await runWindowsPinnedImageReader(
        readScope?.root ?? "",
        absolutePath,
        maxBytes,
        { signal },
      );
    } catch (error) {
      if (error instanceof WindowsPinnedImageReaderUnavailableError) {
        if (error.code === "busy") {
          throw new ImageAttachmentError(
            "image reader is busy; retry after active images finish",
            503,
            "image_reader_busy",
          );
        }
        throw new ImageAttachmentError(
          "verified root-relative image reads are unavailable on this Host",
          409,
          "media_unreadable",
        );
      }
      throw error;
    }
  } else {
    const stdoutLimitBytes = 4 * Math.ceil(maxBytes / 3) + 64 * 1024;
    result = await run(
      host.config,
      pinnedRemoteImageReadCommand(readScope?.root ?? "", absolutePath, maxBytes),
      120_000,
      10,
      signal,
      {
        stdoutLimitBytes,
        failOnStdoutOverflow: true,
      },
    );
  }
  if (result.stdoutOverflow) {
    throw new ImageAttachmentError(
      "image attachment exceeded the bounded remote read budget",
      413,
      "media_too_large",
    );
  }
  if (!result.ok) {
    throw remoteReadError(result.code, maxBytes);
  }
  const lines = result.stdout.split(/\r?\n/);
  if (lines[0] !== PINNED_REMOTE_READ_HEADER) {
    throw remoteReadError(11, maxBytes);
  }
  const reportedRoot = decodeRemotePath(lines[1] ?? "");
  const reportedTarget = decodeRemotePath(lines[2] ?? "");
  if (reportedRoot === null || reportedTarget === null || !reportedTarget) {
    throw remoteReadError(11, maxBytes);
  }
  if (readScope) {
    if (!sameHostPath(readScope.root, reportedRoot, readScope.semantics)) {
      throw changedImageError();
    }
    if (!isHostPathWithinScope(reportedRoot, reportedTarget, readScope.semantics)) {
      throw changedImageError();
    }
  } else {
    if (reportedRoot !== "") throw remoteReadError(11, maxBytes);
    if (!path.isAbsolute(reportedTarget)) throw remoteReadError(11, maxBytes);
  }
  const buffer = decodeBase64Strict(lines.slice(3).join(""));
  if (!buffer) {
    throw new ImageAttachmentError("image attachment is not readable", 502, "media_unreadable");
  }
  if (buffer.byteLength === 0) {
    throw new ImageAttachmentError("image attachment is empty", 422, "media_empty");
  }
  if (buffer.byteLength > maxBytes) {
    throw new ImageAttachmentError(
      `image attachment exceeds ${maxBytes} bytes`,
      413,
      "media_too_large",
    );
  }
  return buffer;
}

async function readAttachmentBytes(
  host: HostRow,
  attachment: SessionImageAttachment,
  maxBytes: number,
  runtime: ImagePayloadRuntime,
  signal?: AbortSignal,
): Promise<{ buffer: Buffer; name: string }> {
  if (signal?.aborted) {
    throw new ImageAttachmentError("image read cancelled", 499, "media_unreadable");
  }
  if (attachment.dataUrl) {
    const parsed = parseDataImageUrl(attachment.dataUrl);
    if (!parsed) {
      throw new ImageAttachmentError("invalid base64 image data", 400, "invalid_image");
    }
    const buffer = decodeBase64Strict(parsed.base64);
    if (!buffer) {
      throw new ImageAttachmentError("invalid base64 image data", 400, "invalid_image");
    }
    if (buffer.byteLength === 0) {
      throw new ImageAttachmentError("image attachment is empty", 422, "media_empty");
    }
    if (buffer.byteLength > maxBytes) {
      throw new ImageAttachmentError(
        `image attachment exceeds ${maxBytes} bytes`,
        413,
        "media_too_large",
      );
    }
    return { buffer, name: attachment.name };
  }
  if (!attachment.path) {
    throw new ImageAttachmentError("image attachment path is missing", 400, "invalid_image");
  }
  let buffer: Buffer;
  if (host.config.kind === "local") {
    if (attachment.readScope) {
      buffer = await readRemoteImageBytes(
        host,
        attachment.path,
        maxBytes,
        attachment.readScope,
        runtime,
        signal,
      );
    } else {
      // Unscoped upload tokens remain bound to one opened FD identity; they
      // never inherit workspace or local-artifact path authority.
      buffer = readLocalImageBytes(attachment.path, maxBytes);
    }
  } else if (host.config.kind === "ssh") {
    buffer = await readRemoteImageBytes(
      host,
      attachment.path,
      maxBytes,
      attachment.readScope,
      runtime,
      signal,
    );
  } else {
    throw new ImageAttachmentError(
      "image attachments are unavailable for this Host kind",
      409,
      "image_input_unsupported",
    );
  }
  return { buffer, name: attachment.name || path.basename(attachment.path) };
}

export async function prepareImagePayloads(
  host: HostRow,
  attachments: readonly SessionImageAttachment[],
  provider: "claude" | "agy",
  runtime: ImagePayloadRuntime = {},
  signal?: AbortSignal,
): Promise<PreparedImagePayload[]> {
  if (signal?.aborted) {
    throw new ImageAttachmentError("image read cancelled", 499, "media_unreadable");
  }
  const maxCount = provider === "claude" ? MAX_CLAUDE_IMAGES : MAX_AGY_IMAGES;
  const maxPerImage = provider === "claude" ? MAX_CLAUDE_IMAGE_BYTES : MAX_AGY_IMAGE_BYTES;
  const maxTotal =
    provider === "claude" ? MAX_CLAUDE_TOTAL_IMAGE_BYTES : MAX_AGY_TOTAL_IMAGE_BYTES;
  if (attachments.length > maxCount) {
    throw new ImageAttachmentError(
      `at most ${maxCount} images can be attached`,
      413,
      "media_too_many",
    );
  }
  const prepared: PreparedImagePayload[] = [];
  let totalBytes = 0;
  for (const attachment of attachments) {
    const { buffer, name } = await readAttachmentBytes(
      host,
      attachment,
      maxPerImage,
      runtime,
      signal,
    );
    const mime = sniffImageMime(buffer);
    if (!mime) {
      throw new ImageAttachmentError(
        "unsupported image format (supported: PNG, JPEG, GIF, WebP)",
        415,
        "unsupported_media_type",
      );
    }
    totalBytes += buffer.byteLength;
    if (totalBytes > maxTotal) {
      throw new ImageAttachmentError(
        `total image payload exceeds ${maxTotal} bytes`,
        413,
        "media_too_large",
      );
    }
    prepared.push({
      name,
      mimeType: mime,
      bytes: buffer.byteLength,
      base64: buffer.toString("base64"),
      media: {
        ...attachment.media,
        kind: "image",
        mime,
        name,
        bytes: buffer.byteLength,
      },
    });
  }
  return prepared;
}
