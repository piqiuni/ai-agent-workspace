import type {
  GatewayMobileSessionSource,
  GatewayTranscriptSourceResult,
} from "../gatewaySessionSource.js";
import { GatewaySessionSourceError } from "../gatewaySessionSource.js";
import type { TranscriptTurn } from "../../../sessions/types.js";
import {
  gatewaySessionId,
  type GatewayWorkSourceData,
} from "../sessionProjection.js";

export interface LocalGatewaySessionFixtureInput {
  readonly work: GatewayWorkSourceData;
  readonly transcripts?: Readonly<Record<string, readonly TranscriptTurn[]>>;
}

/**
 * Deterministic local Gateway data source for tests. It mirrors the real
 * MobileSessionReadModel source boundary without users, credentials, or a
 * provider process.
 */
export class LocalGatewaySessionFixture implements GatewayMobileSessionSource {
  private work: GatewayWorkSourceData;
  private readonly transcripts: Map<string, readonly TranscriptTurn[]>;
  listCalls = 0;
  readCalls = 0;

  constructor(input: LocalGatewaySessionFixtureInput) {
    this.work = clone(input.work);
    this.transcripts = new Map(
      Object.entries(input.transcripts ?? {}).map(([sessionId, turns]) => [
        sessionId,
        clone(turns),
      ]),
    );
  }

  replaceWork(work: GatewayWorkSourceData): void {
    this.work = clone(work);
  }

  replaceTranscript(sessionId: string, turns: readonly TranscriptTurn[]): void {
    this.transcripts.set(sessionId, clone(turns));
  }

  async listWork(): Promise<GatewayWorkSourceData> {
    this.listCalls += 1;
    return clone(this.work);
  }

  async readTranscript(
    _userId: string,
    sessionId: string,
    options: { readonly turns: number; readonly signal: AbortSignal },
  ): Promise<GatewayTranscriptSourceResult> {
    options.signal.throwIfAborted();
    this.readCalls += 1;
    const found = this.work.sessions.some((candidate) =>
      gatewaySessionId(candidate.hostId, candidate.provider, candidate.nativeId) === sessionId,
    );
    if (!found) throw new GatewaySessionSourceError("not_found");
    const turns = this.transcripts.get(sessionId) ?? [];
    return {
      turns: clone(turns.slice(-Math.max(1, options.turns))),
      hasOlder: turns.length > options.turns,
    };
  }
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
