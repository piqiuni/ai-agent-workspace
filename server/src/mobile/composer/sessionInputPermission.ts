import type { HostRow } from "../../db.js";
import {
  codexInputPermission,
  setCodexInputPermission,
  type CodexInputPermission,
} from "../../codexInput.js";

const KNOWN_PERMISSIONS = new Set<CodexInputPermission>([
  "default",
  "readonly",
  "workspace",
  "full",
]);

export function effectiveCodexInputPermission(input: {
  host: HostRow;
  threadId: string;
  requested: unknown;
  runtimeDefault?: string | null;
}): string {
  const requested = typeof input.requested === "string" ? input.requested : null;
  const persisted = codexInputPermission(input.host, input.threadId);
  if (requested && KNOWN_PERMISSIONS.has(requested as CodexInputPermission)) {
    setCodexInputPermission(input.host, input.threadId, requested as CodexInputPermission);
  }
  return requested
    ?? (persisted && persisted !== "unknown" ? persisted : null)
    ?? input.runtimeDefault
    ?? "default";
}
