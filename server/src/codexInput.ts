import { randomUUID } from "node:crypto";
import { db, type HostRow } from "./db.js";
import { RpcError } from "./rpc/transport.js";

type Channel = "structured" | "pty";
type Row = { channel: Channel; unresolved_operation: string | null };
type Host = Pick<HostRow, "userId" | "id">;

export interface CodexHandoffConnection {
  request<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
  listPendingRequests(): Array<{ params: Record<string, unknown> }>;
}

export class InputWriteError extends Error {
  constructor(
    readonly code: "conflict" | "operation_outcome_unknown",
    message: string,
    readonly operationId?: string,
  ) {
    super(message);
  }
}

const lookup = db.prepare(`
  SELECT channel, unresolved_operation FROM codex_input_ownership
  WHERE user_id = ? AND host_id = ? AND thread_id = ?
`);
const register = db.prepare(`
  INSERT OR IGNORE INTO codex_input_ownership (user_id, host_id, thread_id)
  SELECT user_id, id, ? FROM hosts WHERE user_id = ? AND id = ?
`);
const reserve = db.prepare(`
  UPDATE codex_input_ownership SET unresolved_operation = ?
  WHERE user_id = ? AND host_id = ? AND thread_id = ? AND channel = ? AND unresolved_operation IS NULL
`);
const settle = db.prepare(`
  UPDATE codex_input_ownership SET unresolved_operation = NULL
  WHERE user_id = ? AND host_id = ? AND thread_id = ? AND unresolved_operation = ?
`);
const transfer = db.prepare(`
  UPDATE codex_input_ownership SET channel = ?
  WHERE user_id = ? AND host_id = ? AND thread_id = ? AND channel = ? AND unresolved_operation IS NULL
`);

const keyFor = (host: Host, threadId: string) => JSON.stringify([host.userId, host.id, threadId]);
const scope = (host: Host, threadId: string) => [host.userId, host.id, threadId] as const;
const rowFor = (host: Host, threadId: string) => lookup.get(...scope(host, threadId)) as Row | undefined;
const locks = new Map<string, "write" | "handoff">();

export function registerManagedCodexInput(host: Host, threadId: string): void {
  register.run(threadId, host.userId, host.id);
}

export function codexInputStatus(host: Host, threadId: string) {
  const row = rowFor(host, threadId);
  if (!row) return { managed: false, channel: null, state: "unmanaged" } as const;
  const busy = locks.has(keyFor(host, threadId));
  return {
    managed: true,
    channel: row.channel,
    state: busy ? "busy" : row.unresolved_operation ? "outcome_unknown" : "ready",
    ...(row.unresolved_operation && !busy ? { operationId: row.unresolved_operation } : {}),
  } as const;
}

const conflict = (message: string) => new InputWriteError("conflict", message);
const unknown = (id: string) => new InputWriteError(
  "operation_outcome_unknown", "The previous Codex input may have reached the Provider; it was not replayed", id,
);

function assertOwner(host: Host, threadId: string, channel: Channel): Row | undefined {
  const row = rowFor(host, threadId);
  if (row && row.channel !== channel) throw conflict("Another channel has input control of this session");
  if (!row && channel === "pty") throw conflict("Only Gateway-managed Codex sessions can use terminal input control");
  return row;
}

export function assertStructuredApprovalOwner(host: Host, threadId: string): void {
  assertOwner(host, threadId, "structured");
  if (locks.get(keyFor(host, threadId)) === "handoff") throw conflict("Session input control is changing");
}

type Dispatch = <T>(operation: () => Promise<T>) => Promise<T>;

