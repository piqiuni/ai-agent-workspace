import { createHash } from "node:crypto";
import { redactDiffText } from "../../delegation/workerDiff/types.js";
import { db, getDelegationRun, getDelegationRuntimeRun } from "../../db.js";
import {
  parseTaskId,
  type TaskItem,
} from "../../taskProjection.js";
import type {
  MediaRef,
  TranscriptItem,
  TranscriptTurn,
} from "../../sessions/types.js";
import type {
  MobileRunsSourceArtifact,
  MobileRunsSourceChange,
} from "./types.js";

interface ReadOnlyMediaRef {
  readonly token: string;
  readonly userId: string;
  readonly hostId: string;
  readonly mime: string | null;
  readonly name: string | null;
  readonly size: number | null;
  readonly expiresAt: number;
}

interface MediaReferenceLookup {
  readonly status: "found" | "missing" | "unavailable";
  readonly row: ReadOnlyMediaRef | null;
}

const SAFE_ARTIFACT_REF = /^[A-Za-z0-9._:@-]{1,200}$/;
const SAFE_MEDIA_TOKEN = /^[A-Za-z0-9_-]{12,128}$/;

export function hash(value: string, length = 16): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, length);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readMediaReference(token: string): MediaReferenceLookup {
  try {
    const row = db
      .prepare(
        `SELECT token, user_id, host_id, mime, name, size, expires_at
         FROM media_refs WHERE token = ?`,
      )
      .get(token) as Record<string, unknown> | undefined;
    if (!row) return { status: "missing", row: null };
    return {
      status: "found",
      row: {
        token: String(row.token),
        userId: String(row.user_id),
        hostId: String(row.host_id),
        mime: row.mime == null ? null : String(row.mime),
        name: row.name == null ? null : String(row.name),
        size: row.size == null ? null : Number(row.size),
        expiresAt: Number(row.expires_at),
      },
    };
  } catch {
    return { status: "unavailable", row: null };
  }
}

function countPatchLines(patch: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
  }
  return { additions, deletions };
}

function splitUnifiedDiff(patch: string): Map<string, string> {
  const chunks = new Map<string, string>();
  const header = /^diff --git a\/(.+?) b\/(.+)$/gm;
  const matches = [...patch.matchAll(header)];
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index]!;
    const start = match.index ?? 0;
    const end = matches[index + 1]?.index ?? patch.length;
    const path = match[2];
    if (path) chunks.set(path, patch.slice(start, end));
  }
  return chunks;
}

function diffStatus(value: unknown): string {
  const normalized = typeof value === "string"
    ? value.toLowerCase()
    : isRecord(value) && typeof value.type === "string"
      ? value.type.toLowerCase()
      : "";
  if (normalized === "add" || normalized === "added" || normalized === "create") return "added";
  if (normalized === "delete" || normalized === "deleted" || normalized === "remove") return "deleted";
  if (normalized === "rename" || normalized === "renamed" || normalized === "move") return "renamed";
  if (normalized === "update" || normalized === "updated" || normalized === "modify") return "modified";
  return "modified";
}

function mediaArtifactCandidates(
  media: readonly MediaRef[],
  input: {
    readonly userId: string;
    readonly hostId: string;
    readonly itemId: string;
    readonly now: number;
  },
): MobileRunsSourceArtifact[] {
  return media.map((entry, index) => {
    const token =
      typeof entry.media === "string" && SAFE_MEDIA_TOKEN.test(entry.media)
        ? entry.media
        : null;
    const id = `artifact-${hash(`${input.itemId}:${token ?? entry.name ?? String(index)}`)}`;
    if (!token) {
      return entry.path || entry.url
        ? {
            id,
            kind: entry.kind,
            title: entry.name ?? null,
            state: "permission-denied",
            failureCode: "artifact_out_of_scope",
          }
        : {
            id,
            kind: entry.kind,
            title: entry.name ?? null,
            state: "failed",
            failureCode: "artifact_unavailable",
          };
    }
    const lookup = readMediaReference(token);
    if (lookup.status === "missing") {
      return {
        id,
        kind: entry.kind,
        title: entry.name ?? null,
        state: "expired",
        failureCode: "artifact_expired",
      };
    }
    if (lookup.status === "unavailable" || !lookup.row) {
      return {
        id,
        kind: entry.kind,
        title: entry.name ?? null,
        state: "failed",
        failureCode: "artifact_unavailable",
      };
    }
    if (lookup.row.userId !== input.userId || lookup.row.hostId !== input.hostId) {
      return {
        id,
        kind: entry.kind,
        title: entry.name ?? null,
        state: "permission-denied",
        failureCode: "artifact_out_of_scope",
      };
    }
    if (lookup.row.expiresAt <= input.now) {
      return {
        id,
        kind: entry.kind,
        title: lookup.row.name ?? entry.name ?? null,
        state: "expired",
        failureCode: "artifact_expired",
      };
    }
    return {
      id,
      kind: entry.kind,
      title: lookup.row.name ?? entry.name ?? "Artifact",
      mimeType: lookup.row.mime ?? entry.mime ?? "",
      byteLength: lookup.row.size ?? entry.bytes ?? 0,
      resource: `artifact:v1:${token}`,
      state: "ready",
    };
  });
}

