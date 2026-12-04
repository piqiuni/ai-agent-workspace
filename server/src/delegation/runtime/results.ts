import { redactAbsolutePaths } from "../../probe.js";

export const RUNTIME_RESULT_SUMMARY_LIMIT = 16_000;
export const RUNTIME_RESULT_ERROR_LIMIT = 2_000;
export const RUNTIME_RESULT_FILES_LIMIT = 512;
export const RUNTIME_RESULT_ARTIFACT_LIMIT = 32;
export const RUNTIME_RESULT_SERIALIZED_LIMIT = 256 * 1024;
const RUNTIME_RESULT_FILE_TEXT_LIMIT = 16_000;
const RUNTIME_RESULT_ARTIFACT_TEXT_LIMIT = 2_000;
const RUNTIME_RESULT_SCAN_MULTIPLIER = 4;

/**
 * The persisted result is deliberately smaller than a Provider response. It
 * carries display-safe summary text, repo-relative changed files and opaque
 * artifact identifiers, never a raw transcript, stdout, environment or path.
 */
export interface DelegationRuntimeResult {
  summary: string | null;
  changedFiles: string[];
  artifactRefs: string[];
  errorCode: string | null;
  error: string | null;
  collectedAt: number;
}

export interface ProviderAdapterResult {
  summary?: string | null;
  changedFiles?: string[];
  artifactRefs?: string[];
  errorCode?: string | null;
  error?: string | null;
}

function truncateUtf16(value: string, limit: number): string {
  if (value.length <= limit) return value;
  let end = limit;
  const last = end > 0 ? value.charCodeAt(end - 1) : 0;
  const next = end < value.length ? value.charCodeAt(end) : 0;
  if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    end -= 1;
  }
  return value.slice(0, end);
}

export function redactRuntimeSecrets(value: string): string {
  return value
    .replace(/\bBearer\s+\S+/gi, "Bearer <redacted>")
    .replace(
      /([\"']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|password|secret)[\"']?\s*[:=]\s*[\"']?)[^\"'\s,&;]+/gi,
      "$1<redacted>",
    )
    .replace(
      /([?&](?:access_token|refresh_token|token|api_key|key|secret|password)=)[^&#\s]*/gi,
      "$1<redacted>",
    )
    .replace(/\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}\b/g, "<redacted>")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "<redacted>")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "<redacted>")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "<redacted>")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "<redacted>");
}

export function boundedText(value: string | null | undefined, limit: number): string | null {
  if (typeof value !== "string") return null;
  const redacted = redactRuntimeSecrets(redactAbsolutePaths(value.trim()) ?? "");
  const bounded = truncateUtf16(redacted, limit);
  return bounded || null;
}

export function boundedErrorCode(value: string | null | undefined): string | null {
  return typeof value === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(value)
    ? value
    : null;
}

function repoRelativeFile(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 1_024) return null;
  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    return null;
  }
  if (trimmed.split(/[\\/]/).includes("..")) return null;
  return trimmed;
}

export function boundRuntimeResult(
  input: ProviderAdapterResult,
  now = Date.now(),
): DelegationRuntimeResult {
  const changedFiles: string[] = [];
  let changedFileTextLength = 0;
  if (Array.isArray(input.changedFiles)) {
    const scanLimit = Math.min(
      input.changedFiles.length,
      RUNTIME_RESULT_FILES_LIMIT * RUNTIME_RESULT_SCAN_MULTIPLIER,
    );
    for (
      let index = 0;
      index < scanLimit && changedFiles.length < RUNTIME_RESULT_FILES_LIMIT;
      index += 1
    ) {
      const entry: unknown = input.changedFiles[index];
      if (typeof entry !== "string") continue;
      const file = repoRelativeFile(entry);
      if (
        file === null
        || changedFileTextLength + file.length > RUNTIME_RESULT_FILE_TEXT_LIMIT
      ) continue;
      changedFiles.push(file);
      changedFileTextLength += file.length;
    }
  }

  const artifactRefs: string[] = [];
  let artifactTextLength = 0;
  if (Array.isArray(input.artifactRefs)) {
    const scanLimit = Math.min(
      input.artifactRefs.length,
      RUNTIME_RESULT_ARTIFACT_LIMIT * RUNTIME_RESULT_SCAN_MULTIPLIER,
    );
    for (
      let index = 0;
      index < scanLimit && artifactRefs.length < RUNTIME_RESULT_ARTIFACT_LIMIT;
      index += 1
    ) {
      const entry: unknown = input.artifactRefs[index];
      if (typeof entry !== "string" || entry.length > 200) continue;
      const artifactRef = entry.trim();
      if (
        !/^[A-Za-z0-9._:@-]{1,200}$/.test(artifactRef)
        || artifactTextLength + artifactRef.length > RUNTIME_RESULT_ARTIFACT_TEXT_LIMIT
      ) continue;
      artifactRefs.push(artifactRef);
      artifactTextLength += artifactRef.length;
    }
  }

  const result: DelegationRuntimeResult = {
    summary: boundedText(input.summary, RUNTIME_RESULT_SUMMARY_LIMIT),
    changedFiles,
    artifactRefs,
    errorCode: boundedErrorCode(input.errorCode),
    error: boundedText(input.error, RUNTIME_RESULT_ERROR_LIMIT),
    collectedAt: now,
  };
  if (Buffer.byteLength(JSON.stringify(result), "utf8") <= RUNTIME_RESULT_SERIALIZED_LIMIT) {
    return result;
  }

  // The component bounds above normally guarantee this; retain a final guard
  // at the persistence boundary if a future field changes those assumptions.
  result.changedFiles = [];
  result.artifactRefs = [];
  result.summary = truncateUtf16(result.summary ?? "", 8_000) || null;
  result.error = truncateUtf16(result.error ?? "", 1_000) || null;
  return result;
}
