import type { HostConfig } from "./db.js";
import { ensureHostEnabled } from "./hostDisabled.js";
import {
  buildMemoryDiff,
  memoryContentHash,
  parseProjectMemory,
} from "./memoryScope.js";
import { applyWorkspaceMemory, type MemoryApplyOptions } from "./memoryWrite.js";
import { documentDescriptor, readCurrentMemory } from "./memoryEntryEdit/document.js";
import { anchorLine, normalizeReason, resolveEntry } from "./memoryEntryEdit/parser.js";
import { buildStaleCandidate } from "./memoryEntryEdit/patch.js";
import {
  MAX_MEMORY_ENTRY_STALE_REASON_LENGTH,
  MEMORY_ENTRY_STALE_DOCUMENT,
  MemoryEntryEditError,
  type MemoryEntryEditErrorCode,
  type MemoryEntryStaleApplyTarget,
  type MemoryEntryStaleChange,
  type MemoryEntryStaleIntent,
  type MemoryEntryStalePatch,
  type MemoryEntryStaleReceipt,
  type MemoryEntryStaleRuntime,
  type MemoryEntryStaleScope,
  type MemoryEntryStaleTarget,
} from "./memoryEntryEdit/types.js";

export {
  MAX_MEMORY_ENTRY_STALE_REASON_LENGTH,
  MEMORY_ENTRY_STALE_DOCUMENT,
  MemoryEntryEditError,
};

export type {
  MemoryEntryEditErrorCode,
  MemoryEntryStaleApplyTarget,
  MemoryEntryStaleChange,
  MemoryEntryStaleIntent,
  MemoryEntryStalePatch,
  MemoryEntryStaleReceipt,
  MemoryEntryStaleRuntime,
  MemoryEntryStaleScope,
  MemoryEntryStaleTarget,
};

const HASH = /^[a-f0-9]{64}$/;

export async function buildEntryStaleIntent(
  config: HostConfig,
  scope: MemoryEntryStaleScope,
  target: MemoryEntryStaleTarget,
  runtime: MemoryEntryStaleRuntime = {},
): Promise<MemoryEntryStaleIntent> {
  ensureHostEnabled(config);
  const entryId = typeof target.entryId === "string" ? target.entryId.trim() : "";
  const reason = normalizeReason(target.reason);
  const line = anchorLine(target.line);
  const current = await readCurrentMemory(config, scope, runtime);
  const resolved = resolveEntry(current.text, entryId, line);
  const candidate = buildStaleCandidate(current.text, resolved, reason);

  return {
    revision: "memory-entry-stale-intent-v1",
    workspaceId: scope.workspaceId,
    projectId: scope.projectId ?? null,
    hostId: scope.hostId ?? "",
    document: documentDescriptor(),
    entry: {
      id: resolved.entry.id,
      title: resolved.entry.title,
      line: resolved.block.headingLine,
      status: resolved.entry.status,
      staleReason: resolved.entry.staleReason,
    },
    targetEntryId: resolved.entry.id,
    patch: candidate.patch,
    baseline: {
      state: "present",
      hash: current.hash,
      bytes: current.bytes,
    },
    baselineHash: current.hash,
    baselineBytes: current.bytes,
    intentHash: memoryContentHash(candidate.proposed),
    proposedHash: memoryContentHash(candidate.proposed),
    proposedBytes: Buffer.byteLength(candidate.proposed, "utf8"),
    diff: buildMemoryDiff(current.text, candidate.proposed),
    apply: "blocked",
    writeAuthority: "none",
    automaticWrite: false,
    requiresHumanConfirmation: true,
    reason: "memory_writes_require_human_confirmation",
    applyEndpoint: {
      method: "POST",
      path: `/api/workspaces/${scope.workspaceId}/memory/entries/${encodeURIComponent(
        resolved.entry.id,
      )}/stale-apply`,
      requiresConfirm: true,
      requiresBaselineHash: true,
      intentHashOptional: true,
    },
  };
}

