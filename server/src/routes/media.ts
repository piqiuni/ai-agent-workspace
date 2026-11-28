import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import type { HostPathSemantics } from "../contracts.js";
import {
  ensureMediaRef,
  getHost,
  getMediaRef,
  type HostRow,
  type MediaRefRow,
} from "../db.js";
import { env } from "../env.js";
import { connectionFor } from "../hub.js";
import {
  HostPathError,
  expandHostHomePath,
  hostPathSemanticsFrom,
  normalizeHostAbsolutePath,
} from "../hostPath.js";
import {
  authorizeMediaRefPath,
  resolveScopedHostPath,
  verifiedWorkspaceScope,
  WorkspaceScopeError,
} from "../hostPathScope.js";
import { verifyScopedHostRealPath } from "../hostPathRealPath.js";
import { runRemote, runRemoteInput } from "../rpc/host-connection.js";
import { extensionOf, MEDIA_MIME, mediaKindOf } from "../sessions.js";
import { disabledHostPayload, isHostDisabled } from "../hostDisabled.js";

export const mediaRouter = express.Router();

const MAX_BYTES = Number(process.env.CODEX_HUB_MAX_MEDIA_BYTES || 512 * 1024 * 1024);
const MAX_UPLOAD_BYTES = Number(process.env.CODEX_HUB_MAX_UPLOAD_BYTES || 64 * 1024 * 1024);
const MAX_TEXT_BYTES = Number(process.env.CODEX_HUB_MAX_TEXT_BYTES || 1024 * 1024);

interface MultipartFile {
  filename: string;
  mime: string;
  data: Buffer;
}

function parseMultipart(body: Buffer, contentType: string): MultipartFile | null {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
  if (!boundary) return null;
  const text = body.toString("latin1");
  for (const segment of text.split(`--${boundary}`)) {
    if (!/name="file"/.test(segment)) continue;
    const headerEnd = segment.indexOf("\r\n\r\n");
    if (headerEnd < 0) continue;
    const headers = segment.slice(0, headerEnd);
    const filename = /filename="([^"]*)"/i.exec(headers)?.[1] ?? "upload";
    const mime = /content-type:\s*([^\r\n;]+)/i.exec(headers)?.[1]?.trim() ?? "application/octet-stream";
    const raw = segment.slice(headerEnd + 4).replace(/\r\n$/, "");
    return { filename, mime, data: Buffer.from(raw, "latin1") };
  }
  return null;
}

function safeName(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]+/g, "-").slice(-80);
  return cleaned || "upload";
}

function legacyMediaPathEnabled(req: Request): boolean {
  if (/^(1|true|yes)$/i.test(process.env.CODEX_HUB_MEDIA_LEGACY_PATH || "")) return true;
  return String(req.query.legacy ?? "") === "1";
}

function mediaUrlFor(hostId: string, token: string): string {
  return `/api/hosts/${encodeURIComponent(hostId)}/media?${new URLSearchParams({ media: token })}`;
}

/**
 * Browser-facing shape: only the opaque token and descriptive metadata. The
 * canonical Host path stays in SQLite and never enters a response body.
 */
function mediaPayload(ref: MediaRefRow): Record<string, unknown> {
  return {
    kind: ref.kind,
    url: mediaUrlFor(ref.hostId, ref.token),
    media: ref.token,
    workspaceId: ref.workspaceId,
    mime: ref.mime ?? "application/octet-stream",
    name: ref.name ?? "media",
    bytes: ref.size ?? null,
  };
}

async function tokenMediaRef(
  user: { id: string },
  host: HostRow,
  token: string,
): Promise<
  { ref: MediaRefRow; absolutePath: string } | { status: number; error: string; code: string }
> {
  const ref = getMediaRef(token);
  if (!ref) return { status: 404, error: "media not found", code: "media_not_found" };
  if (ref.userId !== user.id || ref.hostId !== host.id) {
    // Cross-user and cross-Host replay look identical to a missing token so the
    // response never confirms that someone else's reference exists.
    return { status: 404, error: "media not found", code: "media_not_found" };
  }
  try {
    // Workspace-scoped tokens stay valid only while their mapping does.
    const lexicalPath = authorizeMediaRefPath(user.id, host, ref);
    if (ref.scope !== "workspace") return { ref, absolutePath: lexicalPath };
    if (!ref.workspaceId) {
      throw new WorkspaceScopeError("path_unverified", "media scope is missing a workspace id");
    }
    const scope = verifiedWorkspaceScope(user.id, host, ref.workspaceId);
    const absolutePath = await verifyScopedHostRealPath(host.config, scope, lexicalPath);
    return { ref, absolutePath };
  } catch (error) {
    if (error instanceof WorkspaceScopeError) {
      return { status: error.status, error: error.message, code: error.code };
    }
    throw error;
  }
}

