import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertFencedPath, McpSkillsError } from "../../mcpSkills/fsFence.js";
import type { ArtifactVersion } from "./types.js";

export const ARTIFACT_HASH_LIMIT = 8 * 1024 * 1024;
export const ARTIFACT_PREVIEW_LIMIT = 256 * 1024;
const TEXT_EXTENSIONS = new Set([".txt", ".md", ".json", ".yaml", ".yml", ".csv", ".tsv", ".log", ".diff", ".patch"]);

function controlledPath(root: string, relativePath: string): string {
  if (!relativePath || relativePath.length > 2048 || path.isAbsolute(relativePath) ||
    /[\\:#?%]/.test(relativePath) || relativePath.split("/").some(part => !part || part === "." || part === "..")) {
    throw new McpSkillsError("Explicit relative artifact path required", 400, "validation_failed");
  }
  const absolute = path.resolve(root, relativePath);
  assertFencedPath(root, absolute);
  return absolute;
}

export function inspectArtifactFile(root: string, relativePath: string, maximumBytes = ARTIFACT_HASH_LIMIT) {
  const absolute = controlledPath(root, relativePath);
  const before = fs.lstatSync(absolute);
  if (!before.isFile() || before.isSymbolicLink()) {
    throw new McpSkillsError("Regular artifact file required", 400, "validation_failed");
  }
  const descriptor = fs.openSync(absolute, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fs.fstatSync(descriptor);
    assertFencedPath(root, absolute);
    if (!opened.isFile() || before.dev !== opened.dev || before.ino !== opened.ino) {
      throw new McpSkillsError("Artifact changed while opening", 409, "artifact_changed");
    }
    if (opened.size > maximumBytes) return { bytes: opened.size, digest: null, content: null };
    const content = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < content.length) {
      const read = fs.readSync(descriptor, content, offset, content.length - offset, offset);
      if (!read) throw new McpSkillsError("Artifact changed while reading", 409, "artifact_changed");
      offset += read;
    }
    const after = fs.fstatSync(descriptor);
    const current = fs.lstatSync(absolute);
    assertFencedPath(root, absolute);
    if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs ||
      current.dev !== opened.dev || current.ino !== opened.ino) {
      throw new McpSkillsError("Artifact changed while reading", 409, "artifact_changed");
    }
    return { bytes: opened.size, digest: `sha256:${crypto.createHash("sha256").update(content).digest("hex")}`, content };
  } finally { fs.closeSync(descriptor); }
}

export interface ArtifactPreview {
  availability: "available" | "missing" | "unverified" | "stale";
  mode: "text" | "metadata";
  text: string | null;
  bytes: number | null;
}

/** Returns escaped-by-consumer plain text only; never HTML, SVG, scripts or media bytes. */
export function previewArtifact(root: string, version: ArtifactVersion): ArtifactPreview {
  const metadata = { mode: "metadata" as const, text: null, bytes: version.bytes };
  if (!("relativePath" in version.source) || !version.digest) {
    return { ...metadata, availability: "unverified" };
  }
  try {
    const result = inspectArtifactFile(root, version.source.relativePath);
    if (result.digest !== version.digest) return { ...metadata, availability: "stale" };
    const extension = path.extname(version.source.relativePath).toLowerCase();
    if (!TEXT_EXTENSIONS.has(extension) || !result.content || result.bytes > ARTIFACT_PREVIEW_LIMIT ||
      result.content.includes(0)) return { ...metadata, availability: "available" };
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(result.content); }
    catch { return { ...metadata, availability: "available" }; }
    return { availability: "available", mode: "text", text, bytes: result.bytes };
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      return { ...metadata, availability: "missing" };
    }
    if ((error as { code?: string }).code === "artifact_changed") return { ...metadata, availability: "stale" };
    return { ...metadata, availability: "unverified" };
  }
}