export async function applyEntryStale(
  config: HostConfig,
  scope: MemoryEntryStaleScope,
  target: MemoryEntryStaleApplyTarget,
  runtime: MemoryEntryStaleRuntime = {},
  options: MemoryApplyOptions = {},
): Promise<MemoryEntryStaleReceipt> {
  ensureHostEnabled(config);
  if (target.confirm !== true) {
    throw new MemoryEntryEditError(
      "confirmation_required",
      "confirm must be true; entry metadata is never written automatically",
    );
  }
  const entryId = typeof target.entryId === "string" ? target.entryId.trim() : "";
  const reason = normalizeReason(target.reason);
  const line = anchorLine(target.line);
  const baselineHash =
    typeof target.baselineHash === "string" ? target.baselineHash.trim() : "";
  if (!HASH.test(baselineHash)) {
    throw new MemoryEntryEditError(
      "baseline_invalid",
      "baselineHash must be the 64-character hash from the reviewed intent",
    );
  }
  const intentHash =
    target.intentHash === undefined || target.intentHash === null
      ? null
      : String(target.intentHash).trim();
  if (intentHash !== null && !HASH.test(intentHash)) {
    throw new MemoryEntryEditError(
      "intent_mismatch",
      "intentHash must be the 64-character hash from the reviewed intent",
    );
  }

  const current = await readCurrentMemory(config, scope, runtime);
  if (current.hash !== baselineHash) {
    throw new MemoryEntryEditError(
      "baseline_mismatch",
      "PROJECT_MEMORY.md changed since the intent was reviewed",
      current.hash,
    );
  }
  const resolved = resolveEntry(current.text, entryId, line);
  const candidate = buildStaleCandidate(current.text, resolved, reason);
  if (intentHash !== null && memoryContentHash(candidate.proposed) !== intentHash) {
    throw new MemoryEntryEditError(
      "intent_mismatch",
      "the confirmed intent does not match this entry and reason",
    );
  }

  const parsed = parseProjectMemory(current.text);
  if (!candidate.changed) {
    return {
      revision: "memory-entry-stale-apply-v1",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId ?? null,
      hostId: scope.hostId ?? "",
      document: documentDescriptor(),
      entry: {
        id: resolved.entry.id,
        title: resolved.entry.title,
        line: resolved.block.headingLine,
        status: "stale",
        staleReason: reason,
      },
      applied: false,
      unchanged: true,
      confirmation: "explicit_user_confirmation",
      writeAuthority: "confirmed_user",
      automaticWrite: false,
      reason: "entry_already_stale",
      audit: {
        previouslyPresent: true,
        oldHash: current.hash,
        newHash: current.hash,
        oldBytes: current.bytes,
        newBytes: current.bytes,
        entryCount: parsed.entries.length,
        diagnosticCount: parsed.diagnostics.length,
        changedLines: 0,
        otherLinesPreserved: true,
        replacedAt: null,
      },
    };
  }

  const receipt = await applyWorkspaceMemory(
    config,
    {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId ?? null,
      hostId: scope.hostId,
      root: scope.root,
      semantics: scope.semantics,
    },
    {
      document: MEMORY_ENTRY_STALE_DOCUMENT,
      content: candidate.proposed,
      baselineHash,
    },
    runtime,
    options,
  );

  return {
    revision: "memory-entry-stale-apply-v1",
    workspaceId: scope.workspaceId,
    projectId: scope.projectId ?? null,
    hostId: scope.hostId ?? "",
    document: documentDescriptor(),
    entry: {
      id: resolved.entry.id,
      title: resolved.entry.title,
      line: resolved.block.headingLine,
      status: "stale",
      staleReason: reason,
    },
    applied: true,
    unchanged: false,
    confirmation: "explicit_user_confirmation",
    writeAuthority: "confirmed_user",
    automaticWrite: false,
    reason: "entry_marked_stale",
    audit: {
      previouslyPresent: true,
      oldHash: receipt.audit.oldHash ?? baselineHash,
      newHash: receipt.audit.newHash,
      oldBytes: receipt.audit.oldBytes ?? current.bytes,
      newBytes: receipt.audit.newBytes,
      entryCount: receipt.audit.entryCount,
      diagnosticCount: receipt.audit.diagnosticCount,
      changedLines: candidate.patch.changes.length,
      otherLinesPreserved: true,
      replacedAt: receipt.audit.replacedAt,
    },
  };
}
