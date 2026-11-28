import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { getHost } from "../db.js";
import { env } from "../env.js";
import { connectionFor } from "../hub.js";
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
    res.json({
      kind,
      url: `/api/hosts/${encodeURIComponent(host.id)}/media?${new URLSearchParams({ path: mediaPath })}`,
      path: mediaPath,
      mime: file.mime,
      name: file.filename,
      bytes: file.data.byteLength,
    });
  } catch (error) {
    res.status(502).json({ error: (error as Error).message });
  }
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
  const raw = String(req.query.path ?? "").trim();
  if (!raw) {
    res.status(400).json({ error: "path is required" });
    return;
  }
  let absolutePath = raw.startsWith("file://") ? raw.slice(7) : raw;
  if (!/^(?:[A-Za-z]:[\\/]|\/)/.test(absolutePath)) {
    // Tool output often references `./renders/a.png`; resolve it against the
    // session cwd instead of rejecting the card with "Image unavailable".
    const cwd = String(req.query.cwd ?? "").trim().replace(/[\\/]+$/, "");
    if (!cwd) {
      res.status(400).json({ error: "path must be absolute or paired with cwd" });
      return;
    }
    absolutePath = `${cwd}/${absolutePath.replace(/^\.\//, "")}`;
  }
  const kind = mediaKindOf(absolutePath);
  if (!kind) {
    res.status(415).json({ error: "unsupported media type" });
    return;
  }

  try {
    // The app-server runs on the machine that owns the file, so reading through
    // it works for local, tunneled ws and ssh hosts alike, including Windows
    // paths that the hub machine itself cannot resolve.
    let buffer: Buffer;
    try {
      const connection = connectionFor(user.id, host);
      const result = await connection.request<{ dataBase64?: string }>(
        "fs/readFile",
        { path: absolutePath },
        120_000,
      );
      buffer = Buffer.from(String(result?.dataBase64 ?? ""), "base64");
    } catch {
      buffer =
        host.config.kind === "ssh"
          ? readRemoteFile(host.config, absolutePath)
          : readLocalFile(absolutePath);
    }
    if (!buffer.byteLength) throw new Error("file is empty");
    if (buffer.byteLength > MAX_BYTES) throw new Error(`file is larger than ${MAX_BYTES} bytes`);
    const mime = MEDIA_MIME[extensionOf(absolutePath)] ?? "application/octet-stream";
    const range = parseRange(req.headers.range, buffer.byteLength);
    res.setHeader("Content-Type", mime);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "private, max-age=60");
    const safeFilename =
      path.basename(absolutePath).replace(/[^A-Za-z0-9._-]+/g, "_").slice(-80) || "media";
    res.setHeader("Content-Disposition", `inline; filename="${safeFilename}"`);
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
    if (code === "ENOENT") res.status(404).json({ error: "file not found" });
    else res.status(502).json({ error: (error as Error).message });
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
  const raw = String(req.query.path ?? "").trim();
  if (!raw) {
    res.status(400).json({ error: "path is required" });
    return;
  }
  let absolutePath = raw.startsWith("file://") ? raw.slice(7) : raw;
  if (!/^(?:[A-Za-z]:[\\/]|\/)/.test(absolutePath)) {
    const cwd = String(req.query.cwd ?? "").trim().replace(/[\\/]+$/, "");
    if (!cwd) {
      res.status(400).json({ error: "path must be absolute or paired with cwd" });
      return;
    }
    absolutePath = `${cwd}/${absolutePath.replace(/^\.\//, "")}`;
  }

  try {
    const connection = connectionFor(user.id, host);
    let buffer: Buffer;
    try {
      const result = await connection.request<{ dataBase64?: string }>(
        "fs/readFile",
        { path: absolutePath },
        20_000,
      );
      buffer = Buffer.from(String(result?.dataBase64 ?? ""), "base64");
    } catch {
      buffer =
        host.config.kind === "ssh"
          ? readRemoteFile(host.config, absolutePath)
          : readLocalFile(absolutePath);
    }
    if (buffer.byteLength > MAX_TEXT_BYTES) {
      res.status(413).json({ error: `file is larger than ${MAX_TEXT_BYTES} bytes` });
      return;
    }
    res.json({
      path: absolutePath,
      text: buffer.toString("utf8"),
      bytes: buffer.byteLength,
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") res.status(404).json({ error: "file not found" });
    else res.status(502).json({ error: (error as Error).message });
  }
});
