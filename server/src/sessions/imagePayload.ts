import fs from "node:fs";
import path from "node:path";
import type { HostRow } from "../db.js";
import { runRemoteAsync } from "../rpc/host-connection.js";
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
export const MAX_AGY_IMAGES = 20;
export const MAX_AGY_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_AGY_TOTAL_IMAGE_BYTES = 24 * 1024 * 1024;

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
  /** Only for bounded browser fallbacks that already carry a data URL. */
  dataUrl?: string;
  /** Browser-safe media reference for transcript visibility. */
  media: MediaRef;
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

function readLocalImageBytes(absolutePath: string, maxBytes: number): Buffer {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(absolutePath);
  } catch {
    throw new ImageAttachmentError("image attachment is not readable", 404, "media_not_found");
  }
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
  return fs.readFileSync(absolutePath);
}

async function readRemoteImageBytes(
  host: HostRow,
  absolutePath: string,
  maxBytes: number,
): Promise<Buffer> {
  const result = await runRemoteAsync(host.config, ["base64", absolutePath], 120_000, 10);
  if (!result.ok) {
    throw new ImageAttachmentError("image attachment is not readable", 404, "media_not_found");
  }
  const clean = result.stdout.replace(/\s+/g, "");
  const buffer = decodeBase64Strict(clean);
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
): Promise<{ buffer: Buffer; name: string }> {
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
  const buffer =
    host.config.kind === "local"
      ? readLocalImageBytes(attachment.path, maxBytes)
      : host.config.kind === "ssh"
        ? await readRemoteImageBytes(host, attachment.path, maxBytes)
        : (() => {
            throw new ImageAttachmentError(
              "image attachments are unavailable for this Host kind",
              409,
              "image_input_unsupported",
            );
          })();
  return { buffer, name: attachment.name || path.basename(attachment.path) };
}

export async function prepareImagePayloads(
  host: HostRow,
  attachments: readonly SessionImageAttachment[],
  provider: "claude" | "agy",
): Promise<PreparedImagePayload[]> {
  const maxCount = provider === "claude" ? MAX_CLAUDE_IMAGES : MAX_AGY_IMAGES;
  const maxPerImage = provider === "claude" ? MAX_CLAUDE_IMAGE_BYTES : MAX_AGY_IMAGE_BYTES;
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
    const { buffer, name } = await readAttachmentBytes(host, attachment, maxPerImage);
    const mime = sniffImageMime(buffer);
    if (!mime) {
      throw new ImageAttachmentError(
        "unsupported image format (supported: PNG, JPEG, GIF, WebP)",
        415,
        "unsupported_media_type",
      );
    }
    totalBytes += buffer.byteLength;
    if (provider === "agy" && totalBytes > MAX_AGY_TOTAL_IMAGE_BYTES) {
      throw new ImageAttachmentError(
        `total image payload exceeds ${MAX_AGY_TOTAL_IMAGE_BYTES} bytes`,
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
