/**
 * Codex can inject harness context (AGENTS.md, environment) as a `role=user`
 * response item. Only structured provenance metadata may classify such an item;
 * message text is never inspected.
 *
 * The classifier fails open: missing, unknown or mixed metadata keeps the item.
 * It never hides real `user.text`, an explicit `user` provenance or assistant
 * output, even if harness provenance is present alongside them.
 */
const HARNESS_PROVENANCES = new Set([
  "agents_md",
  "harness",
  "environment",
  "environment_context",
]);
const HARNESS_KIND_PREFIXES = ["agents_md.", "environments.", "harness."];

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isUserItem(record: Record<string, unknown>): boolean {
  const role = typeof record.role === "string" ? record.role.toLowerCase() : "";
  if (role) return role === "user";
  return String(record.type ?? "").toLowerCase() === "usermessage";
}

function provenanceType(entry: unknown): string {
  const record = recordOf(entry);
  if (!record) return "";
  const provenance = record.provenance;
  if (typeof provenance === "string") return provenance.toLowerCase();
  return String(recordOf(provenance)?.type ?? "").toLowerCase();
}

export function isHarnessContextItem(raw: unknown): boolean {
  const record = recordOf(raw);
  if (!record || !isUserItem(record)) return false;
  const metadata = recordOf(record.internal_chat_message_metadata_passthrough);
  if (!metadata) return false;

  const kinds = Array.isArray(metadata.content_item_kinds)
    ? metadata.content_item_kinds.map((kind) => String(kind).toLowerCase())
    : [];
  const provenances = Array.isArray(metadata.content_item_metadata)
    ? metadata.content_item_metadata.map(provenanceType).filter(Boolean)
    : [];

  if (kinds.some((kind) => kind.startsWith("user.")) || provenances.includes("user")) {
    return false;
  }
  return (
    provenances.some((provenance) => HARNESS_PROVENANCES.has(provenance)) ||
    kinds.some((kind) => HARNESS_KIND_PREFIXES.some((prefix) => kind.startsWith(prefix)))
  );
}

/** Keep every item unless structured metadata proves it is harness context. */
export function withoutHarnessContext(items: unknown[]): unknown[] {
  return items.filter((item) => !isHarnessContextItem(item));
}
