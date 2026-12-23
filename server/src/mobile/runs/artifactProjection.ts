import { sanitizeProjectionText } from "../protocol/projectionSanitizer.js";
import {
  ANSI_PATTERN,
  MAX_ARTIFACTS,
  MAX_CHANGES,
  MAX_INLINE_TEXT_BYTES,
  MAX_PAGE_BYTES,
  MAX_PATCH_PER_FILE_BYTES,
  MAX_PATCH_TOTAL_BYTES,
  MAX_SERVICES,
  SAFE_FAILURE_CODE,
  SAFE_TOKEN,
  cleanPatch,
  cleanRunsText,
  hash,
  jsonBytes,
  replaceLoneSurrogates,
  safeCount,
  safeId,
  safeRelativePath,
  truncateBytes,
} from "./projection.js";
import type {
  MobileRunsArtifact,
  MobileRunsArtifactSnapshot,
  MobileRunsDiffChange,
  MobileRunsService,
  MobileRunsSourceArtifact,
  MobileRunsSourceArtifacts,
  MobileRunsSourceChange,
  MobileRunsSourceService,
} from "./types.js";

const DIFF_STATUSES = new Set(["added", "modified", "deleted", "renamed", "untracked"]);
const SERVICE_STATES = new Set([
  "available",
  "confirmation-required",
  "expired",
  "unavailable",
  "permission-denied",
]);
const SERVICE_MODES = new Set(["embedded", "host-browser"]);
const READY_ARTIFACT_KINDS = new Set(["image", "document", "audio", "video"]);

function normalizeDiffStatus(value: unknown): MobileRunsDiffChange["status"] {
  return typeof value === "string" && DIFF_STATUSES.has(value)
    ? (value as MobileRunsDiffChange["status"])
    : "unknown";
}

function projectChanges(
  changes: readonly MobileRunsSourceChange[],
): { readonly changes: readonly MobileRunsDiffChange[]; readonly omitted: number } {
  const output: MobileRunsDiffChange[] = [];
  const seenIds = new Set<string>();
  let patchBudget = MAX_PATCH_TOTAL_BYTES;
  for (let index = 0; index < changes.length && output.length < MAX_CHANGES; index += 1) {
    const raw = changes[index]!;
    if (typeof raw.path !== "string") continue;
    const safePath = safeRelativePath(raw.path);
    const pathRedacted = safePath === null;
    const path = safePath ?? "[redacted path]";
    let id = safeId(raw.id, 128) ?? `diff-${hash(`${path}:${index}`, 16)}`;
    if (seenIds.has(id)) id = `diff-${hash(`${id}:${index}:${path}`, 16)}`;
    seenIds.add(id);
    const rawAdditions = safeCount(raw.additions, 1_000_000_000) ?? 0;
    const rawDeletions = safeCount(raw.deletions, 1_000_000_000) ?? 0;
    const additions = pathRedacted ? Math.max(1, rawAdditions) : rawAdditions;
    const deletions = rawDeletions;
    const binary = raw.binary === true;
    let patch: string | null = null;
    let truncated = raw.truncated === true;
    if (!pathRedacted && !binary && typeof raw.patch === "string") {
      const allowed = Math.min(MAX_PATCH_PER_FILE_BYTES, patchBudget);
      const bounded = cleanPatch(raw.patch, allowed);
      patch = bounded.patch;
      truncated ||= bounded.truncated || (bounded.patch?.length ?? 0) < raw.patch.length;
      patchBudget -= Math.min(Buffer.byteLength(bounded.patch ?? "", "utf8"), allowed);
    }
    output.push(Object.freeze({
      id,
      path,
      status: normalizeDiffStatus(raw.status),
      additions,
      deletions,
      binary,
      truncated,
      patch,
    }));
  }
  return Object.freeze({
    changes: Object.freeze(output),
    omitted: Math.max(0, changes.length - output.length),
  });
}

function artifactKind(raw: MobileRunsSourceArtifact): string {
  const direct = raw.kind === "image" ||
    raw.kind === "document" ||
    raw.kind === "audio" ||
    raw.kind === "video"
    ? raw.kind
    : null;
  if (direct) return direct;
  const mime = typeof raw.mimeType === "string" ? raw.mimeType.toLowerCase().trim() : "";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("video/")) return "video";
  return raw.kind === "file" || mime ? "document" : "file";
}

function failureArtifact(
  id: string,
  kind: string,
  title: string | null,
  state: "failed" | "unsupported" | "permission-denied" | "expired",
  failureCode: string,
): MobileRunsArtifact {
  return Object.freeze({
    id,
    kind: cleanRunsText(kind, 40) ?? "file",
    title: title ? cleanRunsText(title, 240) : null,
    state,
    failureCode: SAFE_FAILURE_CODE.test(failureCode) ? failureCode : "artifact_failure",
  });
}

