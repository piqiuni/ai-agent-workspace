import type { JsonValue, SubscribeParams } from "@sovrel/mobile-contracts";
import { BoundedReplayStream, type TestReplayStream } from "../streams.js";
import type { MobileAuthContext } from "../types.js";
import type {
  MobileSessionListInput,
  MobileSessionListResult,
  MobileSessionReadModel,
  MobileSessionSummary,
} from "../sessionAdapter.js";

export interface FakeSessionFixture {
  readonly userId: string;
  readonly sessions: readonly MobileSessionSummary[];
  readonly transcripts?: Readonly<Record<string, readonly JsonValue[]>>;
  readonly streamLimits?: {
    readonly maxReplayEvents?: number;
    readonly maxReplayBytes?: number;
    readonly maxSnapshotPageBytes?: number;
  };
}

export class FakeMobileSessionReadModel implements MobileSessionReadModel {
  private readonly userId: string;
  private readonly sessions: readonly MobileSessionSummary[];
  private readonly streams = new Map<string, TestReplayStream>();

  constructor(fixture: FakeSessionFixture) {
    this.userId = fixture.userId;
    this.sessions = fixture.sessions.map((session) => Object.freeze({ ...session }));
    for (const session of this.sessions) {
      const pages = fixture.transcripts?.[session.id] ?? [{ messages: [] }];
      this.streams.set(
        session.id,
        new BoundedReplayStream({
          streamId: `session.transcript:${session.id}`,
          topic: "session.transcript",
          target: { kind: "session", id: session.id },
          snapshotPages: pages,
          ...fixture.streamLimits,
        }),
      );
    }
  }

  async listSessions(
    input: MobileSessionListInput,
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<MobileSessionListResult> {
    signal.throwIfAborted();
    assertOwner(this.userId, auth);
    const query = input.query?.toLocaleLowerCase();
    const filtered = query
      ? this.sessions.filter((session) => session.title.toLocaleLowerCase().includes(query))
      : this.sessions;
    const offset = decodeOffset(input.cursor);
    const page = filtered.slice(offset, offset + input.limit);
    const nextOffset = offset + page.length;
    return {
      sessions: page,
      ...(nextOffset < filtered.length ? { nextPageToken: encodeOffset(nextOffset) } : {}),
    };
  }

  async openTranscriptStream(
    params: SubscribeParams,
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<TestReplayStream> {
    signal.throwIfAborted();
    assertOwner(this.userId, auth);
    if (!params.target || params.target.kind !== "session") {
      throw new Error("Fake session adapter expects a session target");
    }
    const stream = this.streams.get(params.target.id);
    if (!stream) throw new Error("Fake session not found");
    return stream;
  }

  stream(sessionId: string): TestReplayStream {
    const stream = this.streams.get(sessionId);
    if (!stream) throw new Error(`Unknown fake session '${sessionId}'`);
    return stream;
  }
}

function assertOwner(userId: string, auth: MobileAuthContext): void {
  if (auth.userId !== userId) {
    throw new Error("Fake session resource is outside the authenticated user's scope");
  }
}

function encodeOffset(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), "utf8").toString("base64url");
}

function decodeOffset(token: string | undefined): number {
  if (!token) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as { offset?: unknown };
    if (!Number.isSafeInteger(parsed.offset) || Number(parsed.offset) < 0) throw new Error("bad offset");
    return Number(parsed.offset);
  } catch {
    throw new Error("Invalid fake session cursor");
  }
}
