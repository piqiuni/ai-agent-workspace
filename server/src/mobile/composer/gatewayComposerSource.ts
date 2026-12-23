import { listHosts, type HostRow } from "../../db.js";
import {
  createGatewayMobileSessionSource,
  type GatewayMobileSessionSource,
} from "../protocol/gatewaySessionSource.js";
import {
  gatewaySessionId,
  type GatewayWorkSessionRecord,
} from "../protocol/sessionProjection.js";

export interface ResolvedComposerSession {
  readonly host: HostRow;
  readonly workspaceId: string;
  readonly session: GatewayWorkSessionRecord;
}

export interface GatewayMobileComposerSessionResolver {
  resolve(
    userId: string,
    sessionId: string,
    signal: AbortSignal,
    options?: { readonly fresh?: boolean },
  ): Promise<ResolvedComposerSession>;
}

export interface GatewayMobileComposerSessionResolverOptions {
  readonly source?: GatewayMobileSessionSource;
  readonly listHosts?: typeof listHosts;
}

/**
 * Resolves the same opaque mobile session reference used by the Work and
 * transcript read models back to its Host, Workspace and native session
 * identity. No path or Provider protocol detail is accepted from the client.
 */
export function createGatewayMobileComposerSessionResolver(
  options: GatewayMobileComposerSessionResolverOptions = {},
): GatewayMobileComposerSessionResolver {
  const source = options.source ?? createGatewayMobileSessionSource();
  const readHosts = options.listHosts ?? listHosts;
  return {
    async resolve(userId, sessionId, signal, options) {
      signal.throwIfAborted();
      const work = await source.listWork(userId, signal, {
        fresh: options?.fresh === true,
      });
      signal.throwIfAborted();
      const session = work.sessions.find(
        (candidate) =>
          gatewaySessionId(candidate.hostId, candidate.provider, candidate.nativeId) ===
          sessionId,
      );
      if (!session || !session.workspaceId) {
        throw new ComposerSessionResolutionError("not_found");
      }
      const host = readHosts(userId).find((candidate) => candidate.id === session.hostId);
      if (!host || host.config.enabled === false) {
        throw new ComposerSessionResolutionError("not_found");
      }
      return { host, workspaceId: session.workspaceId, session };
    },
  };
}

export type ComposerSessionResolutionErrorCode = "not_found" | "unavailable";

export class ComposerSessionResolutionError extends Error {
  readonly code: ComposerSessionResolutionErrorCode;

  constructor(code: ComposerSessionResolutionErrorCode) {
    super(code);
    this.name = "ComposerSessionResolutionError";
    this.code = code;
  }
}
