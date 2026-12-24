import { createHash } from "node:crypto";

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const child = (value as Record<string, unknown>)[key];
      if (child !== undefined) result[key] = canonicalValue(child);
    }
    return result;
  }
  return value;
}

export function stableDigest(value: unknown): string {
  const serialized = JSON.stringify(canonicalValue(value));
  if (serialized === undefined) throw new TypeError("digest_value_not_serializable");
  return createHash("sha256").update(serialized, "utf8").digest("hex");
}

const MAX_OUTPUT_BEFORE_REDACTION_FACTOR = 8;

/**
 * Tool output is untrusted external data. This firewall removes common secret
 * and absolute-path forms before the text may re-enter model context or UI.
 * It is deliberately conservative and never used as a permission boundary.
 */
export function sanitizeToolOutput(raw: string, maxChars: number): string {
  if (!Number.isSafeInteger(maxChars) || maxChars < 1) {
    throw new RangeError("maxChars must be a positive integer");
  }
  const input = String(raw)
    .slice(0, Math.min(raw.length, maxChars * MAX_OUTPUT_BEFORE_REDACTION_FACTOR + 4096))
    .replace(/\u0000/g, "");
  const redacted = input
    .replace(
      /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/gu,
      "[redacted-secret-block]",
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer [redacted]")
    .replace(/\b((?:set-)?cookie[ \t]*:[ \t]*)[^\r\n]*/giu, "$1[redacted]")
    .replace(
      /((?:authorization|api[_-]?key|x-api-key|access[_-]?token|refresh[_-]?token|password|secret|cookie)\s*[:=]\s*)[^\s"'`,;]+/giu,
      "$1[redacted]",
    )
    .replace(/\b(?:sk|ghp|gho|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/gu, "[redacted-token]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/gu, "[redacted-token]")
    .replace(/file:\/\/\/[^\s"'<>]+/giu, "[local-path]")
    .replace(/\\\\[^\s"'<>|]+/gu, "[local-path]")
    .replace(/[A-Za-z]:\\[^\s"'<>|]+/gu, "[local-path]")
    .replace(/[A-Za-z]:\/[^\s"'<>|]+/gu, "[local-path]")
    .replace(/(?:^|[\s("'`])(\/(?:Users|home|root|mnt|var|etc|tmp|opt|usr|private)\/[^\s"'<>|]+)/gu, (match, path: string) =>
      match.slice(0, match.indexOf(path)) + "[local-path]",
    )
    .replace(/(?:^|[\s("'`])(~(?:\\|\/)[^\s"'<>|]+)/gu, (match, path: string) =>
      match.slice(0, match.indexOf(path)) + "[local-path]",
    );
  if (redacted.length <= maxChars) return redacted;
  const marker = "\n...[truncated]";
  return `${redacted.slice(0, Math.max(0, maxChars - marker.length))}${marker}`;
}

export function normalizeApprovalDecision(
  decidedAt: number,
  expiresAt: number,
): "valid" | "expired" {
  return Number.isFinite(decidedAt) && decidedAt >= 0 && decidedAt <= expiresAt
    ? "valid"
    : "expired";
}
