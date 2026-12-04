import { parseProjectMemory } from "../memoryScope.js";
import { joinDocumentLines, splitDocumentLines } from "./parser.js";
import {
  MemoryEntryEditError,
  type DocumentLine,
  type MemoryEntryStaleChange,
  type ResolvedEntry,
  type StaleCandidate,
} from "./types.js";

export function buildStaleCandidate(
  markdown: string,
  resolved: ResolvedEntry,
  reason: string | null,
): StaleCandidate {
  const lines = splitDocumentLines(markdown);
  const insertions = new Map<number, string[]>();
  const replacements = new Map<number, string>();
  const deletions = new Set<number>();
  const changes: MemoryEntryStaleChange[] = [];

  let statusAnchor: number;
  if (resolved.statusIndex !== null) {
    const before = lines[resolved.statusIndex]?.text ?? "";
    replacements.set(resolved.statusIndex, "- status: stale");
    statusAnchor = resolved.statusIndex;
    if (before !== "- status: stale") {
      changes.push({
        kind: "replaced",
        line: resolved.statusIndex + 1,
        before,
        after: "- status: stale",
      });
    }
  } else {
    const primaryMetadata = resolved.block.metadata.filter(
      (line) => line.key !== "status" && line.key !== "stale-reason",
    );
    const anchor =
      primaryMetadata[primaryMetadata.length - 1]?.index ?? resolved.block.headingIndex;
    const inserted = insertions.get(anchor) ?? [];
    inserted.push("- status: stale");
    insertions.set(anchor, inserted);
    statusAnchor = anchor;
    changes.push({
      kind: "added",
      line: anchor + 2,
      before: null,
      after: "- status: stale",
    });
  }

  if (reason !== null) {
    if (resolved.staleIndex !== null) {
      const before = lines[resolved.staleIndex]?.text ?? "";
      replacements.set(resolved.staleIndex, `- stale-reason: ${reason}`);
      if (before !== `- stale-reason: ${reason}`) {
        changes.push({
          kind: "replaced",
          line: resolved.staleIndex + 1,
          before,
          after: `- stale-reason: ${reason}`,
        });
      }
    } else {
      let anchor = statusAnchor;
      let insertedLine = statusAnchor + 2;
      if (resolved.statusIndex === null) {
        // The stale reason follows the status line inserted in the same batch.
        anchor = statusAnchor;
        insertedLine = statusAnchor + 3;
      } else {
        anchor = resolved.statusIndex;
        insertedLine = resolved.statusIndex + 2;
      }
      const inserted = insertions.get(anchor) ?? [];
      inserted.push(`- stale-reason: ${reason}`);
      insertions.set(anchor, inserted);
      changes.push({
        kind: "added",
        line: insertedLine,
        before: null,
        after: `- stale-reason: ${reason}`,
      });
    }
  } else if (resolved.staleIndex !== null) {
    deletions.add(resolved.staleIndex);
    changes.push({
      kind: "removed",
      line: resolved.staleIndex + 1,
      before: lines[resolved.staleIndex]?.text ?? "",
      after: null,
    });
  }

  const output: DocumentLine[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!deletions.has(index)) {
      output.push({
        text: replacements.get(index) ?? line.text,
        ending: line.ending,
      });
    }
    const inserted = insertions.get(index);
    if (!inserted || inserted.length === 0) continue;
    if (line.ending === "") {
      // Inserting after a final unterminated line must terminate that line and
      // leave the new final line without an added trailing newline.
      if (output.length > 0) output[output.length - 1]!.ending = "\n";
      inserted.forEach((text, position) => {
        output.push({
          text,
          ending: position === inserted.length - 1 ? "" : "\n",
        });
      });
    } else {
      inserted.forEach((text) => {
        output.push({ text, ending: line.ending });
      });
    }
  }

  const proposed = joinDocumentLines(output);
  const revised = parseProjectMemory(proposed).entries.find(
    (entry) => entry.id === resolved.entry.id,
  );
  if (!revised || revised.status !== "stale" || revised.staleReason !== reason) {
    throw new MemoryEntryEditError(
      "entry_malformed",
      "the entry metadata could not be revised safely",
    );
  }

  return {
    proposed,
    changed: proposed !== markdown,
    patch: {
      entryId: resolved.entry.id,
      title: resolved.entry.title,
      line: resolved.block.headingLine,
      operation: "mark_stale",
      previousStatus: resolved.entry.status,
      status: "stale",
      previousStaleReason: resolved.entry.staleReason,
      staleReason: reason,
      changed: proposed !== markdown,
      changes,
    },
  };
}