mediaRouter.post("/:id/media", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const host = getHost(user.id, String(req.params.id));
  if (!host) {
    res.status(404).json({ error: "host not found" });
    return;
  }
  if (isHostDisabled(host.config)) {
    res.status(409).json(disabledHostPayload());
    return;
  }
  const raw = req.body as unknown;
  const contentType = String(req.headers["content-type"] ?? "");

  let file: MultipartFile | null = null;
  if (Buffer.isBuffer(raw)) file = parseMultipart(raw, contentType);
  if (!file) {
    res.status(400).json({ error: "expected multipart form-data with a file field" });
    return;
  }
  if (file.data.byteLength > MAX_UPLOAD_BYTES) {
    res.status(413).json({ error: `upload is larger than ${MAX_UPLOAD_BYTES} bytes` });
    return;
  }

  const name = `${crypto.randomUUID().slice(0, 8)}-${safeName(file.filename)}`;
  try {
    let mediaPath: string;
    if (host.config.kind === "ssh") {
      const script =
        `mkdir -p "$HOME/.codex-hub-uploads" && base64 -d > "$HOME/.codex-hub-uploads/${name}" ` +
        `&& printf '%s' "$HOME/.codex-hub-uploads/${name}"`;
      const result = runRemoteInput(host.config, ["sh", "-c", script], file.data);
      if (!result.ok) throw new Error(result.stderr.trim() || "remote upload failed");
      mediaPath = result.stdout.trim();
      if (!mediaPath) throw new Error("remote upload did not report a path");
    } else {
      const dir = path.join(env.dataDir, "uploads");
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      mediaPath = path.join(dir, name);
      fs.writeFileSync(mediaPath, file.data, { mode: 0o600 });
    }
    const kind = mediaKindOf(mediaPath) ?? "file";
    const ref = ensureMediaRef({
      userId: user.id,
      hostId: host.id,
      path: mediaPath,
      kind,
      mime: file.mime,
      name: safeName(file.filename),
      size: file.data.byteLength,
    });
    res.json(mediaPayload(ref));
  } catch (error) {
    res.status(502).json({ error: "media upload failed", code: "media_upload_failed" });
  }
});

/**
 * Mint a token for an already-existing Host file inside a verified Workspace.
 * This is the explicit path input used when the UI turns a transcript path
 * into a preview; the response still carries only the token.
 */
mediaRouter.post("/:id/media/ref", requireUser, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const host = getHost(user.id, String(req.params.id));
  if (!host) {
    res.status(404).json({ error: "host not found" });
    return;
  }
  if (isHostDisabled(host.config)) {
    res.status(409).json(disabledHostPayload());
    return;
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const raw = String(body.path ?? "").trim();
  const workspaceId = String(body.workspaceId ?? "").trim();
  if (!workspaceId) {
    res.status(400).json({
      error: "workspaceId is required for a scoped Host path",
      code: "path_mapping_missing",
    });
    return;
  }
  if (!raw) {
    res.status(400).json({ error: "path is required", code: "invalid_path" });
    return;
  }
  let absolutePath: string;
  let scope: ReturnType<typeof verifiedWorkspaceScope>;
  try {
    scope = verifiedWorkspaceScope(user.id, host, workspaceId);
    absolutePath = resolveScopedHostPath(raw, scope);
    absolutePath = await verifyScopedHostRealPath(host.config, scope, absolutePath);
  } catch (error) {
    if (error instanceof WorkspaceScopeError) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    if (rejectHostPathError(res, error)) return;
    throw error;
  }
  // Explicit refs cover text and other files too; `.txt` is `kind: "file"` and
  // is read through /file, not the binary media stream.
  const kind = mediaKindOf(absolutePath) ?? "file";
  const ref = ensureMediaRef({
    userId: user.id,
    hostId: host.id,
    scope: "workspace",
    workspaceId,
    path: absolutePath,
    cwd: String(body.cwd ?? "") || null,
    kind,
    mime: MEDIA_MIME[extensionOf(absolutePath)] ?? "application/octet-stream",
    name: path.basename(absolutePath).replace(/[^A-Za-z0-9._-]+/g, "_").slice(-80) || "media",
  });
  res.json(mediaPayload(ref));
});