function rawFileChanges(item: TranscriptItem, turn: TranscriptTurn): MobileRunsSourceChange[] {
  if (!isRecord(item.raw)) return [];
  const raw = item.raw;
  const type = String(raw.type ?? item.type).replace(/_/g, "").toLowerCase();
  const changes = Array.isArray(raw.changes) ? raw.changes : [];
  if (type !== "filechange" || changes.length === 0) return [];
  return changes.flatMap((entry, index) => {
    if (!isRecord(entry) || typeof entry.path !== "string") return [];
    const patch = typeof entry.diff === "string" ? entry.diff : null;
    const lines = patch ? countPatchLines(patch) : { additions: 0, deletions: 0 };
    return [{
      id: `diff-${hash(`${turn.id}:${item.id}:${entry.path}:${index}`)}`,
      path: entry.path,
      status: diffStatus(entry.kind),
      additions: lines.additions,
      deletions: lines.deletions,
      binary: patch !== null && /^Binary files |^GIT binary patch/m.test(patch),
      truncated: false,
      patch,
    }];
  });
}

function applyPatchChanges(item: TranscriptItem, turn: TranscriptTurn): MobileRunsSourceChange[] {
  const toolName =
    item.tool?.name ??
    (isRecord(item.raw) && typeof item.raw.name === "string" ? item.raw.name : "");
  if (!/apply_patch/i.test(toolName)) return [];
  const argumentsValue =
    item.tool?.argumentsText ??
    (isRecord(item.raw) ? item.raw.input ?? item.raw.arguments ?? item.raw.patch : null);
  const text =
    typeof argumentsValue === "string"
      ? argumentsValue
      : argumentsValue
        ? JSON.stringify(argumentsValue)
        : "";
  if (!text) return [];
  const changes: MobileRunsSourceChange[] = [];
  const pattern = /^\*\*\* (Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm;
  let index = 0;
  for (const match of text.matchAll(pattern)) {
    const path = match[2] ?? match[3];
    if (!path) continue;
    const action = match[1]?.toLowerCase() ?? "move";
    changes.push({
      id: `diff-${hash(`${turn.id}:${item.id}:${path}:${index}`)}`,
      path,
      status: action === "add" ? "added" : action === "delete" ? "deleted" : action === "move" ? "renamed" : "modified",
      additions: 0,
      deletions: 0,
      binary: false,
      truncated: false,
      patch: null,
    });
    index += 1;
  }
  return changes;
}

export function turnArtifactCandidates(
  turns: readonly TranscriptTurn[],
  task: TaskItem,
  input: {
    readonly userId: string;
    readonly now: number;
  },
): { changes: MobileRunsSourceChange[]; artifacts: MobileRunsSourceArtifact[] } {
  const selected = turns.filter((turn) => turn.id === task.nativeId);
  const changes: MobileRunsSourceChange[] = [];
  const artifacts: MobileRunsSourceArtifact[] = [];
  if (selected.length === 0) {
    return {
      changes,
      artifacts: [{
        id: `artifact-${hash(`${task.id}:turn-unavailable`)}`,
        kind: "file",
        title: "Artifacts",
        state: "failed",
        failureCode: "artifact_turn_out_of_window",
      }],
    };
  }
  for (const turn of selected) {
    for (const item of turn.items) {
      changes.push(...rawFileChanges(item, turn), ...applyPatchChanges(item, turn));
      artifacts.push(...mediaArtifactCandidates(item.media, {
        userId: input.userId,
        hostId: task.hostId,
        itemId: item.id,
        now: input.now,
      }));
    }
  }
  return { changes, artifacts };
}

export function delegationArtifactCandidates(
  userId: string,
  task: TaskItem,
): { changes: MobileRunsSourceChange[]; artifacts: MobileRunsSourceArtifact[] } {
  const parsed = parseTaskId(task.id);
  if (!parsed || parsed.kind !== "delegation_run") {
    return { changes: [], artifacts: [] };
  }
  const delegationId = parsed.parts[1] ?? "";
  const executionId = parsed.parts[2] ?? "";
  const runtime = executionId ? getDelegationRuntimeRun(userId, executionId) : null;
  const legacy = delegationId ? getDelegationRun(userId, delegationId) : null;
  const redactedPatch = legacy?.diffPatch ? redactDiffText(legacy.diffPatch) : "";
  const patchChunks = splitUnifiedDiff(redactedPatch);
  const paths = new Set<string>([
    ...(runtime?.result?.changedFiles ?? []),
    ...(legacy?.changedFiles ?? []),
    ...patchChunks.keys(),
  ]);
  const changes: MobileRunsSourceChange[] = [...paths].map((path, index) => {
    const patch = patchChunks.get(path.replaceAll("\\", "/")) ??
      (paths.size === 1 && patchChunks.size === 0 ? redactedPatch : null);
    const lines = patch ? countPatchLines(patch) : { additions: 0, deletions: 0 };
    return {
      id: `diff-${hash(`${task.id}:${path}:${index}`)}`,
      path,
      status: "modified",
      additions: lines.additions,
      deletions: lines.deletions,
      binary: patch !== null && /^Binary files |^GIT binary patch/m.test(patch),
      truncated: legacy?.diffPatchTruncated === true,
      patch,
    };
  });
  const artifacts = (runtime?.result?.artifactRefs ?? [])
    .map((reference, index) => {
      const safe = SAFE_ARTIFACT_REF.test(reference)
        ? reference
        : `artifact-${index + 1}`;
      return {
        id: `artifact-${hash(`${task.id}:${safe}:${index}`)}`,
        kind: "file",
        title: safe,
        state: "failed",
        failureCode: "artifact_metadata_unavailable",
      } satisfies MobileRunsSourceArtifact;
    });
  return { changes, artifacts };
}
