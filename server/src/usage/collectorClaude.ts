import fs from "node:fs";
import path from "node:path";
import { extractClaudeUsageFromText } from "../claude/usage.js";
import {
  localClaudeHome,
  MAX_CANDIDATES,
  MAX_PROJECT_ENTRIES,
  MAX_SCAN_ENTRIES,
  projectsPath,
} from "../claude/shared.js";
import type { HostRow } from "../db/hosts.js";
import { PARSER_VERSION } from "./collectorCodex.js";
import { workspaceLabelFromPath } from "./pricing.js";
import type { HostCollectionResult, UsageCursorMap, UsageLedgerUpsert } from "./types.js";

export const MAX_CLAUDE_USAGE_BYTES = 16 * 1024 * 1024;

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function readBoundedClaudeFileText(
  filePath: string,
  size: number,
  maxBytes: number,
): string {
  const fd = fs.openSync(filePath, "r");
  try {
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    const read = fs.readSync(fd, buffer, 0, length, Math.max(0, size - length));
    let text = buffer.subarray(0, read).toString("utf8");
    if (size > length) {
      const firstNewline = text.indexOf("\n");
      if (firstNewline >= 0) text = text.slice(firstNewline + 1);
    }
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

export function extractClaudeObservedModels(
  text: string,
  primaryModel: string | null,
): string[] {
  const seen = new Set<string>();
  const add = (val: unknown): void => {
    if (typeof val !== "string") return;
    const value = val.trim();
    if (!value || ["unknown", "null", "none"].includes(value.toLowerCase())) return;
    seen.add(value);
  };
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes("\"model\"")) continue;
    try {
      const entry = JSON.parse(line) as Record<string, unknown>;
      const msg = recordOf(entry.message);
      add(msg?.model ?? entry.model);
    } catch {
      continue;
    }
  }
  if (primaryModel) add(primaryModel);
  return [...seen];
}

export function collectLocalClaudeUsage(
  host: HostRow,
  cursors: UsageCursorMap,
): HostCollectionResult {
  const home = localClaudeHome(host.config.claudeHome || "~/.claude");
  const root = projectsPath(home);
  const sessions: UsageLedgerUpsert[] = [];
  let skippedUnchanged = 0;

  let projects: fs.Dir;
  try {
    projects = fs.opendirSync(root);
  } catch {
    return { sessions: [], quotas: [], skippedUnchanged: 0, warnings: [] };
  }

  let projectEntries = 0;
  let scannedEntries = 0;
  let candidates = 0;
  try {
    while (
      projectEntries < MAX_PROJECT_ENTRIES &&
      scannedEntries < MAX_SCAN_ENTRIES &&
      candidates < MAX_CANDIDATES
    ) {
      const project = projects.readSync();
      if (!project) break;
      projectEntries += 1;
      if (project.isSymbolicLink() || !project.isDirectory()) continue;

      let files: fs.Dir;
      try {
        files = fs.opendirSync(path.join(root, project.name));
      } catch {
        continue;
      }
      try {
        while (scannedEntries < MAX_SCAN_ENTRIES && candidates < MAX_CANDIDATES) {
          const entry = files.readSync();
          if (!entry) break;
          scannedEntries += 1;
          if (
            entry.isSymbolicLink() ||
            !entry.isFile() ||
            !entry.name.toLowerCase().endsWith(".jsonl")
          ) {
            continue;
          }
          const nativeId = entry.name.slice(0, -".jsonl".length);
          if (!nativeId) continue;
          candidates += 1;
          const sessionId = `claude:${nativeId}`;
          const absolute = path.join(root, project.name, entry.name);
          let stat: fs.Stats;
          try {
            stat = fs.lstatSync(absolute);
            if (stat.isSymbolicLink() || !stat.isFile()) continue;
          } catch {
            continue;
          }
          const mtimeMs = Math.round(stat.mtimeMs);
          const cursor = cursors[sessionId];
          if (cursor && cursor[0] === mtimeMs && cursor[1] === stat.size) {
            skippedUnchanged += 1;
            continue;
          }
          try {
            const text = readBoundedClaudeFileText(absolute, stat.size, MAX_CLAUDE_USAGE_BYTES);
            const extracted = extractClaudeUsageFromText(text);
            if (extracted.totalTokens <= 0 && !extracted.usage) continue;
            const models = extractClaudeObservedModels(text, extracted.model);
            sessions.push({
              hostId: host.id,
              provider: "claude-code",
              sessionId,
              hostName: host.config.name,
              workspacePath: workspaceLabelFromPath(extracted.cwd),
              title: extracted.title || "Claude Code session",
              model: extracted.model ?? models[models.length - 1] ?? null,
              models,
              modelUsage: extracted.modelUsage ?? [],
              parserVersion: PARSER_VERSION,
              turnCount: extracted.turnCount,
              inputTokens: extracted.inputTokens,
              cachedInputTokens: extracted.cachedInputTokens,
              cacheWriteTokens: extracted.cacheWriteTokens,
              outputTokens: extracted.outputTokens,
              reasoningTokens: 0,
              totalTokens: extracted.totalTokens,
              nativeCostUsd: null,
              startedAt: extracted.startedAt,
              lastActivityAt: extracted.lastActivityAt ?? mtimeMs,
              sourceMtimeMs: mtimeMs,
              sourceSize: stat.size,
            });
          } catch {
            continue;
          }
        }
      } finally {
        files.closeSync();
      }
    }
  } finally {
    projects.closeSync();
  }

  return { sessions, quotas: [], skippedUnchanged, warnings: [] };
}
