import type { HostRow } from "../../db.js";
import { connectionFor } from "../../hub.js";
import { readClaudeTranscript } from "../../claude.js";
import { acpSessionFor, acpSessionSnapshot } from "../../providers/acp.js";
import { readSession } from "../../sessions.js";
import { readLocalAgySessionTranscript } from "../../sessions/localAgySessions.js";
import { readRemoteAgySessionTranscript } from "../../sessions/remoteAgySessions.js";
import type { TranscriptTurn } from "../../sessions/types.js";

export type MobileRunsTranscriptProvider = "codex" | "claude-code" | "agy";

export interface MobileRunsTranscriptTarget {
  readonly host: HostRow;
  readonly provider: MobileRunsTranscriptProvider;
  readonly nativeId: string;
  readonly conversationId: string;
}

export interface MobileRunsTranscriptResult {
  readonly turns: readonly TranscriptTurn[];
  readonly hasOlder: boolean;
}

export interface MobileRunsTranscriptReader {
  readTranscript(
    userId: string,
    target: MobileRunsTranscriptTarget,
    options: { readonly turns: number; readonly signal: AbortSignal },
  ): Promise<MobileRunsTranscriptResult>;
}

const MAX_TRANSCRIPT_TURNS = 500;

export function createDirectRunsTranscriptReader(): MobileRunsTranscriptReader {
  return {
    async readTranscript(userId, target, options) {
      options.signal.throwIfAborted();
      if (target.host.config.enabled === false) {
        throw new Error("runs_transcript_host_disabled");
      }
      const turns = clampTurns(options.turns);
      const result = await readTargetTranscript(
        userId,
        target,
        turns,
        options.signal,
      );
      options.signal.throwIfAborted();
      return result;
    },
  };
}

async function readTargetTranscript(
  userId: string,
  target: MobileRunsTranscriptTarget,
  turns: number,
  signal: AbortSignal,
): Promise<MobileRunsTranscriptResult> {
  if (target.provider === "codex") {
    const connection = connectionFor(userId, target.host);
    const result = await readSession(
      connection,
      target.host.id,
      target.nativeId,
      { turns, fresh: true, live: false, signal },
    );
    return { turns: result.turns, hasOlder: result.hasOlder === true };
  }
  if (target.provider === "claude-code") {
    const result = await readClaudeTranscript(target.host.config, target.nativeId, {
      turns,
      signal,
    });
    return { turns: result.turns, hasOlder: result.hasOlder === true };
  }
  const acp = acpSessionFor(userId, target.host.id, target.nativeId);
  if (acp) {
    return { turns: acpSessionSnapshot(acp).turns, hasOlder: false };
  }
  if (target.host.config.kind === "local") {
    const result = readLocalAgySessionTranscript(
      target.nativeId.startsWith("agy:")
        ? target.nativeId
        : `agy:${target.nativeId}`,
      { turns, signal },
    );
    return { turns: result.turns, hasOlder: result.hasOlder === true };
  }
  if (target.host.config.kind === "ssh") {
    const result = await readRemoteAgySessionTranscript(
      target.host.config,
      target.nativeId,
      { turns, signal },
    );
    if (!result) throw new Error("runs_transcript_not_found");
    return { turns: result.turns, hasOlder: result.hasOlder === true };
  }
  throw new Error("runs_transcript_provider_unavailable");
}

function clampTurns(value: number): number {
  if (!Number.isFinite(value)) return 80;
  return Math.min(MAX_TRANSCRIPT_TURNS, Math.max(1, Math.trunc(value)));
}
