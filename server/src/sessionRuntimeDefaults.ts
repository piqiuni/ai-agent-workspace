import type { ProviderId } from "./contracts.js";

/**
 * Bounded, process-local projection from a Runtime Profile to the next turn of
 * a newly created session. It is not persisted and never authorizes a write.
 */

export interface SessionRuntimeDefaults {
  provider: ProviderId;
  model: string | null;
  effort: string | null;
  permission: "default" | "readonly" | "workspace" | "full";
  mode: string | null;
  systemPrompt: string | null;
  createdAt: number;
}

const MAX_ENTRIES = 2_000;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
const defaults = new Map<string, SessionRuntimeDefaults>();

function keyOf(userId: string, hostId: string, sessionId: string): string {
  return `${userId}\0${hostId}\0${sessionId}`;
}

function prune(now = Date.now()): void {
  for (const [key, value] of defaults) {
    if (now - value.createdAt > MAX_AGE_MS) defaults.delete(key);
  }
  while (defaults.size > MAX_ENTRIES) {
    const oldest = defaults.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    defaults.delete(oldest);
  }
}

export function rememberSessionRuntimeDefaults(
  userId: string,
  hostId: string,
  sessionId: string,
  value: Omit<SessionRuntimeDefaults, "createdAt">,
): void {
  prune();
  defaults.set(keyOf(userId, hostId, sessionId), {
    ...value,
    createdAt: Date.now(),
  });
}

export function sessionRuntimeDefaults(
  userId: string,
  hostId: string,
  sessionId: string,
): SessionRuntimeDefaults | null {
  prune();
  return defaults.get(keyOf(userId, hostId, sessionId)) ?? null;
}

export function clearSessionRuntimeDefaults(
  userId: string,
  hostId: string,
  sessionId: string,
): void {
  defaults.delete(keyOf(userId, hostId, sessionId));
}
