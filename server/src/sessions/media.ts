import type { MediaRef } from "./types.js";

const MEDIA_EXTENSIONS: Record<string, MediaRef["kind"] & string> = {
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  bmp: "image",
  svg: "image",
  avif: "image",
  mp4: "video",
  webm: "video",
  mov: "video",
  m4v: "video",
  mkv: "video",
  mp3: "audio",
  wav: "audio",
  m4a: "audio",
  ogg: "audio",
  flac: "audio",
  pdf: "file",
};

export const MEDIA_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  avif: "image/avif",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  m4v: "video/x-m4v",
  mkv: "video/x-matroska",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  flac: "audio/flac",
  pdf: "application/pdf",
};

const MEDIA_PATH_TOKEN =
  /(?<![A-Za-z0-9+.:/-])(?:[A-Za-z]:[\\/]|\/|~\/|\.{1,2}\/)[^\s"'`<>|]+?\.(?:png|jpe?g|gif|webp|bmp|svg|avif|mp4|webm|mov|m4v|mkv|mp3|wav|m4a|ogg|flac|pdf)/gi;

export function extensionOf(value: string): string {
  const match = /\.([A-Za-z0-9]{1,5})(?:[?#].*)?$/.exec(value.trim());
  return match ? match[1]!.toLowerCase() : "";
}

export function mediaKindOf(value: string): MediaRef["kind"] | null {
  const kind = MEDIA_EXTENSIONS[extensionOf(value)];
  return kind ?? null;
}

function mediaUrl(hostId: string, mediaPath: string, cwd?: string | null): string {
  const params = new URLSearchParams({ path: mediaPath, legacy: "1" });
  if (cwd) params.set("cwd", cwd);
  return `/api/hosts/${encodeURIComponent(hostId)}/media?${params.toString()}`;
}

function looksLikePath(value: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|\/|~\/|file:\/\/)/.test(value.trim());
}

export function collectMedia(
  value: unknown,
  hostId: string,
  cwd: string | null,
  out: MediaRef[],
  depth = 0,
): void {
  if (depth > 6 || value == null) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return;

    // Tool output often carries several paths in one string, or a shell command
    // with the produced file at the end. Treating the whole blob as one path
    // produced URLs with newlines and 404 cards in the UI.
    const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (lines.length > 1) {
      for (const line of lines) collectMedia(line, hostId, cwd, out, depth + 1);
      return;
    }

    const kind = mediaKindOf(trimmed);
    if (kind) {
      if (/^https?:\/\//i.test(trimmed)) {
        out.push({
          kind,
          url: trimmed,
          name: trimmed.split("/").pop() ?? trimmed,
          mime: MEDIA_MIME[extensionOf(trimmed)],
        });
        return;
      }
      const path = trimmed.startsWith("file://") ? trimmed.slice(7) : trimmed;
      if (path.startsWith("//")) return;
      if (!looksLikePath(path) && !path.startsWith(".")) return;
      const mime = MEDIA_MIME[extensionOf(path)];
      const name = path.split(/[\\/]/).pop() ?? path;
      out.push({
        kind,
        url: mediaUrl(hostId, path, cwd),
        path,
        name,
        mime,
      });
      return;
    }

    if (trimmed.length < 8000) {
      for (const token of trimmed.match(MEDIA_PATH_TOKEN) ?? []) {
        collectMedia(token, hostId, cwd, out, depth + 1);
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectMedia(entry, hostId, cwd, out, depth + 1);
    return;
  }
  if (typeof value === "object") {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      collectMedia(entry, hostId, cwd, out, depth + 1);
    }
  }
}