export async function withCodexInput<T>(
  host: Host,
  threadId: string,
  channel: Channel,
  run: (dispatch: Dispatch, managed: boolean) => Promise<T>,
): Promise<T> {
  const row = assertOwner(host, threadId, channel);
  if (!row) return run((operation) => operation(), false);
  const key = keyFor(host, threadId);
  if (locks.has(key)) throw conflict("Session input control is busy");
  if (row.unresolved_operation) throw unknown(row.unresolved_operation);
  locks.set(key, "write");
  try {
    return await run(async (operation) => {
      const id = randomUUID();
      if (!reserve.run(id, ...scope(host, threadId), channel).changes) {
        throw conflict("Session input control changed");
      }
      try {
        const result = await operation();
        settle.run(...scope(host, threadId), id);
        return result;
      } catch (error) {
        // Only a Provider JSON-RPC error is a definite rejection. A lost
        // response can follow a successful write, so retain the fence on disk.
        if (error instanceof RpcError && error.code !== null) {
          settle.run(...scope(host, threadId), id);
          throw error;
        }
        throw unknown(id);
      }
    }, true);
  } finally {
    locks.delete(key);
  }
}

export interface CodexHandoffState {
  activeTurn: boolean;
  pendingApprovals: boolean;
  queuedInput: boolean;
}

export async function inspectCodexHandoffState(
  connection: CodexHandoffConnection,
  threadId: string,
): Promise<CodexHandoffState> {
  const read = await connection.request<{ thread?: unknown }>("thread/read", { threadId }, 20_000);
  if (!read.thread || typeof read.thread !== "object") {
    throw new Error("Codex did not return thread state");
  }
  const thread = read.thread as Record<string, unknown>;
  if (thread.id !== threadId || !thread.status || typeof thread.status !== "object") {
    throw new Error("Codex returned invalid thread state");
  }
  const status = thread.status as Record<string, unknown>;
  const active = status.type === "active";
  if (!active && status.type !== "idle") {
    throw new Error("Codex thread is not loaded or has an unknown status");
  }
  if (active && !Array.isArray(status.activeFlags)) {
    throw new Error("Codex did not return active thread flags");
  }
  const flags = Array.isArray(status.activeFlags) ? status.activeFlags : [];

  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  let queuedInput = false;
  for (let page = 0; page < 100; page += 1) {
    const result = await connection.request<{
      data?: unknown;
      nextCursor?: unknown;
    }>("thread/queue/list", { threadId, limit: 100, ...(cursor ? { cursor } : {}) }, 20_000);
    if (!Array.isArray(result.data)) throw new Error("Codex did not return queued input state");
    if (result.data.length > 0) {
      queuedInput = true;
      break;
    }
    if (result.nextCursor === null) break;
    if (typeof result.nextCursor !== "string" || !result.nextCursor) {
      throw new Error("Codex returned an invalid queue cursor");
    }
    if (seenCursors.has(result.nextCursor)) throw new Error("Codex repeated a queue cursor");
    seenCursors.add(result.nextCursor);
    cursor = result.nextCursor;
    if (page === 99) throw new Error("Codex queue exceeds the inspection page limit");
  }

  const pendingRequests = connection.listPendingRequests();
  return {
    activeTurn: active,
    pendingApprovals: flags.includes("waitingOnApproval")
      || flags.includes("waitingOnUserInput")
      || pendingRequests.some((request) => request.params.threadId === threadId),
    queuedInput,
  };
}

// Called only by the trusted terminal runtime, after fencing terminal input
// during inspection. There is intentionally no public channel setter.
export async function handoffCodexInput(
  host: Host,
  threadId: string,
  from: Channel,
  to: Channel,
  connection: CodexHandoffConnection,
): Promise<void> {
  const row = assertOwner(host, threadId, from);
  if (!row) throw conflict("Only Gateway-managed Codex sessions can transfer input control");
  if (from === to) throw conflict("Session input is already on this channel");
  const key = keyFor(host, threadId);
  if (locks.has(key)) throw conflict("Session input control is busy");
  if (row.unresolved_operation) throw unknown(row.unresolved_operation);
  locks.set(key, "handoff");
  try {
    const { activeTurn, pendingApprovals, queuedInput } = await inspectCodexHandoffState(connection, threadId);
    if (activeTurn !== false || pendingApprovals !== false || queuedInput !== false) {
      throw conflict("Cannot transfer control while work or approval is pending");
    }
    if (!transfer.run(to, ...scope(host, threadId), from).changes) throw conflict("Session input control changed");
  } finally {
    locks.delete(key);
  }
}
