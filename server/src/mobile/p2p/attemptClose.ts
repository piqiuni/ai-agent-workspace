import type { CloseReason } from "@sovrel/p2p-transport";

import type { GatewayP2pPeerLifecycle } from "./attemptPeer.js";
import type { GatewayP2pProtocolBridge } from "./attemptProtocol.js";
import { GatewayP2pError } from "./errors.js";
import type {
  GatewayP2pAttemptCallbacks,
  GatewayP2pCleanupState,
} from "./types.js";

export interface GatewayP2pAttemptCloseOptions {
  readonly p2pSessionId: string;
  readonly deviceId: string;
  readonly error: GatewayP2pError;
  readonly reason: CloseReason;
  readonly authorizationRevoked: boolean;
  readonly peer: GatewayP2pPeerLifecycle | null;
  readonly protocol: GatewayP2pProtocolBridge;
  readonly callbacks: GatewayP2pAttemptCallbacks;
  readonly emitState: () => void;
  readonly setCleanupState: (state: GatewayP2pCleanupState) => void;
  readonly onCleanupFailed: (error: GatewayP2pError) => void;
  readonly release: () => void;
}

export async function finalizeGatewayP2pAttempt(
  options: GatewayP2pAttemptCloseOptions,
): Promise<void> {
  const cleanupErrors: unknown[] = [];
  if (options.peer) {
    try {
      cleanupErrors.push(...(await options.peer.close(options.error)));
    } catch (cause) {
      cleanupErrors.push(cause);
    }
  }
  try {
    await options.protocol.close(options.authorizationRevoked, options.reason);
  } catch (cause) {
    cleanupErrors.push(cause);
  }
  const cleanupError =
    cleanupErrors.length === 0
      ? null
      : new GatewayP2pError("p2p_cleanup_failed", "P2P native cleanup failed", {
          cause: cleanupErrors[0],
        });
  if (cleanupError) options.onCleanupFailed(cleanupError);
  const cleanup: GatewayP2pCleanupState = cleanupError ? "failed" : "complete";
  options.setCleanupState(cleanup);
  options.emitState();
  options.release();
  if (options.error.code !== "p2p_closed" && options.error.code !== "p2p_cancelled") {
    try {
      options.callbacks.onError?.(options.error);
    } catch {
      /* observer failures are isolated */
    }
  }
  try {
    options.callbacks.onClosed?.({
      p2pSessionId: options.p2pSessionId,
      deviceId: options.deviceId,
      reason: options.reason,
      code: options.error.code,
      cleanup,
    });
  } catch {
    /* observer failures are isolated */
  }
  if (cleanupError) throw cleanupError;
}
