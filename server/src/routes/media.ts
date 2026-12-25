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
  getWorkspace,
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
  LocalArtifactScopeError,
  resolveLocalFallbackArtifactPath,
} from "../localArtifactScope.js";
import {
  authorizeMediaRefPath,
  ensureLocalWorkspaceForCwd,
  ensureLocalWorkspaceMappingVerified,
  resolveScopedHostPath,
  verifiedWorkspaceScope,
  verifiedWorkspaceScopeContaining,
  WorkspaceScopeError,
  type VerifiedWorkspaceScope,
} from "../hostPathScope.js";
import { ensureVerifiedWorkspaceScope } from "../workspaceAutoVerify.js";
import { verifyScopedHostRealPath } from "../hostPathRealPath.js";
import {
  ensureSshWorkspaceForCwd,
  resolveRemoteSshArtifactPath,
} from "../remoteArtifactScope.js";
import {
  assertSafeDefaultOpenFile,
  isWorkspaceScopeOrActionError,
  launchOpenDefaultLocalFile,
  launchRevealLocalFile,
  resolveLocalScopedFile,
} from "../localFileActions.js";
import { runRemoteAsync, runRemoteInput } from "../rpc/host-connection.js";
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
    if (ref.scope === "local-artifact" && host.config.kind === "ssh") {
      const checked = await resolveRemoteSshArtifactPath(host.config, ref.path);
      if (!checked) {
        return {
          status: 403,
          error: "remote artifact path is outside allowed scope",
          code: "path_outside_scope",
        };
      }
      return { ref, absolutePath: checked.realPath };
    }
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

const EXTRA_TEXT_MIME: Record<string, string> = {
  json: "application/json",
  jsonl: "application/x-ndjson",
  md: "text/markdown",
  markdown: "text/markdown",
  txt: "text/plain",
  log: "text/plain",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  yaml: "text/yaml",
  yml: "text/yaml",
  toml: "application/toml",
  xml: "application/xml",
  html: "text/html",
  css: "text/css",
  ts: "text/typescript",
  tsx: "text/typescript",
  js: "text/javascript",
  jsx: "text/javascript",
  py: "text/x-python",
  sh: "text/x-shellscript",
  sql: "application/sql",
};

function mimeForPath(filePath: string): string {
  const ext = extensionOf(filePath);
  return MEDIA_MIME[ext] ?? EXTRA_TEXT_MIME[ext] ?? "application/octet-stream";
}

function resolveMountLocalCandidate(
  raw: string,
  scope: VerifiedWorkspaceScope,
  cwd: string | null,
  isLocal: boolean,
): string {
  const primary = resolveScopedHostPath(raw, scope, cwd);
  if (
    isLocal &&
    cwd &&
    !fs.existsSync(primary) &&
    !/^(?:workspace:|[A-Za-z]:[\\/]|\/|~|file:\/\/)/i.test(raw)
  ) {
    const fallback = resolveScopedHostPath(raw, scope, null);
    if (fs.existsSync(fallback)) return fallback;
  }
  return primary;
}

/**
 * Mint a token for an already-existing Host file inside a verified Workspace.
 * Local Workspaces and valid local session cwds auto-verify on demand while
 * strictly preserving realpath containment inside the root.
 */
