import {
  type MemoryIndexEntryProjection,
  type MemoryIndexQuery,
  type MemoryIndexResponse,
  type MemoryIndexSourceProjection,
} from "../memoryIndex.js";
import { memoryContentHash } from "../memoryScope.js";
import {
  USER_MEMORY_INDEX_LIMITS,
  type UserMemoryIndexEntryReference,
  type UserMemoryIndexExcludedWorkspace,
  type UserMemoryIndexPreview,
  type UserMemoryIndexWorkspaceReference,
} from "./userMemoryIndexTypes.js";

export function textCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function clip(value: string, maximum: number): string {
  const single = value.replace(/\s+/g, " ").trim();
  if (single.length <= maximum) return single;
  return `${single.slice(0, Math.max(0, maximum - 3))}...`;
}

export function lineCount(text: string): number {
  if (text === "") return 0;
  return text.endsWith("\n") ? text.slice(0, -1).split("\n").length : text.split("\n").length;
}

function projectNameOf(
  source: MemoryIndexSourceProjection,
  projectNames: ReadonlyMap<string, string>,
): string | null {
  if (source.projectId === null) return null;
  return projectNames.get(source.projectId) ?? null;
}

function queryLabel(query: MemoryIndexQuery): string | null {
  const parts: string[] = [];
  if (query.projectId) parts.push(`project ${query.projectId}`);
  if (query.hostId) parts.push(`host ${query.hostId}`);
  if (query.provider) parts.push(`provider ${query.provider}`);
  if (query.q) parts.push(`keyword ${query.q}`);
  return parts.length > 0 ? parts.join(", ") : null;
}

interface MemoryIndexSection {
  workspaceId: string;
  projectName: string;
  lines: string[];
  entryCount: number;
}

function entryLine(entry: UserMemoryIndexEntryReference): string {
  const status =
    entry.status === "stale"
      ? entry.staleReason
        ? `stale (${clip(entry.staleReason, 120)})`
        : "stale"
      : "active";
  return [
    `  - ${entry.id}`,
    entry.date || "undated",
    clip(entry.title, 160),
    `applies-to ${clip(entry.appliesTo, 80)}`,
    status,
    entry.reference,
  ].join(" | ");
}

function sectionLines(
  source: MemoryIndexSourceProjection,
  projectName: string,
  entries: UserMemoryIndexEntryReference[],
): string[] {
  const lines = [
    `## ${clip(projectName, 120)} / ${clip(source.hostName, 120)} / ${source.workspaceId}`,
    `- Host: ${clip(source.hostName, 120)} (${source.hostId}, ${source.hostKind ?? "unknown"})`,
    `- Workspace: ${source.workspaceId} at ${clip(source.workspaceCwd, 240)}${
      source.branch ? ` (branch ${clip(source.branch, 80)})` : ""
    }`,
    "- Entries:",
  ];
  for (const entry of entries) lines.push(entryLine(entry));
  return lines;
}

