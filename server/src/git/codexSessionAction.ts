import { InputWriteError, withCodexInput } from "../codexInput.js";
import type { HostRow } from "../db.js";
import { connectionFor } from "../hub.js";
import {
  hasActiveEphemeralCodexWorker,
  type EphemeralCodexRuntime,
} from "../providers/codex/ephemeralTurn.js";
import {
  DEFAULT_GRACEFUL_EXIT_TIMEOUT_MS,
  spawnAndInitializeEphemeralClient,
} from "../providers/codex/ephemeralStdio.js";
import { inspectLocalCodexExternalBusy } from "../providers/codex/writerLock.js";
import { isPaseoSessionId } from "../sessions/localPaseoSessions.js";
import {
  TurnLeaseBusyError,
  turnLeaseCoordinator,
  turnLeaseKey,
} from "../sessions/turnLease.js";
import { CheckpointError } from "./checkpoints.js";

export type CodexSessionAction = "compact" | "revert";

export interface RunCodexSessionActionOptions {
  userId: string;
  host: HostRow;
  threadId: string;
  action: CodexSessionAction;
  turnId?: string | null;
  cwd?: string | null;
  runtime?: EphemeralCodexRuntime;
}

export interface RunCodexSessionActionResult {
  ok: true;
  action: CodexSessionAction;
  threadId: string;
  method: "thread/compact/start" | "thread/revert";
  result: unknown;
}

/**
 * Executes native Codex `thread/compact/start` or `thread/revert` safely.
 * On local hosts, uses a short-lived ephemeral stdio app-server and always
 * shuts it down gracefully in `finally` so `<tid>.lock` is never pinned.
 */
export async function runCodexSessionAction(
  options: RunCodexSessionActionOptions,
): Promise<RunCodexSessionActionResult> {
  const { userId, host, threadId, action } = options;
  if (
    isPaseoSessionId(threadId) ||
    threadId.startsWith("claude:") ||
    threadId.startsWith("agy:")
  ) {
    throw new CheckpointError(409, "conflict", "Codex actions are only supported for Codex sessions");
  }
  const method = action === "compact" ? "thread/compact/start" : "thread/revert";
  const actionParams: Record<string, unknown> = { threadId };
  if (action === "revert" && options.turnId && options.turnId.trim()) {
    actionParams.turnId = options.turnId.trim();
  }

  if (host.config.kind === "local") {
    const runtime = options.runtime ?? {};
    const leaseCoordinator = runtime.leaseCoordinator ?? turnLeaseCoordinator;
    const inspectBusy = runtime.inspectExternalBusy ?? inspectLocalCodexExternalBusy;
    const key = turnLeaseKey(host.id, threadId);

    if (hasActiveEphemeralCodexWorker(host.id, threadId) || leaseCoordinator.isHubLeased(key)) {
      throw new TurnLeaseBusyError({
        key,
        ownerHint: "hub_active_turn",
        message: "Wait for the active Codex turn to finish before running compact or revert.",
      });
    }
    const inspection = inspectBusy(threadId, {
      hubOwned: false,
      codexHome: runtime.codexHomeOverride ?? host.config.codexHome,
    });
    if (inspection.externalBusy) {
      throw new TurnLeaseBusyError({
        key,
        ownerHint: "external_codex_writer",
        message: "This Codex session is currently busy in an external process. Wait for it to finish first.",
      });
    }

    const lease = leaseCoordinator.acquire(key, {
      kind: "hub",
      label: `codex-${action}`,
      provider: "codex",
      userId,
    });
    let client: Awaited<ReturnType<typeof spawnAndInitializeEphemeralClient>> | null = null;
    try {
      client = await spawnAndInitializeEphemeralClient(host, options.cwd ?? null, runtime);
      try {
        await client.request("thread/resume", { threadId }, 30_000);
      } catch (error) {
        if (/active writer/i.test((error as Error).message)) {
          throw new TurnLeaseBusyError({
            key,
            ownerHint: "external_codex_writer",
            message: "Codex reported another active writer on this thread.",
          });
        }
        throw error;
      }
      const result = await client.request(method, actionParams, runtime.requestTimeoutMs ?? 60_000);
      return { ok: true, action, threadId, method, result: result ?? null };
    } finally {
      if (client) {
        await client.shutdownGracefully(
          runtime.gracefulExitTimeoutMs ?? DEFAULT_GRACEFUL_EXIT_TIMEOUT_MS,
        );
      }
      leaseCoordinator.release(key, lease.leaseId);
    }
  }

  const connection = connectionFor(userId, host);
  const result = await withCodexInput(host, threadId, "structured", async (dispatch) => {
    try {
      await connection.request("thread/resume", { threadId }, 30_000);
    } catch (error) {
      if (/active writer/i.test((error as Error).message)) {
        throw new InputWriteError("conflict", "Codex reported another active writer");
      }
      throw error;
    }
    return dispatch(() => connection.request(method, actionParams, 60_000));
  });
  return { ok: true, action, threadId, method, result: result ?? null };
}
