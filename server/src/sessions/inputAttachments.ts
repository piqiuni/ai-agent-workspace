import path from "node:path";
import { ensureMediaRef, getMediaRef, type HostRow } from "../db.js";
import {
  authorizeMediaRefPathDetails,
  resolveScopedHostPath,
  verifiedWorkspaceScope,
  WorkspaceScopeError,
} from "../hostPathScope.js";
import { verifyScopedHostRealPath } from "../hostPathRealPath.js";
import {
  imageExtensionForMime,
  parseDataImageUrl,
  type SessionImageAttachment,
  type VerifiedAttachmentReadScope,
} from "./imagePayload.js";
import { extensionOf, MEDIA_MIME, mediaKindOf } from "./media.js";
import type { MediaRef } from "./types.js";

export interface InputAttachmentError {
  status: number;
  error: string;
  code: string;
}

export interface ResolvedSessionAttachments {
  /** Codex app-server input items. Existing Codex path is kept unchanged. */
  items: unknown[];
  /** Verified image references for Claude and AGY transports and transcript projection. */
  images: SessionImageAttachment[];
  error: InputAttachmentError | null;
}

export interface ResolveAttachmentOptions {
  /** Codex historically accepts remote `image.url` items; Claude/AGY require verified data. */
  allowRemoteImageUrl?: boolean;
}

function mediaUrlFor(hostId: string, token: string): string {
  return `/api/hosts/${encodeURIComponent(hostId)}/media?${new URLSearchParams({ media: token })}`;
}

function mimeForImagePath(filePath: string): string {
  return MEDIA_MIME[extensionOf(filePath)] ?? "application/octet-stream";
}

function tokenMediaRef(host: HostRow, ref: NonNullable<ReturnType<typeof getMediaRef>>): MediaRef {
  const mime = ref.mime?.startsWith("image/") ? ref.mime : mimeForImagePath(ref.path);
  return {
    kind: "image",
    url: mediaUrlFor(host.id, ref.token),
    media: ref.token,
    ...(ref.workspaceId ? { workspaceId: ref.workspaceId } : {}),
    mime,
    name: ref.name ?? path.basename(ref.path),
    ...(ref.size !== null ? { bytes: ref.size } : {}),
  };
}

function scopedPathMediaRef(
  userId: string,
  host: HostRow,
  workspaceId: string,
  absolutePath: string,
): MediaRef {
  const mime = mimeForImagePath(absolutePath);
  const name = path.basename(absolutePath).replace(/[^A-Za-z0-9._-]+/g, "_").slice(-80) || "image";
  const row = ensureMediaRef({
    userId,
    hostId: host.id,
    scope: "workspace",
    workspaceId,
    path: absolutePath,
    kind: "image",
    mime,
    name,
  });
  return {
    kind: "image",
    url: mediaUrlFor(host.id, row.token),
    media: row.token,
    workspaceId,
    mime,
    name,
    ...(row.size !== null ? { bytes: row.size } : {}),
  };
}

function dataUrlMediaRef(url: string, name: string): MediaRef | null {
  const parsed = parseDataImageUrl(url);
  if (!parsed) return null;
  return {
    kind: "image",
    url: url.trim(),
    mime: parsed.mime,
    name: name || `image.${imageExtensionForMime(parsed.mime)}`,
    bytes: parsed.bytes,
  };
}

function attachmentError(
  status: number,
  code: string,
  error: string,
): ResolvedSessionAttachments {
  return { items: [], images: [], error: { status, error, code } };
}

/**
 * Resolve opaque media tokens and scoped Host paths before any Provider call.
 * The browser never receives Host paths or raw path-backed media URLs.
 */