function assembleMarkdown(
  header: string[],
  sections: MemoryIndexSection[],
  footer: string | null,
): string {
  const lines = [...header];
  if (sections.length === 0) {
    lines.push("");
    lines.push("_No verified PROJECT_MEMORY.md entries._");
  }
  for (const section of sections) {
    lines.push("");
    lines.push(...section.lines);
  }
  if (footer) {
    lines.push("");
    lines.push(footer);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Pure projection of a read-only memory index into a deterministic Markdown
 * document. Ordering, clipping and truncation depend only on the input index,
 * so the same verified memory content produces the same hash.
 */
export function buildUserMemoryIndex(input: {
  index: MemoryIndexResponse;
  projectNames: ReadonlyMap<string, string>;
}): UserMemoryIndexPreview {
  const { index, projectNames } = input;
  const sourcesById = new Map(index.sources.map((source) => [source.workspaceId, source]));
  const groups = new Map<string, { source: MemoryIndexSourceProjection; entries: MemoryIndexEntryProjection[] }>();

  for (const entry of index.entries) {
    const source = sourcesById.get(entry.workspaceId);
    // A skipped source may still carry a stale entry projection from an older
    // index; it must never become a reference in the user document.
    if (!source || source.status === "skipped") continue;
    const group = groups.get(source.workspaceId);
    if (group) {
      group.entries.push(entry);
    } else {
      groups.set(source.workspaceId, { source, entries: [entry] });
    }
  }

  const ordered = [...groups.values()].sort((left, right) => {
    const leftName = projectNameOf(left.source, projectNames) ?? left.source.projectId ?? "";
    const rightName = projectNameOf(right.source, projectNames) ?? right.source.projectId ?? "";
    return (
      textCompare(leftName, rightName) ||
      textCompare(left.source.hostName, right.source.hostName) ||
      textCompare(left.source.workspaceId, right.source.workspaceId)
    );
  });

  const entries: UserMemoryIndexEntryReference[] = [];
  for (const group of ordered) {
    group.entries.sort((left, right) => {
      return (
        textCompare(right.date, left.date) ||
        textCompare(left.title, right.title) ||
        textCompare(left.id, right.id)
      );
    });
    const projectName = projectNameOf(group.source, projectNames);
    for (const entry of group.entries) {
      entries.push({
        id: entry.id,
        workspaceId: entry.workspaceId,
        projectId: entry.projectId,
        projectName,
        hostId: entry.hostId,
        hostName: entry.hostName,
        workspaceCwd: entry.workspaceCwd,
        branch: group.source.branch,
        title: entry.title,
        source: entry.source,
        date: entry.date,
        appliesTo: entry.appliesTo,
        status: entry.status,
        staleReason: entry.staleReason,
        line: entry.line,
        reference: `workspace:${entry.workspaceId}/PROJECT_MEMORY.md#L${entry.line}`,
      });
    }
  }

  const sections: MemoryIndexSection[] = ordered.map((group) => {
    const projectName = projectNameOf(group.source, projectNames) ?? "Unassigned";
    const references = entries.filter((entry) => entry.workspaceId === group.source.workspaceId);
    return {
      workspaceId: group.source.workspaceId,
      projectName,
      lines: sectionLines(group.source, projectName, references),
      entryCount: references.length,
    };
  });

  const readable = index.sources.filter((source) => source.status !== "skipped");
  const excluded = index.sources
    .filter((source) => source.status === "skipped")
    .map((source) => ({
      workspaceId: source.workspaceId,
      hostId: source.hostId,
      status: source.status,
      skipReason: source.skipReason,
    }));

  const totalEntries = sections.reduce((total, section) => total + section.entryCount, 0);
  const header = [
    "# MEMORY",
    "",
    "<!-- codex-hub:user-memory-index -->",
    "Index of PROJECT_MEMORY.md entries across verified Workspaces. Entry bodies are not copied here.",
    "",
    "- source: memory-cross-project-index-v1",
    `- workspaces: ${readable.length} verified, ${excluded.length} excluded`,
    `- entries: ${totalEntries}`,
  ];
  const filter = queryLabel(index.query);
  if (filter) header.push(`- filter: ${filter}`);
  if (index.totals.errors > 0) header.push(`- unreadable: ${index.totals.errors}`);
  if (index.totals.truncated) header.push("- source-truncated: true");

  let markdown = "";
  let selected = 0;
  let omittedEntries = 0;
  for (let count = sections.length; count >= 0; count -= 1) {
    const included = sections.slice(0, count);
    const dropped = sections.slice(count);
    const omitted = dropped.reduce((total, section) => total + section.entryCount, 0);
    const footer =
      dropped.length > 0
        ? `_Truncated: ${omitted} of ${totalEntries} entries in ${dropped.length} Workspace(s) omitted to stay within ${USER_MEMORY_INDEX_LIMITS.maxLines} lines and ${USER_MEMORY_INDEX_LIMITS.maxBytes} bytes._`
        : null;
    const candidate = assembleMarkdown(header, included, footer);
    if (
      Buffer.byteLength(candidate, "utf8") <= USER_MEMORY_INDEX_LIMITS.maxBytes &&
      lineCount(candidate) <= USER_MEMORY_INDEX_LIMITS.maxLines
    ) {
      markdown = candidate;
      selected = count;
      omittedEntries = omitted;
      break;
    }
  }
  if (markdown === "") {
    markdown = `${header.join("\n")}\n`;
    selected = 0;
    omittedEntries = totalEntries;
  }

  const includedEntries = sections
    .slice(0, selected)
    .reduce((total, section) => total + section.entryCount, 0);

  return {
    version: "user-memory-index-v1",
    generatedFrom: {
      source: "memory-cross-project-index-v1",
      computedAt: index.computedAt,
      query: index.query,
      workspaces: readable.map((source) => ({
        workspaceId: source.workspaceId,
        projectId: source.projectId,
        projectName: projectNameOf(source, projectNames),
        hostId: source.hostId,
        hostName: source.hostName,
        hostKind: source.hostKind,
        workspaceCwd: source.workspaceCwd,
        branch: source.branch,
        status: source.status,
        entryCount: source.entryCount,
      })),
      excluded,
      totals: index.totals,
    },
    entries: entries.filter((entry) => sections.slice(0, selected).some((section) => section.workspaceId === entry.workspaceId)),
    markdown,
    hash: memoryContentHash(markdown),
    stats: {
      bytes: Buffer.byteLength(markdown, "utf8"),
      lines: lineCount(markdown),
      entries: includedEntries,
      totalEntries,
      omittedEntries,
      workspaces: selected,
      totalWorkspaces: sections.length,
      truncated: omittedEntries > 0 || index.totals.truncated,
    },
    limits: { ...USER_MEMORY_INDEX_LIMITS },
    boundaries: {
      userOnly: true,
      enabledHostsOnly: true,
      verifiedWorkspacesOnly: true,
      userHomeReads: false,
      arbitraryDirectoryTraversal: false,
      projectCheckoutWrites: false,
      documentBodyCopied: false,
      providerCalls: false,
    },
  };
}