function projectArtifacts(
  artifacts: readonly MobileRunsSourceArtifact[],
): { readonly artifacts: readonly MobileRunsArtifact[]; readonly omitted: number } {
  const output: MobileRunsArtifact[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < artifacts.length && output.length < MAX_ARTIFACTS; index += 1) {
    const raw = artifacts[index]!;
    const rawKind = artifactKind(raw);
    let id = safeId(raw.id, 128) ?? `artifact-${hash(`${rawKind}:${raw.title ?? ""}:${index}`, 16)}`;
    if (seen.has(id)) id = `artifact-${hash(`${id}:${index}`, 16)}`;
    seen.add(id);
    const title = cleanRunsText(raw.title, 240);
    const state = typeof raw.state === "string" ? raw.state : "ready";
    if (state === "expired" || state === "permission-denied" || state === "unsupported") {
      output.push(failureArtifact(
        id,
        rawKind,
        title,
        state,
        raw.failureCode ?? `artifact_${state.replace(/-/g, "_")}`,
      ));
      continue;
    }
    if (state !== "ready") {
      output.push(failureArtifact(
        id,
        rawKind,
        title,
        "failed",
        raw.failureCode ?? "artifact_unavailable",
      ));
      continue;
    }
    if (!READY_ARTIFACT_KINDS.has(rawKind)) {
      output.push(failureArtifact(id, rawKind, title, "unsupported", "artifact_kind_unsupported"));
      continue;
    }
    const mimeType = cleanRunsText(raw.mimeType, 128)?.toLowerCase() ?? null;
    if (!mimeType) {
      output.push(failureArtifact(id, rawKind, title, "unsupported", "artifact_mime_unsupported"));
      continue;
    }
    const resource = typeof raw.resource === "string" ? raw.resource.trim() : "";
    if (!/^artifact:v1:/.test(resource) || !SAFE_TOKEN.test(resource.slice("artifact:v1:".length))) {
      output.push(failureArtifact(id, rawKind, title, "permission-denied", "artifact_out_of_scope"));
      continue;
    }
    const byteLength = Math.min(safeCount(raw.byteLength, 1_000_000_000) ?? 0, 1_000_000_000);
    const ready: Record<string, unknown> = {
      id,
      kind: rawKind,
      title: title ?? "Artifact",
      mimeType,
      byteLength,
      resource,
      state: "ready",
    };
    if (rawKind === "image" || rawKind === "video") {
      const width = safeCount(raw.width, 32_768);
      const height = safeCount(raw.height, 32_768);
      if (width !== null && height !== null && width > 0 && height > 0) {
        ready.width = width;
        ready.height = height;
      }
    }
    if (rawKind === "audio" || rawKind === "video") {
      const durationMs = safeCount(raw.durationMs, 7 * 24 * 60 * 60 * 1_000);
      if (durationMs !== null) ready.durationMs = durationMs;
    }
    if (rawKind === "document" && mimeType !== "application/pdf" && typeof raw.text === "string") {
      const sanitized = sanitizeProjectionText(replaceLoneSurrogates(raw.text))
        .replace(ANSI_PATTERN, "")
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "")
        .replace(/\r\n?/g, "\n");
      const bounded = truncateBytes(sanitized, MAX_INLINE_TEXT_BYTES);
      ready.text = bounded.text;
      if (bounded.truncated) ready.textTruncated = true;
    }
    output.push(Object.freeze(ready as unknown as MobileRunsArtifact));
  }
  return Object.freeze({
    artifacts: Object.freeze(output),
    omitted: Math.max(0, artifacts.length - output.length),
  });
}

