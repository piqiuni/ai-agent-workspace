export type CodexProjectionStreamInput =
  | {
      event: "item";
      data: {
        turnId: string;
        item: Record<string, unknown>;
        phase: "started" | "completed";
      };
    }
  | {
      event: "turn";
      data: { turnId: string; status: string; started: boolean };
    };

const TURN_LIFECYCLE_METHODS = new Set([
  "turn/started",
  "turn/completed",
  "turn/failed",
  "turn/interrupted",
  "turn/canceled",
]);

/**
 * Normalizes the Codex app-server notification shapes used by the shared
 * session projection. Unrelated turn/item notifications stay legacy events.
 */
export function codexProjectionStreamInput(
  method: string,
  params: Record<string, unknown>,
): CodexProjectionStreamInput | null {
  if (method === "item/started" || method === "item/completed") {
    const item = params.item;
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    return {
      event: "item",
      data: {
        turnId: String(params.turnId ?? ""),
        item: item as Record<string, unknown>,
        phase: method === "item/started" ? "started" : "completed",
      },
    };
  }
  if (!TURN_LIFECYCLE_METHODS.has(method)) return null;
  const turn =
    params.turn && typeof params.turn === "object" && !Array.isArray(params.turn)
      ? params.turn as Record<string, unknown>
      : null;
  const providerStatus =
    typeof turn?.status === "string" && turn.status.trim()
      ? turn.status
      : null;
  return {
    event: "turn",
    data: {
      turnId: String(turn?.id ?? params.turnId ?? ""),
      status: method === "turn/started"
        ? "started"
        : method === "turn/completed"
          ? (providerStatus ?? "completed")
          : method.slice("turn/".length),
      started: method === "turn/started",
    },
  };
}
