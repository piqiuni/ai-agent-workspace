import type {
  AgentAuditEntry,
  AgentRunRepository,
  AgentRunSnapshot,
} from "./types.js";

function freezeRecursive<T>(value: T, seen: WeakSet<object>): T {
  if (!value || typeof value !== "object") return value;
  if (seen.has(value as object)) return value;
  seen.add(value as object);
  if (Array.isArray(value)) {
    for (const item of value) freezeRecursive(item, seen);
  } else {
    for (const child of Object.values(value as Record<string, unknown>)) {
      freezeRecursive(child, seen);
    }
  }
  return Object.freeze(value);
}

export function deepFreeze<T>(value: T): T {
  return freezeRecursive(value, new WeakSet<object>());
}

export function cloneFrozen<T>(value: T): T {
  return deepFreeze(structuredClone(value));
}

/**
 * Deterministic in-memory repository for contract tests and injected local
 * flows. It is intentionally not advertised as durable production storage.
 */
export class InMemoryAgentRunRepository implements AgentRunRepository {
  private readonly runs = new Map<string, AgentRunSnapshot>();
  private readonly audits = new Map<string, AgentAuditEntry[]>();
  private readonly history = new Map<string, AgentRunSnapshot[]>();

  private key(userId: string, runId: string): string {
    return `${userId}\u0000${runId}`;
  }

  create(snapshot: AgentRunSnapshot): boolean {
    const key = this.key(snapshot.userId, snapshot.id);
    if (this.runs.has(key)) return false;
    const copy = cloneFrozen(snapshot);
    this.runs.set(key, copy);
    this.history.set(key, [copy]);
    return true;
  }

  get(userId: string, runId: string): AgentRunSnapshot | null {
    return this.runs.get(this.key(userId, runId)) ?? null;
  }

  replace(expectedRevision: number, snapshot: AgentRunSnapshot): boolean {
    const key = this.key(snapshot.userId, snapshot.id);
    const current = this.runs.get(key);
    if (!current || current.revision !== expectedRevision || snapshot.revision !== expectedRevision + 1) {
      return false;
    }
    const copy = cloneFrozen(snapshot);
    this.runs.set(key, copy);
    this.history.get(key)?.push(copy);
    return true;
  }

  appendAudit(entry: AgentAuditEntry): void {
    const key = this.key(entry.userId, entry.runId);
    const list = this.audits.get(key) ?? [];
    list.push(deepFreeze({ ...entry }));
    this.audits.set(key, list);
  }

  listAudit(userId: string, runId: string): readonly AgentAuditEntry[] {
    return Object.freeze([...(this.audits.get(this.key(userId, runId)) ?? [])]);
  }

  listRevisionsForTests(userId: string, runId: string): readonly AgentRunSnapshot[] {
    return Object.freeze([...(this.history.get(this.key(userId, runId)) ?? [])]);
  }
}
