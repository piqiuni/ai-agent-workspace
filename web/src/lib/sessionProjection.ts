export const SESSION_PROJECTION_EVENT_SCHEMA = 'sovrel.session-event.v1' as const;

export type SessionProjectionPhase =
  | 'unknown'
  | 'idle'
  | 'executing'
  | 'waiting'
  | 'finalizing'
  | 'failed'
  | 'canceled';

export interface SessionProjectionUsageInputs {
  outputTokens: number | null;
  totalTokens: number | null;
  lastDurationMs: number | null;
  model: string | null;
  sampledAt: number | null;
}

export interface SessionProjectionEnvelope {
  schemaVersion: typeof SESSION_PROJECTION_EVENT_SCHEMA;
  eventId: string;
  userId?: string;
  hostId: string;
  providerId?: string;
  providerInstanceId?: string;
  sessionId: string;
  turnId: string | null;
  agentGeneration: string;
  connectionEpoch: string;
  connectionEpochOrdinal?: number;
  sequence: number;
  observedAtClientMs: number;
  type: string;
  phase: SessionProjectionPhase;
  terminal: boolean;
  terminalEvidence: string;
  itemId: string | null;
  itemType: string | null;
  usageInputs?: SessionProjectionUsageInputs | null;
  finalOutputTokens?: number | null;
}

export interface SessionProjectionMetadata {
  schemaVersion: typeof SESSION_PROJECTION_EVENT_SCHEMA;
  userId?: string;
  hostId: string;
  providerId?: string;
  providerInstanceId?: string;
  sessionId: string;
  agentGeneration: string;
  connectionEpoch: string;
  connectionEpochOrdinal?: number;
  watermark: number;
  observedAtClientMs: number;
  phase: SessionProjectionPhase;
  activeTurnId: string | null;
  hasOlder: boolean;
  settledTurnIds: string[];
  finalAssistantTurnIds: string[];
}

export interface SessionProjectionDecision {
  accept: boolean;
  duplicate: boolean;
  resync: boolean;
}

export interface SessionProjectionClientIdentity {
  userId?: string;
  hostId?: string;
  sessionId?: string;
  providerId?: string;
  providerInstanceId?: string;
}