export async function resolveSessionAttachments(
  body: Record<string, unknown>,
  userId: string,
  host: HostRow,
  options: ResolveAttachmentOptions = {},
): Promise<ResolvedSessionAttachments> {
  const raw = body.attachments;
  if (raw === undefined || raw === null) return { items: [], images: [], error: null };
  if (!Array.isArray(raw)) {
    return attachmentError(400, "validation_failed", "attachments must be an array");
  }

  const items: unknown[] = [];
  const images: SessionImageAttachment[] = [];
  for (const candidate of raw) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      return attachmentError(400, "validation_failed", "attachment must be an object");
    }
    const record = candidate as Record<string, unknown>;
    const type = String(record.type ?? "");

    if (type === "localImage") {
      const hasMedia = typeof record.media === "string" && record.media.trim().length > 0;
      const hasPath = typeof record.path === "string" && record.path.trim().length > 0;
      if (hasMedia && hasPath) {
        return attachmentError(400, "media_path_ambiguous", "media and path are mutually exclusive");
      }
      if (hasMedia) {
        const token = String(record.media).trim();
        const ref = getMediaRef(token);
        if (!ref || ref.userId !== userId || ref.hostId !== host.id) {
          return attachmentError(404, "media_not_found", "media not found");
        }
        if (ref.kind !== "image" && !ref.mime?.startsWith("image/")) {
          return attachmentError(415, "unsupported_media_type", "attachment must be an image");
        }
        try {
          const authorization = authorizeMediaRefPathDetails(userId, host, ref);
          let absolutePath = authorization.path;
          let readScope: VerifiedAttachmentReadScope | undefined =
            authorization.readScope;
          if (ref.scope === "workspace" && ref.workspaceId) {
            const scope = verifiedWorkspaceScope(userId, host, ref.workspaceId);
            absolutePath = await verifyScopedHostRealPath(
              host.config,
              scope,
              authorization.path,
            );
            readScope = { root: scope.root, semantics: scope.semantics };
          }
          const media = tokenMediaRef(host, ref);
          items.push({ type: "localImage", path: absolutePath });
          images.push({
            name: media.name || path.basename(absolutePath),
            mimeHint: media.mime ?? null,
            bytesHint: media.bytes ?? null,
            path: absolutePath,
            ...(readScope ? { readScope } : {}),
            media,
          });
        } catch (error) {
          if (error instanceof WorkspaceScopeError) {
            return attachmentError(error.status, error.code, error.message);
          }
          throw error;
        }
        continue;
      }
      if (hasPath) {
        const workspaceId = String(record.workspaceId ?? "").trim();
        if (!workspaceId) {
          return attachmentError(
            400,
            "path_mapping_missing",
            "localImage.path requires workspaceId",
          );
        }
        try {
          const scope = verifiedWorkspaceScope(userId, host, workspaceId);
          const lexicalPath = resolveScopedHostPath(String(record.path), scope);
          const absolutePath = await verifyScopedHostRealPath(host.config, scope, lexicalPath);
          if (mediaKindOf(absolutePath) !== "image") {
            return attachmentError(415, "unsupported_media_type", "attachment must be an image");
          }
          const media = scopedPathMediaRef(userId, host, workspaceId, absolutePath);
          items.push({ type: "localImage", path: absolutePath });
          images.push({
            name: media.name || path.basename(absolutePath),
            mimeHint: media.mime ?? null,
            bytesHint: null,
            path: absolutePath,
            readScope: { root: scope.root, semantics: scope.semantics },
            media,
          });
        } catch (error) {
          if (error instanceof WorkspaceScopeError) {
            return attachmentError(error.status, error.code, error.message);
          }
          throw error;
        }
        continue;
      }
      return attachmentError(400, "validation_failed", "localImage requires media or path");
    }

    if (type === "image") {
      const url = typeof record.url === "string" ? record.url.trim() : "";
      if (!url) {
        return attachmentError(400, "validation_failed", "image.url is required");
      }
      items.push({ type: "image", url });
      const name =
        typeof record.name === "string" && record.name.trim()
          ? record.name.trim()
          : "image";
      const media = dataUrlMediaRef(url, name);
      if (media) {
        images.push({
          name: media.name || name,
          mimeHint: media.mime ?? null,
          bytesHint: media.bytes ?? null,
          dataUrl: url,
          media,
        });
        continue;
      }
      if (options.allowRemoteImageUrl) continue;
      return attachmentError(
        400,
        "media_token_required",
        "image attachments must use a media token or base64 data URL",
      );
    }

    return attachmentError(
      400,
      "unsupported_attachment",
      `unsupported attachment type: ${type || "unknown"}`,
    );
  }

  return { items, images, error: null };
}