function readLocalFile(absolutePath: string): Buffer {
  const stat = fs.statSync(absolutePath);
  if (stat.size > MAX_BYTES) throw new Error(`file is larger than ${MAX_BYTES} bytes`);
  return fs.readFileSync(absolutePath);
}

function readRemoteFile(config: Parameters<typeof runRemote>[0], absolutePath: string): Buffer {
  const result = runRemote(config, ["base64", absolutePath], 120_000);
  if (!result.ok) throw new Error(result.stderr.trim() || "cannot read file on host");
  const clean = result.stdout.replace(/\s+/g, "");
  if (!clean) throw new Error("empty file");
  const buffer = Buffer.from(clean, "base64");
  if (buffer.byteLength > MAX_BYTES) throw new Error(`file is larger than ${MAX_BYTES} bytes`);
  return buffer;
}

function isAbsolutePathLike(value: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|\/)/.test(value);
}

/**
 * Resolve the legacy `path` + `cwd` query pair without consulting Gateway path
 * semantics. When the Host has reported a platform, the result is normalized
 * lexically with hostPath. Unknown semantics keep the legacy absolute-path
 * contract and never expand `~` from the Gateway home directory.
 */
function resolveRequestedMediaPath(
  raw: string,
  cwd: string,
  semantics: HostPathSemantics,
): string {
  let absolutePath = raw.startsWith("file://") ? raw.slice(7) : raw;
  const platformKnown = semantics.platform !== "unknown";
  if (platformKnown) absolutePath = expandHostHomePath(absolutePath, semantics);
  if (!isAbsolutePathLike(absolutePath)) {
    const base = cwd.trim().replace(/[\\/]+$/, "");
    if (!base) {
      throw new HostPathError("invalid_path", "path must be absolute or paired with cwd");
    }
    absolutePath = `${base}/${absolutePath.replace(/^\.\//, "")}`;
    if (platformKnown) absolutePath = expandHostHomePath(absolutePath, semantics);
  }
  // Unknown semantics keep the legacy absolute-path contract: the Gateway has
  // no reliable platform or home report for this Host, so it does not guess.
  if (!platformKnown) return absolutePath;
  return normalizeHostAbsolutePath(absolutePath, semantics);
}

function rejectHostPathError(res: Response, error: unknown): boolean {
  if (error instanceof HostPathError) {
    res.status(400).json({ error: error.message, code: error.code });
    return true;
  }
  return false;
}

/**
 * Read a Host file through its own app-server. SSH keeps its existing bounded
 * remote fallback and local Hosts may read the Gateway filesystem because they
 * are the Gateway. A failed ws/agent request must never fall back to a Gateway
 * read on the remote Host's behalf.
 */
async function readHostFile(
  userId: string,
  host: HostRow,
  absolutePath: string,
  timeoutMs: number,
): Promise<Buffer> {
  try {
    const connection = connectionFor(userId, host);
    const result = await connection.request<{ dataBase64?: string }>(
      "fs/readFile",
      { path: absolutePath },
      timeoutMs,
    );
    const encoded = String(result?.dataBase64 ?? "");
    if (!encoded) throw new Error("file is empty");
    return Buffer.from(encoded, "base64");
  } catch (error) {
    if (host.config.kind === "ssh") return readRemoteFile(host.config, absolutePath);
    if (host.config.kind === "local") return readLocalFile(absolutePath);
    // ws/agent transports may carry URLs, paths, or key material in their raw
    // failure. Keep the API answer stable and never fall back to Gateway fs.
    throw new Error("file is not readable through this Host");
  }
}

function parseRange(header: string | undefined, size: number): { start: number; end: number } | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  const start = rawStart ? Number(rawStart) : 0;
  const end = rawEnd ? Number(rawEnd) : size - 1;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return null;
  return { start, end: Math.min(end, size - 1) };
}

interface MediaTarget {
  absolutePath: string;
  kind: string;
  mime: string;
  name: string;
}

/**
 * Resolve a read request. Token first; the legacy `path` + `cwd` pair is only
 * considered behind an explicit `legacy=1` / CODEX_HUB_MEDIA_LEGACY_PATH switch.
 */