export function projectionUiStatus(
  phase: SessionProjectionPhase | null | undefined,
  canShowIdle: boolean,
): 'idle' | 'running' | 'waiting' | 'error' | null {
  if (phase === 'waiting') return 'waiting';
  if (phase === 'failed') return 'error';
  if (phase === 'executing' || phase === 'finalizing') return 'running';
  if (phase === 'idle' || phase === 'canceled') {
    return canShowIdle ? 'idle' : 'running';
  }
  return null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function positiveOrdinal(value: unknown): number {
  return Number.isSafeInteger(value) && (value as number) > 0
    ? value as number
    : 1;
}

export function readSessionProjectionEnvelope(
  value: unknown,
): SessionProjectionEnvelope | null {
  const data = record(value);
  if (!data) return null;
  const candidate =
    data.schemaVersion === SESSION_PROJECTION_EVENT_SCHEMA && typeof data.eventId === 'string'
      ? data
      : record(data.projectionEvent)
        ?? (record(data.projection)?.eventId ? record(data.projection) : null);
  if (
    !candidate
    || candidate.schemaVersion !== SESSION_PROJECTION_EVENT_SCHEMA
    || typeof candidate.eventId !== 'string'
    || typeof candidate.hostId !== 'string'
    || typeof candidate.sessionId !== 'string'
    || typeof candidate.agentGeneration !== 'string'
    || typeof candidate.connectionEpoch !== 'string'
    || !Number.isFinite(candidate.observedAtClientMs)
    || !Number.isSafeInteger(candidate.sequence)
  ) {
    return null;
  }
  return candidate as unknown as SessionProjectionEnvelope;
}

export function readSessionProjectionMetadata(
  value: unknown,
): SessionProjectionMetadata | null {
  const data = record(value);
  if (!data) return null;
  const candidate = record(data.projection) ?? data;
  if (
    candidate.schemaVersion !== SESSION_PROJECTION_EVENT_SCHEMA
    || typeof candidate.hostId !== 'string'
    || typeof candidate.sessionId !== 'string'
    || typeof candidate.agentGeneration !== 'string'
    || typeof candidate.connectionEpoch !== 'string'
    || !Number.isSafeInteger(candidate.watermark)
  ) {
    return null;
  }
  return {
    ...candidate,
    activeTurnId:
      typeof candidate.activeTurnId === 'string' ? candidate.activeTurnId : null,
  } as unknown as SessionProjectionMetadata;
}

/**
 * Client-side fence for replayed and reordered SSE frames. A non-snapshot
 * frame from another identity/epoch is ignored; a sequence gap requests resync.
 */
export class SessionProjectionClient {
  private readonly expectedUserId: string | null;
  private readonly expectedHostId: string | null;
  private readonly expectedSessionId: string | null;
  private readonly expectedProviderId: string | null;
  private readonly expectedProviderInstanceId: string | null;
  private epoch: string | null = null;
  private epochOrdinal = 0;
  private generation: string | null = null;
  private hostId: string | null = null;
  private sessionId: string | null = null;
  private lastSequence = 0;
  private watermark = 0;
  private settledTurns = new Set<string>();
  private finalTurns = new Set<string>();
  private phase: SessionProjectionPhase = 'unknown';
  private activeTurnId: string | null = null;
  private readonly retiredEpochs = new Set<string>();
  private readonly retiredGenerations = new Set<string>();

  constructor(identity: SessionProjectionClientIdentity = {}) {
    this.expectedUserId = identity.userId ?? null;
    this.expectedHostId = identity.hostId ?? null;
    this.expectedSessionId = identity.sessionId ?? null;
    this.expectedProviderId = identity.providerId ?? null;
    this.expectedProviderInstanceId = identity.providerInstanceId ?? null;
  }

  get currentEpoch(): string | null {
    return this.epoch;
  }

  get currentPhase(): SessionProjectionPhase {
    return this.phase;
  }

  observeSnapshot(
    metadata: SessionProjectionMetadata,
    envelope: SessionProjectionEnvelope,
  ): SessionProjectionDecision {
    const expectedMatches =
      (!this.expectedUserId || !metadata.userId || metadata.userId === this.expectedUserId)
      && (!this.expectedHostId || metadata.hostId === this.expectedHostId)
      && (!this.expectedSessionId || metadata.sessionId === this.expectedSessionId);
    const providerMatches =
      (!this.expectedProviderId || !metadata.providerId || metadata.providerId === this.expectedProviderId)
      && (
        !this.expectedProviderInstanceId
        || !metadata.providerInstanceId
        || metadata.providerInstanceId === this.expectedProviderInstanceId
      );
    const identityMatches =
      (!metadata.userId || metadata.userId === envelope.userId)
      && metadata.hostId === envelope.hostId
      && metadata.sessionId === envelope.sessionId
      && metadata.agentGeneration === envelope.agentGeneration
      && metadata.connectionEpoch === envelope.connectionEpoch
      && (metadata.providerId ?? 'codex') === (envelope.providerId ?? 'codex')
      && (metadata.providerInstanceId ?? 'default')
        === (envelope.providerInstanceId ?? 'default');
    const metadataOrdinal = positiveOrdinal(metadata.connectionEpochOrdinal);
    const envelopeOrdinal = positiveOrdinal(envelope.connectionEpochOrdinal);
    if (
      !expectedMatches
      || !providerMatches
      || !identityMatches
      || metadataOrdinal !== envelopeOrdinal
      || envelope.type !== 'snapshot'
      || envelope.sequence !== metadata.watermark
    ) {
      return {
        accept: false,
        duplicate: false,
        resync: expectedMatches && identityMatches,
      };
    }
    if (this.retiredGenerations.has(envelope.agentGeneration)) {
      return { accept: false, duplicate: true, resync: false };
    }
    if (this.generation && this.generation !== envelope.agentGeneration) {
      this.retiredGenerations.add(this.generation);
      if (this.retiredGenerations.size > 16) {
        const oldest = this.retiredGenerations.values().next().value as string | undefined;
        if (oldest) this.retiredGenerations.delete(oldest);
      }
      this.retiredEpochs.clear();
      this.epoch = envelope.connectionEpoch;
      this.epochOrdinal = metadataOrdinal;
      this.generation = envelope.agentGeneration;
      this.hostId = envelope.hostId;
      this.sessionId = envelope.sessionId;
      this.lastSequence = envelope.sequence;
      this.watermark = metadata.watermark;
      this.settledTurns = new Set(metadata.settledTurnIds);
      this.finalTurns = new Set(metadata.finalAssistantTurnIds);
      this.phase = metadata.phase;
      this.activeTurnId = metadata.activeTurnId;
      return { accept: true, duplicate: false, resync: false };
    }
    if (this.retiredEpochs.has(envelope.connectionEpoch)) {
      return { accept: false, duplicate: true, resync: false };
    }
    if (
      this.epoch === envelope.connectionEpoch
      && metadataOrdinal !== this.epochOrdinal
    ) {
      return { accept: false, duplicate: false, resync: true };
    }
    if (
      this.epoch === envelope.connectionEpoch
      && envelope.sequence <= this.lastSequence
    ) {
      return { accept: false, duplicate: true, resync: false };
    }
    if (this.epoch && this.epoch !== envelope.connectionEpoch) {
      if (metadataOrdinal <= this.epochOrdinal) {
        return { accept: false, duplicate: true, resync: false };
      }
      this.retiredEpochs.add(this.epoch);
      if (this.retiredEpochs.size > 16) {
        const oldest = this.retiredEpochs.values().next().value as string | undefined;
        if (oldest) this.retiredEpochs.delete(oldest);
      }
    }
    this.epoch = envelope.connectionEpoch;
    this.epochOrdinal = metadataOrdinal;
    this.generation = envelope.agentGeneration;
    this.hostId = envelope.hostId;
    this.sessionId = envelope.sessionId;
    this.lastSequence = envelope.sequence;
    this.watermark = metadata.watermark;
    this.settledTurns = new Set(metadata.settledTurnIds);
    this.finalTurns = new Set(metadata.finalAssistantTurnIds);
    this.phase = metadata.phase;
    this.activeTurnId = metadata.activeTurnId;
    return { accept: true, duplicate: false, resync: false };
  }

  accept(envelope: SessionProjectionEnvelope): SessionProjectionDecision {
    if (envelope.type === 'snapshot') {
      return { accept: false, duplicate: false, resync: true };
    }
    if (!this.epoch) {
      return { accept: false, duplicate: false, resync: true };
    }
    if (
      envelope.connectionEpoch !== this.epoch
      || envelope.agentGeneration !== this.generation
      || envelope.hostId !== this.hostId
      || envelope.sessionId !== this.sessionId
    ) {
      return { accept: false, duplicate: true, resync: false };
    }
    if (envelope.sequence <= this.lastSequence) {
      return { accept: false, duplicate: true, resync: false };
    }
    if (envelope.sequence !== this.lastSequence + 1) {
      return { accept: false, duplicate: false, resync: true };
    }
    const settledTurnMutation = Boolean(
      envelope.turnId
      && this.settledTurns.has(envelope.turnId)
      && (
        envelope.type === 'turn.started'
        || envelope.type === 'turn.progress'
        || envelope.type === 'turn.finalizing'
        || envelope.type === 'turn.completed'
        || envelope.type === 'turn.failed'
        || envelope.type === 'turn.canceled'
        || envelope.type === 'item.started'
        || envelope.type === 'item.completed'
      ),
    );
    if (settledTurnMutation) {
      this.lastSequence = envelope.sequence;
      this.watermark = Math.max(this.watermark, envelope.sequence);
      return { accept: false, duplicate: true, resync: false };
    }
    if (
      envelope.type === 'turn.completed'
      && envelope.terminal
      && envelope.turnId
      && !this.finalTurns.has(envelope.turnId)
    ) {
      return { accept: false, duplicate: false, resync: true };
    }
    this.lastSequence = envelope.sequence;
    this.watermark = Math.max(this.watermark, envelope.sequence);
    this.phase = envelope.phase;
    if (envelope.turnId) {
      if (envelope.type === 'turn.started' && !this.settledTurns.has(envelope.turnId)) {
        this.activeTurnId = envelope.turnId;
      } else if (envelope.type === 'turn.completed' && envelope.terminal) {
        this.settledTurns.add(envelope.turnId);
        if (this.activeTurnId === envelope.turnId) this.activeTurnId = null;
      } else if (
        envelope.type === 'turn.failed'
        || envelope.type === 'turn.canceled'
      ) {
        this.settledTurns.add(envelope.turnId);
        if (this.activeTurnId === envelope.turnId) this.activeTurnId = null;
      } else if (
        envelope.type === 'item.completed'
        && envelope.itemType === 'agentMessage'
        && envelope.terminalEvidence === 'final_assistant'
      ) {
        this.finalTurns.add(envelope.turnId);
      }
    }
    return { accept: true, duplicate: false, resync: false };
  }

  canShowIdle(turnId: string | null): boolean {
    if (!turnId) {
      if (this.activeTurnId) return this.canShowIdle(this.activeTurnId);
      return this.phase === 'idle'
        || this.phase === 'failed'
        || this.phase === 'canceled';
    }
    return this.settledTurns.has(turnId) || this.finalTurns.has(turnId);
  }

  projectionPosition(): {
    connectionEpoch: string | null;
    connectionEpochOrdinal: number;
    sequence: number;
    watermark: number;
  } {
    return {
      connectionEpoch: this.epoch,
      connectionEpochOrdinal: this.epochOrdinal,
      sequence: this.lastSequence,
      watermark: this.watermark,
    };
  }
}

export interface ProjectionStreamResult {
  accept: boolean;
  resync: boolean;
  envelope: SessionProjectionEnvelope | null;
  envelopes: SessionProjectionEnvelope[];
  status: 'idle' | 'running' | 'waiting' | 'error' | null;
}

/** Stream adapter kept outside the console hook so projection fencing stays reusable. */
export class SessionProjectionStreamGuard {
  private readonly client: SessionProjectionClient;

  constructor(identity: SessionProjectionClientIdentity = {}) {
    this.client = new SessionProjectionClient(identity);
  }

  onEvent(event: string, value: unknown): ProjectionStreamResult {
    if (event === 'patch') {
      const payload = record(value);
      const projectionEvents = payload && Array.isArray(payload.projectionEvents)
        ? payload.projectionEvents
        : [];
      if (projectionEvents.length > 0) {
        const accepted: SessionProjectionEnvelope[] = [];
        for (const raw of projectionEvents) {
          const envelope = readSessionProjectionEnvelope(raw);
          if (!envelope) continue;
          const decision = this.client.accept(envelope);
          if (!decision.accept) {
            return {
              accept: false,
              resync: decision.resync,
              envelope,
              envelopes: accepted,
              status: null,
            };
          }
          accepted.push(envelope);
        }
        if (accepted.length > 0) {
          const last = accepted.at(-1)!;
          return {
            accept: true,
            resync: false,
            envelope: last,
            envelopes: accepted,
            status: projectionUiStatus(
              last.phase,
              this.client.canShowIdle(last.turnId),
            ),
          };
        }
      }
    }
    const envelope = readSessionProjectionEnvelope(value);
    if (!envelope) {
      return {
        accept: true,
        resync: false,
        envelope: null,
        envelopes: [],
        status: null,
      };
    }
    const metadata = event === 'snapshot' ? readSessionProjectionMetadata(value) : null;
    const decision =
      event === 'snapshot' && metadata
        ? this.client.observeSnapshot(metadata, envelope)
        : this.client.accept(envelope);
    if (!decision.accept) {
      return {
        accept: false,
        resync: decision.resync,
        envelope,
        envelopes: [],
        status: null,
      };
    }
    return {
      accept: true,
      resync: false,
      envelope,
      envelopes: [envelope],
      status: projectionUiStatus(
        envelope.phase,
        this.client.canShowIdle(envelope.turnId),
      ),
    };
  }

  canShowIdle(turnId: string | null): boolean {
    return this.client.canShowIdle(turnId);
  }
}
