import { parseProjectMemory } from "../memoryScope.js";
import {
  MAX_MEMORY_ENTRY_STALE_REASON_LENGTH,
  MemoryEntryEditError,
  type DocumentLine,
  type EntryBlock,
  type MetadataLine,
  type ResolvedEntry,
} from "./types.js";

const METADATA_LINE = /^\s*[-*]\s+([A-Za-z][A-Za-z _-]*)\s*:\s*(.*?)\s*$/;
const ENTRY_ID = /^project_memory:([1-9]\d{0,5})$/;

function metadataKey(value: string): string {
  return value.trim().toLowerCase().replace(/[_\s]+/g, "-");
}

/** Split without normalizing CRLF, so a splice can reproduce the original bytes. */
export function splitDocumentLines(markdown: string): DocumentLine[] {
  if (markdown === "") return [{ text: "", ending: "" }];
  const lines: DocumentLine[] = [];
  let start = 0;
  while (start < markdown.length) {
    const newline = markdown.indexOf("\n", start);
    if (newline < 0) {
      lines.push({ text: markdown.slice(start), ending: "" });
      break;
    }
    const carriageReturn = newline > start && markdown.charCodeAt(newline - 1) === 13;
    const end = carriageReturn ? newline - 1 : newline;
    lines.push({
      text: markdown.slice(start, end),
      ending: carriageReturn ? "\r\n" : "\n",
    });
    start = newline + 1;
  }
  return lines;
}

export function joinDocumentLines(lines: DocumentLine[]): string {
  return lines.map((line) => line.text + line.ending).join("");
}

/**
 * The heading scan mirrors parseProjectMemory: fenced blocks are not entries,
 * and only `##` (not `###`) starts an entry. Ids are the heading position, so
 * they stay aligned with the read API.
 */
function scanEntryBlocks(markdown: string): EntryBlock[] {
  const lines = splitDocumentLines(markdown);
  const headings: Array<{ index: number; line: number; title: string }> = [];
  let inFence = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]?.text ?? "";
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^##(?!#)\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    headings.push({
      index,
      line: index + 1,
      title: (match[1] ?? "").trim(),
    });
  }

  return headings.map((heading, position) => {
    const endIndex = headings[position + 1]?.index ?? lines.length;
    const metadata: MetadataLine[] = [];
    let index = heading.index + 1;
    while (index < endIndex) {
      const text = lines[index]?.text ?? "";
      if (text.trim() === "") {
        index += 1;
        continue;
      }
      const match = METADATA_LINE.exec(text);
      if (!match) break;
      metadata.push({
        index,
        key: metadataKey(match[1] ?? ""),
        value: match[2] ?? "",
      });
      index += 1;
    }
    return {
      id: `project_memory:${position + 1}`,
      headingIndex: heading.index,
      headingLine: heading.line,
      title: heading.title,
      endIndex,
      metadata,
    };
  });
}

function entryPosition(entryId: string): number {
  if (typeof entryId !== "string") {
    throw new MemoryEntryEditError("invalid_entry_id", "entryId must be a string");
  }
  const match = ENTRY_ID.exec(entryId.trim());
  if (!match) {
    throw new MemoryEntryEditError(
      "invalid_entry_id",
      "entryId must be a stable id such as project_memory:2",
    );
  }
  return Number(match[1]);
}

export function anchorLine(line: number | undefined): number | undefined {
  if (line === undefined) return undefined;
  if (!Number.isSafeInteger(line) || line < 1) {
    throw new MemoryEntryEditError(
      "invalid_entry_id",
      "line anchor must be a positive integer",
    );
  }
  return line;
}

export function normalizeReason(reason: string | undefined): string | null {
  if (reason === undefined || reason === null) return null;
  if (typeof reason !== "string") {
    throw new MemoryEntryEditError("invalid_reason", "reason must be a string");
  }
  const text = reason.trim();
  if (text === "") return null;
  if (
    text.length > MAX_MEMORY_ENTRY_STALE_REASON_LENGTH ||
    /[\u0000-\u001f]/.test(text)
  ) {
    throw new MemoryEntryEditError(
      "invalid_reason",
      `reason must be 1-${MAX_MEMORY_ENTRY_STALE_REASON_LENGTH} printable characters`,
    );
  }
  return text;
}

export function resolveEntry(
  markdown: string,
  entryId: string,
  line: number | undefined,
): ResolvedEntry {
  const position = entryPosition(entryId);
  const anchor = anchorLine(line);
  const blocks = scanEntryBlocks(markdown);
  const block = blocks[position - 1];
  if (!block) {
    throw new MemoryEntryEditError(
      "entry_not_found",
      "the requested PROJECT_MEMORY.md entry does not exist",
    );
  }
  if (anchor !== undefined && anchor !== block.headingLine) {
    throw new MemoryEntryEditError(
      "entry_anchor_mismatch",
      "the entry moved since it was read; review a fresh intent",
    );
  }
  if (!block.title) {
    throw new MemoryEntryEditError(
      "entry_malformed",
      "the entry heading is empty",
    );
  }

  const parsed = parseProjectMemory(markdown);
  const entry = parsed.entries.find((candidate) => candidate.id === entryId);
  if (!entry) {
    throw new MemoryEntryEditError(
      "entry_malformed",
      "the entry is missing source, date, applies-to, or has an invalid metadata field",
    );
  }

  const statusLines = block.metadata.filter((item) => item.key === "status");
  const staleLines = block.metadata.filter((item) => item.key === "stale-reason");
  if (statusLines.length > 1 || staleLines.length > 1) {
    throw new MemoryEntryEditError(
      "entry_ambiguous",
      "the entry declares duplicate status or stale-reason metadata",
    );
  }

  const statusIndex = statusLines[0]?.index ?? null;
  const staleIndex = staleLines[0]?.index ?? null;
  // Status metadata buried in the body is readable by the parser but cannot be
  // revised without touching the body, so it is refused instead.
  if (entry.status === "stale" && statusIndex === null) {
    throw new MemoryEntryEditError(
      "entry_malformed",
      "the stale status is outside the entry metadata region",
    );
  }
  if (entry.staleReason !== null && staleIndex === null) {
    throw new MemoryEntryEditError(
      "entry_malformed",
      "the stale reason is outside the entry metadata region",
    );
  }

  return { block, entry, statusIndex, staleIndex };
}
