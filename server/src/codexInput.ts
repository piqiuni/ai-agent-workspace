import { randomUUID } from "node:crypto";
import { db, type HostRow } from "./db.js";
import { RpcError } from "./rpc/transport.js";

type Channel = "structured" | "pty";
type State = "ready" | "reserved" | "dispatching" | "switching" | "outcome_unknown";
export type CodexInputPermission =
  | "unknown"
  | "default"
  | "readonly"
  | "workspace"
  | "full";
type Row = {
  channel: Channel;
  state: State;
  operation_id: string | null;
  owner_epoch: number;
  permission_mode: CodexInputPermission;
};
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
  SELECT channel, state, operation_id, owner_epoch, permission_mode FROM codex_input_ownership
  WHERE user_id = ? AND host_id = ? AND thread_id = ?
`);
const register = db.prepare(`
  INSERT OR IGNORE INTO codex_input_ownership (user_id, host_id, thread_id, permission_mode)
  SELECT user_id, id, ?, ? FROM hosts WHERE user_id = ? AND id = ?
`);
const updatePermission = db.prepare(`
  UPDATE codex_input_ownership SET permission_mode = ?
  WHERE user_id = ? AND host_id = ? AND thread_id = ?
`);
const listManagedThreads = db.prepare(`
  SELECT thread_id FROM codex_input_ownership
  WHERE user_id = ? AND host_id = ?
  ORDER BY rowid DESC
  LIMIT ?
`);
const reserve = db.prepare(`
  UPDATE codex_input_ownership SET state = 'reserved', operation_id = ?
  WHERE user_id = ? AND host_id = ? AND thread_id = ? AND channel = ?
    AND state = 'ready' AND owner_epoch = ?
`);
const dispatching = db.prepare(`
  UPDATE codex_input_ownership SET state = 'dispatching'
  WHERE user_id = ? AND host_id = ? AND thread_id = ? AND state = 'reserved' AND operation_id = ?
`);
const returnToReservation = db.prepare(`
  UPDATE codex_input_ownership SET state = 'reserved'
  WHERE user_id = ? AND host_id = ? AND thread_id = ? AND state = 'dispatching' AND operation_id = ?
`);
const settle = db.prepare(`
  UPDATE codex_input_ownership SET state = 'ready', operation_id = NULL
  WHERE user_id = ? AND host_id = ? AND thread_id = ?
    AND state IN ('reserved', 'dispatching') AND operation_id = ?
`);
const markUnknown = db.prepare(`
  UPDATE codex_input_ownership SET state = 'outcome_unknown'
  WHERE user_id = ? AND host_id = ? AND thread_id = ? AND state = 'dispatching' AND operation_id = ?
`);
const beginHandoff = db.prepare(`
  UPDATE codex_input_ownership SET state = 'switching'
  WHERE user_id = ? AND host_id = ? AND thread_id = ? AND channel = ?
    AND state = 'ready' AND owner_epoch = ?
`);
const cancelHandoff = db.prepare(`
  UPDATE codex_input_ownership SET state = 'ready'
  WHERE user_id = ? AND host_id = ? AND thread_id = ? AND state = 'switching'
`);
const transfer = db.prepare(`
  UPDATE codex_input_ownership SET channel = ?, state = 'ready', owner_epoch = owner_epoch + 1
  WHERE user_id = ? AND host_id = ? AND thread_id = ? AND channel = ? AND state = 'switching'
`);
const revalidateOwner = db.prepare(`
  UPDATE codex_input_ownership SET state = 'switching'
  WHERE user_id = ? AND host_id = ? AND thread_id = ? AND channel = ?
    AND state = 'ready' AND owner_epoch = ?
`);
const finishOwnerRevalidation = db.prepare(`
  UPDATE codex_input_ownership SET state = 'ready', owner_epoch = owner_epoch + 1
  WHERE user_id = ? AND host_id = ? AND thread_id = ? AND channel = ? AND state = 'switching'
