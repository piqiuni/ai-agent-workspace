import type { HostConfig } from "../db.js";
import { readWorkspaceMemoryDocuments } from "../memoryRead.js";
import { memoryContentHash } from "../memoryScope.js";
import {
  MEMORY_ENTRY_STALE_DOCUMENT,
  MemoryEntryEditError,
  type CurrentMemory,
  type MemoryEntryStaleIntent,
  type MemoryEntryStaleRuntime,
  type MemoryEntryStaleScope,
} from "./types.js";

export async function readCurrentMemory(
  config: HostConfig,
  scope: MemoryEntryStaleScope,
  runtime: MemoryEntryStaleRuntime,
): Promise<CurrentMemory> {
  const reads = await readWorkspaceMemoryDocuments(
    config,
    {
      workspaceId: scope.workspaceId,
      root: scope.root,
      semantics: scope.semantics,
    },
    { runRemoteAsync: runtime.runRemoteAsync },
    [MEMORY_ENTRY_STALE_DOCUMENT],
  );
  const read = reads[0];
  if (!read) {
    throw new MemoryEntryEditError(
      "document_unreadable",
      "PROJECT_MEMORY.md was not read",
    );
  }
  if (read.status === "missing") {
    throw new MemoryEntryEditError(
      "document_missing",
      "PROJECT_MEMORY.md does not exist",
    );
  }
  if (read.status === "error") {
    if (read.error === "symlink_not_allowed") {
      throw new MemoryEntryEditError(
        "document_symlink",
        "PROJECT_MEMORY.md must not be a symbolic link",
      );
    }
    if (read.error === "outside_workspace_root") {
      throw new MemoryEntryEditError(
        "document_escaped",
        "PROJECT_MEMORY.md resolves outside the verified Workspace",
      );
    }
    if (read.error === "not_a_file") {
      throw new MemoryEntryEditError(
        "document_not_file",
        "PROJECT_MEMORY.md is not a file",
      );
    }
    throw new MemoryEntryEditError(
      "document_unreadable",
      "PROJECT_MEMORY.md is not readable",
    );
  }
  if (read.status !== "present" || read.text === null) {
    throw new MemoryEntryEditError(
      "document_unreadable",
      "PROJECT_MEMORY.md is not readable",
    );
  }
  if (read.truncated) {
    throw new MemoryEntryEditError(
      "document_truncated",
      "PROJECT_MEMORY.md is too large for a bounded entry edit",
    );
  }
  return {
    text: read.text,
    hash: memoryContentHash(read.text),
    bytes: read.bytes ?? Buffer.byteLength(read.text, "utf8"),
  };
}

export function documentDescriptor(): MemoryEntryStaleIntent["document"] {
  return {
    kind: "project_memory",
    relativePath: MEMORY_ENTRY_STALE_DOCUMENT,
    scope: "workspace",
  };
}