function projectServices(
  services: readonly MobileRunsSourceService[],
): { readonly services: readonly MobileRunsService[]; readonly omitted: number } {
  const output: MobileRunsService[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < services.length && output.length < MAX_SERVICES; index += 1) {
    const raw = services[index]!;
    let id = safeId(raw.id, 128) ?? `service-${hash(`${raw.label}:${index}`, 16)}`;
    if (seen.has(id)) id = `service-${hash(`${id}:${index}`, 16)}`;
    seen.add(id);
    const state = SERVICE_STATES.has(raw.state)
      ? (raw.state as MobileRunsService["state"])
      : "unavailable";
    const resource = typeof raw.resource === "string" &&
      /^service:v1:/.test(raw.resource) &&
      SAFE_TOKEN.test(raw.resource.slice("service:v1:".length))
      ? raw.resource
      : null;
    const usableState = state === "available" || state === "confirmation-required";
    const effectiveState = usableState && resource === null ? "unavailable" : state;
    const modes = [...new Set(raw.modes.filter((mode) => SERVICE_MODES.has(mode)))]
      .slice(0, 2) as MobileRunsService["modes"][number][];
    if (modes.length === 0) modes.push("host-browser");
    output.push(Object.freeze({
      id,
      label: cleanRunsText(raw.label, 200) ?? "Service",
      hostLabel: cleanRunsText(raw.hostLabel, 200) ?? "Host",
      ...(effectiveState === "available" || effectiveState === "confirmation-required"
        ? { resource: resource! }
        : {}),
      state: effectiveState,
      modes: Object.freeze(modes),
      embedSecurity:
        raw.embedSecurity === "isolated-origin" &&
        effectiveState === "confirmation-required"
          ? "isolated-origin"
          : "unavailable",
    }));
  }
  return Object.freeze({
    services: Object.freeze(output),
    omitted: Math.max(0, services.length - output.length),
  });
}

export function projectArtifactSourceData(
  data: MobileRunsSourceArtifacts,
  sessionId: string,
): MobileRunsArtifactSnapshot {
  const revision = safeCount(data.revision, Number.MAX_SAFE_INTEGER);
  const changes = projectChanges(data.changes);
  const artifacts = projectArtifacts(data.artifacts);
  const services = projectServices(data.services);
  const omitted = Object.freeze({
    changes: changes.omitted,
    artifacts: artifacts.omitted,
    services: services.omitted,
  });
  const hasTruncatedChange = changes.changes.some((change) => change.truncated);
  const hasTruncatedText = artifacts.artifacts.some(
    (artifact) =>
      artifact.state === "ready" &&
      artifact.kind === "document" &&
      artifact.textTruncated === true,
  );
  const snapshot: MobileRunsArtifactSnapshot = Object.freeze({
    sessionId,
    revision: revision !== null && revision > 0 ? revision : 1,
    workspaceLabel: cleanRunsText(data.workspaceLabel, 200) ?? "Workspace",
    changes: changes.changes,
    artifacts: artifacts.artifacts,
    services: services.services,
    truncated:
      hasTruncatedChange ||
      hasTruncatedText ||
      omitted.changes > 0 ||
      omitted.artifacts > 0 ||
      omitted.services > 0,
    omitted,
  });
  return fitArtifactSnapshot(snapshot);
}

function fitArtifactSnapshot(snapshot: MobileRunsArtifactSnapshot): MobileRunsArtifactSnapshot {
  let changes = [...snapshot.changes];
  let artifacts = [...snapshot.artifacts];
  let services = [...snapshot.services];
  let omitted = { ...snapshot.omitted };
  let truncated = snapshot.truncated;
  const current = (): MobileRunsArtifactSnapshot => ({
    ...snapshot,
    changes,
    artifacts,
    services,
    truncated:
      truncated ||
      omitted.changes > 0 ||
      omitted.artifacts > 0 ||
      omitted.services > 0,
    omitted: Object.freeze({ ...omitted }),
  });
  let value = current();
  for (let index = changes.length - 1; index >= 0 && jsonBytes(value) > MAX_PAGE_BYTES; index -= 1) {
    const change = changes[index]!;
    if (change.patch !== null) {
      const bounded = truncateBytes(change.patch, 4_096);
      changes[index] = Object.freeze({
        ...change,
        patch: bounded.text,
        truncated: true,
      });
      truncated = true;
      value = current();
    } else if (change.additions === 0 && change.deletions === 0) {
      changes[index] = Object.freeze({ ...change, additions: 1, truncated: true });
      truncated = true;
      value = current();
    }
  }
  while (jsonBytes(value) > MAX_PAGE_BYTES) {
    if (services.length > 0) {
      services = services.slice(0, -1);
      omitted = { ...omitted, services: omitted.services + 1 };
    } else if (artifacts.length > 0) {
      artifacts = artifacts.slice(0, -1);
      omitted = { ...omitted, artifacts: omitted.artifacts + 1 };
    } else if (changes.length > 0) {
      changes = changes.slice(0, -1);
      omitted = { ...omitted, changes: omitted.changes + 1 };
      truncated = true;
    } else break;
    value = current();
  }
  return Object.freeze({
    ...value,
    changes: Object.freeze(changes),
    artifacts: Object.freeze(artifacts),
    services: Object.freeze(services),
    truncated: truncated ||
      omitted.changes > 0 ||
      omitted.artifacts > 0 ||
      omitted.services > 0,
    omitted: Object.freeze({ ...omitted }),
  });
}