async function handleMountMediaRef(req: Request, res: Response): Promise<void> {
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
  const cwd = String(body.cwd ?? "").trim() || null;
  if (!workspaceId && !cwd) {
    res.status(400).json({
      error: "workspaceId or cwd is required for a scoped Host path",
      code: "path_mapping_missing",
    });
    return;
  }
  if (!raw) {
    res.status(400).json({ error: "path is required", code: "invalid_path" });
    return;
  }
  let absolutePath: string;
  let scopeType: "workspace" | "local-artifact" = "workspace";
  let resolvedWorkspaceId: string | null = null;
  const isLocal = host.config.kind === "local";
  try {
    let scope: VerifiedWorkspaceScope;
    if (workspaceId) {
      const workspace = getWorkspace(user.id, workspaceId);
      if (workspace && workspace.hostId === host.id && isLocal) {
        ensureLocalWorkspaceMappingVerified(user.id, host, workspace);
      }
      scope = await ensureVerifiedWorkspaceScope(user.id, host, workspaceId);
      absolutePath = resolveMountLocalCandidate(raw, scope, cwd, isLocal);
    } else if (isLocal && cwd) {
      ({ scope } = ensureLocalWorkspaceForCwd(user.id, host, cwd));
      absolutePath = resolveMountLocalCandidate(raw, scope, cwd, true);
    } else if (host.config.kind === "ssh" && cwd) {
      ({ scope } = await ensureSshWorkspaceForCwd(user.id, host, cwd));
      absolutePath = resolveMountLocalCandidate(raw, scope, cwd, false);
    } else {
      scope = verifiedWorkspaceScopeContaining(user.id, host, cwd!);
      absolutePath = resolveMountLocalCandidate(raw, scope, cwd, false);
    }
    absolutePath = await verifyScopedHostRealPath(host.config, scope, absolutePath);
    resolvedWorkspaceId = scope.workspaceId;
  } catch (error) {
    const requestedWorkspace = workspaceId ? getWorkspace(user.id, workspaceId) : null;
    const crossHostWorkspace = Boolean(requestedWorkspace && requestedWorkspace.hostId !== host.id);
    if (
      !crossHostWorkspace &&
      error instanceof WorkspaceScopeError &&
      (error.code === "path_outside_scope" || error.code === "path_unverified")
    ) {
      if (isLocal) {
        let fallback = null;
        try {
          fallback = resolveLocalFallbackArtifactPath(user.id, host, raw, { requireRegularFile: true });
        } catch (fbErr) {
          if (fbErr instanceof LocalArtifactScopeError) {
            res.status(fbErr.status).json({ error: fbErr.message, code: fbErr.code });
            return;
          }
          throw fbErr;
        }
        if (fallback) {
          absolutePath = fallback.realPath;
          scopeType = fallback.scopeType;
          resolvedWorkspaceId = fallback.workspaceId;
        } else {
          res.status(error.status).json({ error: error.message, code: error.code });
          return;
        }
      } else if (host.config.kind === "ssh") {
        const sshFallback = await resolveRemoteSshArtifactPath(host.config, raw);
        if (sshFallback) {
          absolutePath = sshFallback.realPath;
          scopeType = "local-artifact";
          resolvedWorkspaceId = null;
        } else {
          res.status(error.status).json({ error: error.message, code: error.code });
          return;
        }
      } else {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
    } else if (error instanceof WorkspaceScopeError) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    } else {
      if (rejectHostPathError(res, error)) return;
      throw error;
    }
  }
  let size: number | null = null;
  if (isLocal) {
    const stat = fs.statSync(absolutePath, { throwIfNoEntry: false });
    if (!stat || !stat.isFile()) {
      res.status(400).json({ error: "target path is not a file", code: "invalid_path" });
      return;
    }
    size = stat.size;
  }
  // Explicit refs cover text and other files too; `.txt` is `kind: "file"` and
  // is read through /file, not the binary media stream.
  const kind = mediaKindOf(absolutePath) ?? "file";
  const ref = ensureMediaRef({
    userId: user.id,
    hostId: host.id,
    scope: scopeType,
    workspaceId: resolvedWorkspaceId,
    path: absolutePath,
    cwd,
    kind,
    mime: mimeForPath(absolutePath),
    name: path.basename(absolutePath).replace(/[^A-Za-z0-9._-]+/g, "_").slice(-80) || "media",
    size,
  });
  res.json(mediaPayload(ref));
}

mediaRouter.post("/:id/media/ref", requireUser, handleMountMediaRef);
mediaRouter.post("/:id/media/mount", requireUser, handleMountMediaRef);

async function handleLocalFileAction(
  kind: "reveal" | "open-default",
  req: Request,
  res: Response,
): Promise<void> {
  const user = (req as AuthenticatedRequest).user!;
  const host = getHost(user.id, String(req.params.id));
  if (!host) {
    res.status(404).json({ error: "host not found" });
    return;
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const { realPath } = await resolveLocalScopedFile({
      userId: user.id,
      host,
      rawPath: String(body.path ?? ""),
      cwd: typeof body.cwd === "string" ? body.cwd : null,
      workspaceId: typeof body.workspaceId === "string" ? body.workspaceId : null,
      requireRegularFile: kind === "open-default",
    });
    if (kind === "open-default") {
      assertSafeDefaultOpenFile(realPath);
      launchOpenDefaultLocalFile(realPath);
    } else {
      launchRevealLocalFile(realPath);
    }
    res.json({ ok: true, path: realPath });
  } catch (error) {
    if (isWorkspaceScopeOrActionError(error)) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    throw error;
  }
}

mediaRouter.post("/:id/files/reveal", requireUser, (req: Request, res: Response) =>
  handleLocalFileAction("reveal", req, res),
);

