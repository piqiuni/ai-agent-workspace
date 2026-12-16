/**
 * Raw rollout records are useful for provider-specific UI affordances, but a
 * single tool output can be several megabytes. Keep a bounded projection so a
 * transcript snapshot cannot turn into an unbounded browser payload.
 */
export const TRANSCRIPT_RAW_BUDGET = 24 * 1024;

const RAW_STRING_LIMIT = 8 * 1024;
const RAW_ARRAY_LIMIT = 48;
const RAW_OBJECT_LIMIT = 64;
const RAW_DEPTH_LIMIT = 6;

interface RawBudget {
  remaining: number;
}

function boundedString(value: string, budget: RawBudget): string {
  const keep = Math.min(value.length, RAW_STRING_LIMIT, budget.remaining);
  budget.remaining -= keep;
  if (keep >= value.length) return value;
  const omitted = value.length - keep;
  return `${value.slice(0, keep)}\n[truncated ${omitted} chars]`;
}

function boundedValue(value: unknown, budget: RawBudget, depth = 0): unknown {
  if (budget.remaining <= 0 || depth > RAW_DEPTH_LIMIT) return null;
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") return boundedString(value, budget);
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const entry of value.slice(0, RAW_ARRAY_LIMIT)) {
      if (budget.remaining <= 0) break;
      out.push(boundedValue(entry, budget, depth + 1));
    }
    return out;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>).slice(
      0,
      RAW_OBJECT_LIMIT,
    )) {
      if (budget.remaining <= 0) break;
      budget.remaining = Math.max(0, budget.remaining - key.length);
      out[key] = boundedValue(entry, budget, depth + 1);
    }
    return out;
  }
  return null;
}

export function boundTranscriptRaw(raw: unknown): unknown {
  return boundedValue(raw, { remaining: TRANSCRIPT_RAW_BUDGET });
}