async function resolveMediaTarget(
  req: Request,
  user: { id: string },
  host: HostRow,
): Promise<{ target: MediaTarget } | { status: number; error: string; code: string }> {
  const token = String(req.query.media ?? "").trim();
  const legacyRaw = String(req.query.path ?? "").trim();
  if (token && legacyRaw) {
    return {
      status: 400,
      error: "media and path are mutually exclusive",
      code: "media_path_ambiguous",
    };
  }
  if (token) {
    const result = await tokenMediaRef(user, host, token);
    if ("error" in result) return result;
    const ref = result.ref;
    return {
      target: {
        absolutePath: result.absolutePath,
        kind: ref.kind,
        mime: ref.mime ?? MEDIA_MIME[extensionOf(ref.path)] ?? "application/octet-stream",
        name:
          (ref.name ?? path.basename(ref.path)).replace(/[^A-Za-z0-9._-]+/g, "_").slice(-80) ||
          "media",
      },
    };
  }
  if (!legacyMediaPathEnabled(req)) {
    return { status: 400, error: "media token is required", code: "media_token_required" };
  }
  const raw = legacyRaw;
  if (!raw) {
    return { status: 400, error: "media token is required", code: "media_token_required" };
  }
  let absolutePath: string;
  try {
    // Tool output often references `./renders/a.png`; resolve it against the
    // session cwd instead of rejecting the card with "Image unavailable".
    absolutePath = resolveRequestedMediaPath(
      raw,
      String(req.query.cwd ?? ""),
      hostPathSemanticsFrom(host.config),
    );
  } catch (error) {
    if (error instanceof HostPathError) {
      return { status: 400, error: error.message, code: error.code };
    }
    return { status: 400, error: "invalid_path", code: "invalid_path" };
  }
  const kind = mediaKindOf(absolutePath);
  if (!kind) {
    return { status: 415, error: "unsupported media type", code: "unsupported_media_type" };
  }
  return {
    target: {
      absolutePath,
      kind,
      mime: MEDIA_MIME[extensionOf(absolutePath)] ?? "application/octet-stream",
      name: path.basename(absolutePath).replace(/[^A-Za-z0-9._-]+/g, "_").slice(-80) || "media",
    },
  };
}

mediaRouter.get("/:id/media", requireUser, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const host = getHost(user.id, String(req.params.id));
  if (!host) {
    res.status(404).json({ error: "host not found" });
    return;
  }
  if (isHostDisabled(host.config)) {
    res.status(409).json(disabledHostPayload());
    return;
  }
  const resolved = await resolveMediaTarget(req, user, host);
  if (!("target" in resolved)) {
    res.status(resolved.status).json({ error: resolved.error, code: resolved.code });
    return;
  }
  const target = resolved.target;

  try {
    const buffer = await readHostFile(user.id, host, target.absolutePath, 120_000);
    if (!buffer.byteLength) throw new Error("file is empty");
    if (buffer.byteLength > MAX_BYTES) throw new Error(`file is larger than ${MAX_BYTES} bytes`);
    const range = parseRange(req.headers.range, buffer.byteLength);
    res.setHeader("Content-Type", target.mime);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "private, max-age=60");
    res.setHeader("Content-Disposition", `inline; filename="${target.name}"`);
    if (range) {
      const slice = buffer.subarray(range.start, range.end + 1);
      res.status(206);
      res.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${buffer.byteLength}`);
      res.setHeader("Content-Length", String(slice.byteLength));
      res.end(slice);
      return;
    }
    res.setHeader("Content-Length", String(buffer.byteLength));
    res.end(buffer);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      res.status(404).json({ error: "media not found", code: "media_not_found" });
    } else {
      res.status(502).json({ error: "media is not readable through this Host", code: "media_unreadable" });
    }
  }
});

/** Plain-text variant of the media route, used by file links in the panel. */
mediaRouter.get("/:id/file", requireUser, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const host = getHost(user.id, String(req.params.id));
  if (!host) {
    res.status(404).json({ error: "host not found" });
    return;
  }
  if (isHostDisabled(host.config)) {
    res.status(409).json(disabledHostPayload());
    return;
  }
  const resolved = await resolveMediaTarget(req, user, host);
  if (!("target" in resolved)) {
    res.status(resolved.status).json({ error: resolved.error, code: resolved.code });
    return;
  }
  const target = resolved.target;

  try {
    const buffer = await readHostFile(user.id, host, target.absolutePath, 20_000);
    if (buffer.byteLength > MAX_TEXT_BYTES) {
      res.status(413).json({ error: `file is larger than ${MAX_TEXT_BYTES} bytes` });
      return;
    }
    res.json({
      text: buffer.toString("utf8"),
      bytes: buffer.byteLength,
      name: target.name,
      mime: target.mime,
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      res.status(404).json({ error: "media not found", code: "media_not_found" });
    } else {
      res.status(502).json({ error: "media is not readable through this Host", code: "media_unreadable" });
    }
  }
});