mediaRouter.post("/:id/files/open-default", requireUser, (req: Request, res: Response) =>
  handleLocalFileAction("open-default", req, res),
);

class MediaReadError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function classifyMediaReadError(error: unknown): { status: number; code: string; error: string } {
  if (error instanceof MediaReadError) {
    return { status: error.status, code: error.code, error: error.message };
  }
  const errno = (error as NodeJS.ErrnoException)?.code;
  const rawMessage = error instanceof Error ? error.message : String(error ?? "");
  if (errno === "ENOENT" || /no such file|not found|cannot open/i.test(rawMessage)) {
    return { status: 404, code: "media_not_found", error: "media not found" };
  }
  if (errno === "EACCES" || errno === "EPERM" || /permission denied/i.test(rawMessage)) {
    return { status: 403, code: "media_permission_denied", error: "media permission denied" };
  }
  if (errno === "EISDIR" || /is a directory/i.test(rawMessage)) {
    return { status: 400, code: "media_is_directory", error: "media path is a directory" };
  }
  if (/file is empty/i.test(rawMessage)) {
    return { status: 422, code: "media_empty", error: "media file is empty" };
  }
  if (/file is larger than/i.test(rawMessage)) {
    return { status: 413, code: "media_too_large", error: "media file exceeds size limit" };
  }
  return { status: 502, code: "media_unreadable", error: "media is not readable through this Host" };
}

function readLocalFile(absolutePath: string): Buffer {
  const stat = fs.statSync(absolutePath);
  if (stat.isDirectory()) throw new MediaReadError(400, "media_is_directory", "media path is a directory");
  if (stat.size > MAX_BYTES) throw new MediaReadError(413, "media_too_large", "media file exceeds size limit");
  return fs.readFileSync(absolutePath);
}

async function readRemoteFileAsync(
  config: Parameters<typeof runRemoteAsync>[0],
  absolutePath: string,
): Promise<Buffer> {
  const result = await runRemoteAsync(config, ["base64", absolutePath], 120_000, 10);
  if (!result.ok) {
    const classified = classifyMediaReadError(new Error(result.stderr.trim() || "cannot read file on host"));
    throw new MediaReadError(classified.status, classified.code, classified.error);
  }
  const clean = result.stdout.replace(/\s+/g, "");
  if (!clean) return Buffer.alloc(0);
  const buffer = Buffer.from(clean, "base64");
  if (buffer.byteLength > MAX_BYTES) {
    throw new MediaReadError(413, "media_too_large", "media file exceeds size limit");
  }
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
  // Local hosts sit directly on the Gateway filesystem: read without spawning
  // an unrelated Codex app-server child process just to base64-stream a file.
  if (host.config.kind === "local") {
    return readLocalFile(absolutePath);
  }
  const connection = connectionFor(userId, host);
  if (
    host.config.kind === "ssh" &&
    (connection.state.status !== "online" || connection.state.errorKind === "cli-missing")
  ) {
    return readRemoteFileAsync(host.config, absolutePath);
  }
  try {
    const result = await connection.request<{ dataBase64?: string }>(
      "fs/readFile",
      { path: absolutePath },
      timeoutMs,
    );
    const encoded = String(result?.dataBase64 ?? "");
    if (!encoded) return Buffer.alloc(0);
    return Buffer.from(encoded, "base64");
  } catch (error) {
    if (host.config.kind === "ssh") return readRemoteFileAsync(host.config, absolutePath);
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

  const isDownload = req.query.download === "1" || req.query.download === "true";
  try {
    const buffer = await readHostFile(user.id, host, target.absolutePath, 120_000);
    if (!buffer.byteLength && !isDownload) {
      throw new MediaReadError(422, "media_empty", "media file is empty");
    }
    if (buffer.byteLength > MAX_BYTES) {
      throw new MediaReadError(413, "media_too_large", "media file exceeds size limit");
    }
    const range = parseRange(req.headers.range, buffer.byteLength);
    res.setHeader("Content-Type", target.mime);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "private, max-age=60");
    res.setHeader(
      "Content-Disposition",
      `${isDownload ? "attachment" : "inline"}; filename="${target.name}"`,
    );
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
    const mapped = classifyMediaReadError(error);
    res.status(mapped.status).json({ error: mapped.error, code: mapped.code });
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
    const mapped = classifyMediaReadError(error);
    res.status(mapped.status).json({ error: mapped.error, code: mapped.code });
  }
});