`);

const scope = (host: Host, threadId: string) => [host.userId, host.id, threadId] as const;
const rowFor = (host: Host, threadId: string) => lookup.get(...scope(host, threadId)) as Row | undefined;

export function recoverAbandonedCodexInputOperations(): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(`
      UPDATE codex_input_ownership
      SET state = 'outcome_unknown'
      WHERE state = 'dispatching'
    `).run();
    db.prepare(`
      UPDATE codex_input_ownership
      SET state = 'ready', operation_id = NULL
      WHERE state = 'reserved' OR (state = 'switching' AND operation_id IS NULL)
    `).run();
    db.prepare(`
      UPDATE codex_input_ownership
      SET state = 'outcome_unknown'
      WHERE state = 'switching' AND operation_id IS NOT NULL
    `).run();
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

recoverAbandonedCodexInputOperations();

export function registerManagedCodexInput(
  host: Host,
  threadId: string,
  permission?: CodexInputPermission,
): void {
  register.run(threadId, permission ?? "unknown", host.userId, host.id);
  if (permission && permission !== "unknown") {
    updatePermission.run(permission, host.userId, host.id, threadId);
  }
}

export function listManagedCodexThreadIds(host: Host, limit = 32): string[] {
  const boundedLimit = Math.min(Math.max(Number.isSafeInteger(limit) ? limit : 32, 1), 100);
  return (listManagedThreads.all(host.userId, host.id, boundedLimit) as Array<{ thread_id: string }>)
    .map((row) => row.thread_id);
}

export function setCodexInputPermission(
  host: Host,
  threadId: string,
  permission: CodexInputPermission,
): boolean {
  if (permission === "unknown") return false;
  return Number(updatePermission.run(permission, host.userId, host.id, threadId).changes) > 0;
}

export function codexInputPermission(
  host: Host,
  threadId: string,
): CodexInputPermission | null {
  return rowFor(host, threadId)?.permission_mode ?? null;
}

export function codexInputStatus(host: Host, threadId: string) {
  const row = rowFor(host, threadId);
  if (!row) return { managed: false, channel: null, state: "unmanaged" } as const;
  return {
    managed: true,
    channel: row.channel,
    state: row.state === "outcome_unknown"
      ? "outcome_unknown"
      : row.state === "ready"
        ? "ready"
        : "busy",
    ...((row.state === "outcome_unknown" || row.state === "switching") && row.operation_id
      ? { operationId: row.operation_id }
      : {}),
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
  const row = assertOwner(host, threadId, "structured");
  if (row?.state === "switching") throw conflict("Session input control is changing");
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
  if (row.state === "outcome_unknown" && row.operation_id) throw unknown(row.operation_id);
  if (row.state !== "ready") throw conflict("Session input control is busy");
  const id = randomUUID();
  if (!reserve.run(id, ...scope(host, threadId), channel, row.owner_epoch).changes) {
    throw conflict("Session input control changed");
  }
  try {
    const result = await run(async (operation) => {
      if (!dispatching.run(...scope(host, threadId), id).changes) {
        throw conflict("Session input control changed");
      }
      try {
        const value = await operation();
        returnToReservation.run(...scope(host, threadId), id);
        return value;
      } catch (error) {
        // Only a Provider JSON-RPC error is a definite rejection. A lost
        // response can follow a successful write, so retain the fence on disk.
        if (error instanceof RpcError && error.code !== null) {
          returnToReservation.run(...scope(host, threadId), id);
          throw error;
        }
        markUnknown.run(...scope(host, threadId), id);
        throw unknown(id);
      }
    }, true);
    settle.run(...scope(host, threadId), id);
    return result;
  } catch (error) {
    if (!(error instanceof InputWriteError && error.code === "operation_outcome_unknown")) {
      settle.run(...scope(host, threadId), id);
    }
    throw error;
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

export async function revalidateCodexInputOwner(
  host: Host,
  threadId: string,
  channel: Channel,
  connection: CodexHandoffConnection,
): Promise<void> {
  const row = assertOwner(host, threadId, channel);
  if (!row) throw conflict("Only Gateway-managed Codex sessions can resume input control");
  if (row.state === "outcome_unknown" && row.operation_id) throw unknown(row.operation_id);
  if (row.state !== "ready") throw conflict("Session input control is busy");
  if (!revalidateOwner.run(...scope(host, threadId), channel, row.owner_epoch).changes) {
    throw conflict("Session input control changed");
  }
  try {
    const state = await inspectCodexHandoffState(connection, threadId);
    if (state.activeTurn || state.pendingApprovals || state.queuedInput) {
      throw conflict("Cannot resume input control while work or approval is pending");
    }
    if (!finishOwnerRevalidation.run(...scope(host, threadId), channel).changes) {
      throw conflict("Session input control changed");
    }
  } catch (error) {
    cancelHandoff.run(...scope(host, threadId));
    throw error;
  }
}

export async function reconcileUnknownCodexInput(
  host: Host,
  threadId: string,
  operationId: string,
  userConfirmed: boolean,
  connection: CodexHandoffConnection,
): Promise<void> {
  if (!userConfirmed) throw conflict("Explicit confirmation is required to reconcile this input");
  if (!operationId || operationId.length > 100) throw conflict("A valid operation ID is required");
  const lock = db.prepare(`
    UPDATE codex_input_ownership SET state = 'switching'
    WHERE user_id = ? AND host_id = ? AND thread_id = ?
      AND state = 'outcome_unknown' AND operation_id = ?
  `);
  if (!lock.run(...scope(host, threadId), operationId).changes) {
    throw conflict("Unknown input operation changed; refresh its status before reconciling");
  }
  try {
    const state = await inspectCodexHandoffState(connection, threadId);
    if (state.activeTurn || state.pendingApprovals || state.queuedInput) {
      throw conflict("Codex still has active work, an approval, or queued input");
    }
    const resolved = db.prepare(`
      UPDATE codex_input_ownership
      SET state = 'ready', operation_id = NULL, owner_epoch = owner_epoch + 1
      WHERE user_id = ? AND host_id = ? AND thread_id = ?
        AND state = 'switching' AND operation_id = ?
    `).run(...scope(host, threadId), operationId);
    if (!resolved.changes) throw conflict("Input reconciliation lost its ownership lock");
  } catch (error) {
    db.prepare(`
      UPDATE codex_input_ownership SET state = 'outcome_unknown'
      WHERE user_id = ? AND host_id = ? AND thread_id = ?
        AND state = 'switching' AND operation_id = ?
    `).run(...scope(host, threadId), operationId);
    throw error;
  }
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
  if (row.state === "outcome_unknown" && row.operation_id) throw unknown(row.operation_id);
  if (row.state !== "ready") throw conflict("Session input control is busy");
  if (!beginHandoff.run(...scope(host, threadId), from, row.owner_epoch).changes) {
    throw conflict("Session input control changed");
  }
  try {
    const { activeTurn, pendingApprovals, queuedInput } = await inspectCodexHandoffState(connection, threadId);
    if (activeTurn !== false || pendingApprovals !== false || queuedInput !== false) {
      throw conflict("Cannot transfer control while work or approval is pending");
    }
    if (!transfer.run(to, ...scope(host, threadId), from).changes) {
      throw conflict("Session input control changed");
    }
  } catch (error) {
    cancelHandoff.run(...scope(host, threadId));
    throw error;
  }
}
