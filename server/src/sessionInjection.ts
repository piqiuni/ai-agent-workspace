import { getHost, type HostRow } from "./db.js";
import { withCodexInput } from "./codexInput.js";
import { isHostDisabled } from "./hostDisabled.js";
import { connectionFor, newClientMessageId } from "./hub.js";
import {
  sendLocalCodexEphemeralMessage,
  type EphemeralCodexRuntime,
} from "./providers/codex/ephemeralTurn.js";
import {
  CodexCommandRunnerUnavailableError,
  preflightCodexCommandRunner,
} from "./providers/codex/commandRunnerCapability.js";
import { RpcError } from "./rpc/transport.js";
import { TurnLeaseBusyError } from "./sessions/turnLease.js";

export class SessionInjectionError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SessionInjectionError";
  }
}

export interface SessionInjectionRuntime {
  /** Test seam for deterministic transport fixtures. */
  connection?: ReturnType<typeof connectionFor>;
  /** Test seam for deterministic local ephemeral Codex worker fixtures. */
  ephemeralRuntime?: EphemeralCodexRuntime;
  /** Durable summary receipts reuse one Provider message identity. */
  clientMessageId?: string;
}

function fail(status: number, code: string, message: string): never {
  throw new SessionInjectionError(status, code, message);
}

async function activeTurnId(
  connection: ReturnType<typeof connectionFor>,
  threadId: string,
): Promise<string | null> {
  try {
    const result = await connection.request<{ data?: unknown[] }>(
      "thread/turns/list",
      { threadId, limit: 2, sortDirection: "desc", itemsView: "summary" },
      12_000,
    );
    const newest = (result.data ?? [])[0] as Record<string, unknown> | undefined;
    if (!newest) return null;
    const status = String(newest.status ?? "").toLowerCase().replaceAll("_", "");
    return ["inprogress", "running", "active"].includes(status)
      ? String(newest.id ?? "")
      : null;
  } catch (error) {
    if (
      error instanceof RpcError &&
      error.method === "thread/turns/list" &&
      error.code === -32600 &&
      /not materialized yet; thread\/turns\/list is unavailable before first user message/i.test(
        error.message,
      )
    ) {
      return null;
    }
    throw error;
  }
}

/**
 * Append a bounded Worker summary to an existing Codex conversation as a real
 * user message. This starts a normal turn when the session is idle; the summary
 * itself never receives write authority and no transcript is copied into the
 * Worker context.
 */
export async function injectSessionText(
  userId: string,
  hostId: string,
  sessionId: string,
  text: string,
  runtime: SessionInjectionRuntime = {},
): Promise<{ mode: "start" | "queue"; turnId: string | null }> {
  const content = text.trim();
  if (!content || Buffer.byteLength(content, "utf8") > 16 * 1024) {
    fail(400, "validation_failed", "summary must be non-empty and at most 16 KiB");
  }
  if (sessionId.length === 0 || sessionId.length > 512 || /[\u0000-\u001f\u007f]/.test(sessionId)) {
    fail(400, "validation_failed", "source session id is invalid");
  }
  const host: HostRow | null = getHost(userId, hostId);
  if (!host) fail(404, "not_found", "source Host not found");
  if (isHostDisabled(host.config)) fail(409, "host_disabled", "source Host is disabled");

  const clientId = runtime.clientMessageId ?? newClientMessageId();
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      clientId,
    )
  ) {
    fail(400, "validation_failed", "clientMessageId must be a UUID");
  }
  const input = [{ type: "text", text: content }];
  if (host.config.kind === "local" && !runtime.connection) {
    try {
      return await withCodexInput(host, sessionId, "structured", async (dispatch) => {
        const result = await sendLocalCodexEphemeralMessage({
          userId,
          host,
          threadId: sessionId,
          clientId,
          items: input,
          mode: "auto",
          approvalPolicy: "on-request",
          sandboxPolicy: { type: "readOnly" },
          dispatch,
          runtime: runtime.ephemeralRuntime,
        });
        return {
          mode: result.mode === "queue" ? "queue" : "start",
          turnId: result.turnId,
        };
      });
    } catch (error) {
      if (error instanceof SessionInjectionError) throw error;
      if (error instanceof CodexCommandRunnerUnavailableError) {
        fail(error.status, error.code, error.message);
      }
      if (error instanceof TurnLeaseBusyError) {
        fail(409, "session_busy_external", error.message);
      }
      if (/active writer|another channel|input control|another client/i.test((error as Error).message)) {
        fail(409, "session_input_conflict", (error as Error).message);
      }
      fail(502, "session_injection_failed", (error as Error).message || "could not append the summary");
    }
  }

  const connection = runtime.connection ?? connectionFor(userId, host);
  try {
    await preflightCodexCommandRunner({
      request: connection,
      host,
      permission: "readonly",
    });
    return await withCodexInput(host, sessionId, "structured", async (dispatch, managed) => {
      const running = await activeTurnId(connection, sessionId);
      if (running) {
        await dispatch(() =>
          connection.request("thread/queue/add", {
            threadId: sessionId,
            clientUserMessageId: clientId,
            input,
          }),
        );
        return { mode: "queue", turnId: running };
      }
      try {
        await connection.request("thread/resume", { threadId: sessionId }, 30_000);
      } catch (error) {
        if (
          managed &&
          error instanceof RpcError &&
          error.method === "thread/resume" &&
          error.code === -32600 &&
          error.message === `no rollout found for thread id ${sessionId}`
        ) {
          // A managed thread with no rollout yet is already loaded.
        } else {
          throw error;
        }
      }
      const turn = await dispatch(() =>
        connection.request<{ turn?: { id?: string } }>(
          "turn/start",
          {
            threadId: sessionId,
            clientUserMessageId: clientId,
            input,
            approvalPolicy: "on-request",
            sandboxPolicy: { type: "readOnly" },
          },
          180_000,
        ),
      );
      return { mode: "start", turnId: turn?.turn?.id ?? null };
    });
  } catch (error) {
    if (error instanceof SessionInjectionError) throw error;
    if (error instanceof CodexCommandRunnerUnavailableError) {
      fail(error.status, error.code, error.message);
    }
    if (error instanceof TurnLeaseBusyError) {
      fail(409, "session_busy_external", error.message);
    }
    if (/active writer|another channel|input control|another client/i.test((error as Error).message)) {
      fail(409, "session_input_conflict", (error as Error).message);
    }
    fail(502, "session_injection_failed", (error as Error).message || "could not append the summary");
  }
}
