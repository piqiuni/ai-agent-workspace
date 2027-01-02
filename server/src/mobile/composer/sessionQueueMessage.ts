import { agentQueueForConfig } from "../../agents.js";
import type { HostRow } from "../../db.js";
import { env } from "../../env.js";
import { runRemote } from "../../rpc/host-connection.js";
import type { HostConnection } from "../../rpc/host-connection.js";
import { RpcError } from "../../rpc/transport.js";

export async function queueMessage(
  connection: HostConnection,
  host: HostRow,
  threadId: string,
  clientId: string,
  items: unknown[],
  text: string,
  allowLegacyText = true,
  runLegacyQueue: typeof runRemote = runRemote,
  beforeWrite?: () => void,
): Promise<boolean> {
  const textOnly =
    allowLegacyText
    && !items.some((item) =>
      String((item as Record<string, unknown>).type ?? "") !== "text",
    );
  if (host.config.kind === "agent" && textOnly && text.trim()) {
    try {
      beforeWrite?.();
      const result = await agentQueueForConfig(host.config, threadId, text);
      if (result?.ok) return true;
    } catch (error) {
      if (!/agent is not connected/i.test((error as Error).message)) throw error;
    }
  }
  if (connection.connected) {
    try {
      beforeWrite?.();
      await connection.request("thread/queue/add", {
        threadId,
        clientUserMessageId: clientId,
        input: items,
      });
      return true;
    } catch (error) {
      if (!isQueueMethodUnsupported(error)) throw error;
    }
  }
  if (!textOnly || !text.trim()) return false;
  if (host.config.kind === "agent") return false;
  beforeWrite?.();
  const bin = host.config.codexBin || env.codexBin;
  const result = runLegacyQueue(
    host.config,
    [bin, "queue", "--thread", threadId, "--message", text, "--resume"],
    90_000,
  );
  return result.ok;
}

function isQueueMethodUnsupported(error: unknown): boolean {
  return (
    error instanceof RpcError
    && (
      error.code === -32601
      || (
        error.code === -32600
        && /method not found|unsupported|unknown method/i.test(error.message)
      )
    )
  );
}
