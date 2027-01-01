import type { ProviderId } from "../contracts.js";
import type {
  SessionSummary,
  SessionUsage,
  TranscriptItem,
  TranscriptTurn,
} from "../sessions.js";
import {
  SESSION_PROJECTION_EVENT_SCHEMA,
  SESSION_PROJECTION_MAX_EVENTS,
  isCanceledTurnStatus,
  isCompletedTurnStatus,
  isFailedTurnStatus,
  isFinalAssistantItem,
  isRunningTurnStatus,
  projectionUsageInputs,
  sessionProjectionEventId,
  type ProjectedSessionSnapshot,
  type SessionProjectionEnvelope,
  type SessionProjectionEventRecord,
  type SessionProjectionEventType,
  type SessionProjectionPhase,
  type SessionProjectionResponse,
  type SessionProjectionTerminalEvidence,
  type SessionProjectionUsageInputs,
} from "./contracts.js";

export interface SessionProjectorIdentity {
  userId: string;
  hostId: string;
  providerId: ProviderId;
  providerInstanceId: string;
  sessionId: string;
  agentGeneration: string;
  connectionEpoch: string;
}

interface InternalTurn {
  turn: TranscriptTurn;
  finalVisible: boolean;
  settled: boolean;
  pendingCompleted: boolean;
  completedItems: Set<string>;
  startedItems: Set<string>;
}

type LegacyPhase = "started" | "completed";

function cloneSummary(session: SessionSummary): SessionSummary { return { ...session }; }

function cloneTurn(turn: TranscriptTurn): TranscriptTurn {
  return {
    ...turn,
    items: turn.items.map((item) => ({ ...item })),
  };
}

function normalizeTurn(raw: TranscriptTurn): InternalTurn {
  const turn = cloneTurn(raw);
  const itemIds = turn.items.filter((item) => item.id).map((item) => item.id);
  const completedItems = new Set(itemIds);
  const lastItem = turn.items.at(-1);
  const finalVisible = Boolean(
    lastItem && completedItems.has(lastItem.id) && isFinalAssistantItem(lastItem),
  );
  const completed = isCompletedTurnStatus(turn.status);
  const failed = isFailedTurnStatus(turn.status);
  const canceled = isCanceledTurnStatus(turn.status);
  const pendingCompleted = completed && !finalVisible;
  const settled = (completed && finalVisible) || failed || canceled;
  return {
    turn: {
      ...turn,
      status: pendingCompleted ? "running" : turn.status,
    },
    finalVisible,
    settled,
    pendingCompleted,
    completedItems,
    startedItems: new Set(completedItems),
  };
}

function hasFinalAssistant(turn: InternalTurn): boolean {
  const last = turn.turn.items.at(-1);
  return turn.finalVisible
    || Boolean(last && turn.completedItems.has(last.id) && isFinalAssistantItem(last));
}

function restoreMergedTurnState(turn: InternalTurn, rawStatus: string): void {
  if (isCompletedTurnStatus(rawStatus)) {
    turn.settled = turn.finalVisible;
    turn.pendingCompleted = !turn.finalVisible;
    turn.turn.status = turn.finalVisible ? "completed" : "running";
  } else if (isFailedTurnStatus(rawStatus)) {
    turn.settled = true;
    turn.pendingCompleted = false;
    turn.turn.status = "failed";
  } else if (isCanceledTurnStatus(rawStatus)) {
    turn.settled = true;
    turn.pendingCompleted = false;
    turn.turn.status = "canceled";
  }
}

function mergeTurn(
  previous: InternalTurn,
  raw: TranscriptTurn,
  normalized: InternalTurn,
): InternalTurn {
  const byId = new Map(normalized.turn.items.map((item) => [item.id, item]));
  for (const item of previous.turn.items) {
    if (!byId.has(item.id) || previous.completedItems.has(item.id)) {
      byId.set(item.id, { ...item });
    }
  }
  normalized.turn.items = [...byId.values()];
  normalized.completedItems = new Set([
    ...previous.completedItems,
    ...normalized.completedItems,
  ]);
  normalized.startedItems = new Set([
    ...previous.startedItems,
    ...normalized.startedItems,
  ]);
  const last = normalized.turn.items.at(-1);
  normalized.finalVisible = previous.finalVisible || Boolean(
    last && normalized.completedItems.has(last.id) && isFinalAssistantItem(last),
  );
  if (previous.settled) {
    normalized.settled = true;
    normalized.pendingCompleted = false;
    normalized.turn.status = previous.turn.status;
    normalized.turn.completedAt = previous.turn.completedAt;
    normalized.turn.error = previous.turn.error;
    return normalized;
  }
  restoreMergedTurnState(normalized, raw.status);
  if (previous.pendingCompleted && !normalized.settled) {
    normalized.pendingCompleted = true;
    normalized.turn.status = "running";
  }
  return normalized;
}

function finalAssistantText(turn: InternalTurn | null): string | null {
  if (!turn) return null;
  for (let index = turn.turn.items.length - 1; index >= 0; index -= 1) {
    const item = turn.turn.items[index]!;
    if (isFinalAssistantItem(item)) return item.text?.trim() ?? null;
  }
  return null;
}

function toolish(itemType: string): boolean { return /command|tool|mcp|web|search|patch|function/i.test(itemType); }

export class OrderedSessionProjector {
  readonly identity: SessionProjectorIdentity;
  private connectionEpoch: string;
  private sequence = 0;
  private events: SessionProjectionEventRecord[] = [];
  private session: SessionSummary | null = null;
  private usage: SessionUsage | null = null;
  private turns = new Map<string, InternalTurn>();
  private turnOrder: string[] = [];
  private phase: SessionProjectionPhase = "unknown";
  private observedAtClientMs: number | null = null;
  private awaitingSnapshot = true;
  private lastLegacyStatus = "";
  private pendingRequestIds = new Set<string>();
  private waitingTools = false;
  private hasOlder = false;

  constructor(identity: SessionProjectorIdentity) {
    this.identity = {
      ...identity,
      providerInstanceId: identity.providerInstanceId || "default",
    };
    this.connectionEpoch = this.identity.connectionEpoch;
  }

  get currentEpoch(): string {
    return this.connectionEpoch;
  }

  get currentPhase(): SessionProjectionPhase {
    return this.phase;
  }

  get lastObservedAtClientMs(): number | null {
    return this.observedAtClientMs;
  }

  switchEpoch(epoch: string): boolean {
    if (!epoch || epoch === this.connectionEpoch) return false;
    this.connectionEpoch = epoch;
    this.sequence = 0;
    this.events = [];
    this.observedAtClientMs = null;
    this.awaitingSnapshot = true;
    this.phase = "unknown";
    this.waitingTools = false;
    this.lastLegacyStatus = "";
    this.pendingRequestIds.clear();
    return true;
  }

  private envelope(input: {
    type: SessionProjectionEventType;
    turnId: string | null;
    at: number;
    terminal?: boolean;
    evidence?: SessionProjectionTerminalEvidence;
    item?: TranscriptItem | null;
    usageInputs?: SessionProjectionUsageInputs | null;
    phase?: SessionProjectionPhase;
  }): SessionProjectionEnvelope {
    this.sequence += 1;
    this.observedAtClientMs = input.at;
    const phase = input.phase ?? this.phase;
    return {
      schemaVersion: SESSION_PROJECTION_EVENT_SCHEMA,
      eventId: sessionProjectionEventId({
        hostId: this.identity.hostId,
        sessionId: this.identity.sessionId,
        connectionEpoch: this.connectionEpoch,
        sequence: this.sequence,
      }),
      hostId: this.identity.hostId,
      providerId: this.identity.providerId,
      providerInstanceId: this.identity.providerInstanceId,
      sessionId: this.identity.sessionId,
      turnId: input.turnId,
      agentGeneration: this.identity.agentGeneration,
      connectionEpoch: this.connectionEpoch,
      sequence: this.sequence,
      observedAtClientMs: input.at,
      type: input.type,
      phase,
      terminal: input.terminal === true,
      terminalEvidence: input.evidence ?? "none",
      itemId: input.item?.id ?? null,
      itemType: input.item?.type ?? null,
      usageInputs: input.usageInputs ?? null,
    };
  }

  private record(
    envelope: SessionProjectionEnvelope,
    snapshot: ProjectedSessionSnapshot | null = null,
    text: string | null = null,
  ): SessionProjectionEventRecord {
    const event = { envelope, snapshot, finalAssistantText: text };
    this.events.push(event);
    if (this.events.length > SESSION_PROJECTION_MAX_EVENTS) {
      this.events.splice(0, this.events.length - SESSION_PROJECTION_MAX_EVENTS);
    }
    return event;
  }

  private latestTurn(): InternalTurn | null {
    for (let index = this.turnOrder.length - 1; index >= 0; index -= 1) {
      const turn = this.turns.get(this.turnOrder[index]!);
      if (turn) return turn;
    }
    return null;
  }

  private activeTurn(): InternalTurn | null {
    for (let index = this.turnOrder.length - 1; index >= 0; index -= 1) {
      const turn = this.turns.get(this.turnOrder[index]!);
      if (turn && !turn.settled && (turn.pendingCompleted || isRunningTurnStatus(turn.turn.status))) {
        return turn;
      }
    }
    return null;
  }

  private derivePhase(): SessionProjectionPhase {
    const active = this.activeTurn();
    if (active?.pendingCompleted) return "finalizing";
    if (active) {
      if (this.pendingRequestIds.size > 0 || this.waitingTools) return "waiting";
      return "executing";
    }
    const latest = this.latestTurn();
    if (latest?.turn.status && isFailedTurnStatus(latest.turn.status)) return "failed";
    if (latest?.turn.status && isCanceledTurnStatus(latest.turn.status)) return "canceled";
    if (latest?.settled) return "idle";
    if (this.pendingRequestIds.size > 0) return "waiting";
    if (this.session?.externalBusy === true) return "executing";
    if (this.session?.status === "error") return "failed";
    if (this.session?.status === "waiting") return "waiting";
    if (this.session?.status === "running") return "executing";
    if (!latest) return "idle";
    return "unknown";
  }

  private normalizedStatus(): SessionSummary["status"] {
    const phase = this.derivePhase();
    if (phase === "executing" || phase === "finalizing") return "running";
    if (phase === "waiting") return "waiting";
    if (phase === "failed") return "error";
    if (phase === "idle" || phase === "canceled") return "idle";
    return (this.session?.status ?? "unknown") as SessionSummary["status"];
  }

  private snapshotView(): ProjectedSessionSnapshot | null {
    if (!this.session) return null;
    const phase = this.derivePhase();
    this.phase = phase;
    const turns = this.turnOrder
      .map((turnId) => this.turns.get(turnId)?.turn)
      .filter((turn): turn is TranscriptTurn => Boolean(turn))
      .map(cloneTurn);
    const settledTurnIds = this.turnOrder.filter(
      (turnId) => this.turns.get(turnId)?.settled,
    );
    const finalAssistantTurnIds = this.turnOrder.filter((turnId) =>
      hasFinalAssistant(this.turns.get(turnId)!),
    );
    return {
      session: {
        ...cloneSummary(this.session),
        status: this.normalizedStatus(),
      },
      turns,
      usage: this.usage ? { ...this.usage } : null,
      projection: {
        schemaVersion: SESSION_PROJECTION_EVENT_SCHEMA,
        hostId: this.identity.hostId,
        providerId: this.identity.providerId,
        providerInstanceId: this.identity.providerInstanceId,
        sessionId: this.identity.sessionId,
        agentGeneration: this.identity.agentGeneration,
        connectionEpoch: this.connectionEpoch,
        watermark: this.sequence,
        observedAtClientMs: this.observedAtClientMs ?? Date.now(),
        phase,
        activeTurnId: this.activeTurn()?.turn.id ?? null,
        hasOlder: this.hasOlder,
        settledTurnIds,
        finalAssistantTurnIds,
      },
    };
  }

  observeSnapshot(input: {
    epoch: string;
    session: SessionSummary;
    turns: TranscriptTurn[];
    usage?: SessionUsage | null;
    hasOlder?: boolean;
    at?: number;
  }): {
    snapshot: ProjectedSessionSnapshot;
    event: SessionProjectionEventRecord;
    epochReset: boolean;
  } {
    const at = input.at ?? Date.now();
    const epochReset = this.switchEpoch(input.epoch);
    this.hasOlder = input.hasOlder === true;
    const previousTurns = epochReset ? null : new Map(this.turns);
    this.session = cloneSummary(input.session);
    this.usage = input.usage ? { ...input.usage } : this.usage;
    this.turns.clear();
    this.turnOrder = [];
    for (const raw of input.turns) {
      let normalized = normalizeTurn(raw);
      const previous = previousTurns?.get(raw.id);
      if (previous) {
        normalized = mergeTurn(previous, raw, normalized);
      }
      this.turns.set(normalized.turn.id, normalized);
      this.turnOrder.push(normalized.turn.id);
    }
    const carriedTurnIds: string[] = [];
    for (const [turnId, previous] of previousTurns ?? []) {
      if (!this.turns.has(turnId) && !previous.settled) {
        this.turns.set(turnId, previous);
        carriedTurnIds.push(turnId);
      }
    }
    if (carriedTurnIds.length > 0) {
      this.turnOrder = [...carriedTurnIds, ...this.turnOrder];
    }
    this.awaitingSnapshot = false;
    const latest = this.latestTurn();
    const lastItem = latest?.turn.items.at(-1);
    this.waitingTools = Boolean(
      latest
      && !latest.settled
      && lastItem
      && toolish(lastItem.type),
    );
    this.phase = this.derivePhase();
    this.lastLegacyStatus = String(this.normalizedStatus());
    const envelope = this.envelope({
      type: "snapshot",
      turnId: this.latestTurn()?.turn.id ?? null,
      at,
      usageInputs: projectionUsageInputs(this.usage),
    });
    const snapshot = this.snapshotView()!;
    return {
      snapshot,
      event: this.record(envelope),
      epochReset,
    };
  }

  observeTurnStarted(input: {
    turnId: string;
    at?: number;
    epoch?: string;
  }): SessionProjectionEventRecord | null {
    if (!this.acceptEpoch(input.epoch)) return null;
    if (!input.turnId || this.awaitingSnapshot) return null;
    const existing = this.turns.get(input.turnId);
    if (existing?.settled) return null;
    if (existing && isRunningTurnStatus(existing.turn.status)) return null;
    const at = input.at ?? Date.now();
    const turn: InternalTurn = existing ?? {
      turn: {
        id: input.turnId,
        status: "running",
        startedAt: at,
        completedAt: null,
        durationMs: null,
        items: [],
        error: null,
      },
      finalVisible: false,
      settled: false,
      pendingCompleted: false,
      completedItems: new Set(),
      startedItems: new Set(),
    };
    turn.turn.status = "running";
    turn.turn.startedAt ??= at;
    turn.pendingCompleted = false;
    this.waitingTools = false;
    if (!existing) {
      this.turns.set(input.turnId, turn);
      this.turnOrder.push(input.turnId);
    }
    this.phase = "executing";
    return this.record(this.envelope({
      type: "turn.started",
      turnId: input.turnId,
      at,
      phase: "executing",
    }));
  }

  observeItem(input: {
    turnId: string;
    item: TranscriptItem;
    phase: LegacyPhase;
    at?: number;
    epoch?: string;
  }): SessionProjectionEventRecord[] {
    if (!this.acceptEpoch(input.epoch)) return [];
    if (!input.turnId || !input.item?.id || this.awaitingSnapshot) return [];
    const at = input.at ?? Date.now();
    let turn = this.turns.get(input.turnId);
    const prefixes: SessionProjectionEventRecord[] = [];
    if (turn?.settled) return [];
    if (!turn) {
      const started = this.observeTurnStarted({ turnId: input.turnId, at });
      if (started) prefixes.push(started);
      turn = this.turns.get(input.turnId)!;
    }
    const completed = turn.completedItems.has(input.item.id);
    if (input.phase === "started") {
      if (completed) return [];
      if (turn.startedItems.has(input.item.id)) return [];
      turn.startedItems.add(input.item.id);
    } else {
      if (completed) return [];
      turn.startedItems.add(input.item.id);
      turn.completedItems.add(input.item.id);
    }
    const existingIndex = turn.turn.items.findIndex((item) => item.id === input.item.id);
    if (existingIndex >= 0) turn.turn.items[existingIndex] = { ...input.item };
    else turn.turn.items.push({ ...input.item });

    const last = turn.turn.items.at(-1);
    turn.finalVisible = Boolean(
      last && turn.completedItems.has(last.id) && isFinalAssistantItem(last),
    );
    const finalItem = input.phase === "completed" && turn.finalVisible;
    if (input.phase === "started") this.waitingTools = false;
    else if (finalItem) this.waitingTools = false;
    else if (toolish(input.item.type)) this.waitingTools = true;
    let phase: SessionProjectionPhase;
    if (turn.pendingCompleted) phase = finalItem ? "idle" : "finalizing";
    else if (input.phase === "completed" && toolish(input.item.type) && !turn.settled) {
      phase = "waiting";
    } else {
      phase = "executing";
    }
    this.phase = phase;
    const itemEvent = this.record(this.envelope({
      type: input.phase === "started" ? "item.started" : "item.completed",
      turnId: input.turnId,
      at,
      item: input.item,
      phase: turn.pendingCompleted ? "finalizing" : phase,
      evidence: finalItem ? "final_assistant" : "none",
    }));
    const outputs = [...prefixes, itemEvent];
    if (turn.pendingCompleted && finalItem) {
      outputs.push(...this.settleCompletedTurn(turn, at, true));
    } else if (phase === "waiting") {
      outputs.push(this.record(this.envelope({
        type: "turn.progress",
        turnId: input.turnId,
        at,
        phase: "waiting",
      })));
    }
    return outputs;
  }

  private settleCompletedTurn(
    turn: InternalTurn,
    at: number,
    finalAlreadyVisible: boolean,
  ): SessionProjectionEventRecord[] {
    if (turn.settled) return [];
    if (!finalAlreadyVisible && !hasFinalAssistant(turn)) return [];
    turn.settled = true;
    turn.pendingCompleted = false;
    turn.turn.status = "completed";
    turn.turn.completedAt ??= at;
    this.waitingTools = false;
    this.phase = "idle";
    const text = finalAssistantText(turn);
    const completed = this.record(this.envelope({
      type: "turn.completed",
      turnId: turn.turn.id,
      at,
      terminal: true,
      evidence: "final_assistant",
      phase: "idle",
    }));
    const final = this.record(
      this.envelope({
        type: "final",
        turnId: turn.turn.id,
        at,
        terminal: true,
        evidence: "final_assistant",
        phase: "idle",
      }),
      null,
      text,
    );
    const status = this.record(this.envelope({
      type: "status",
      turnId: turn.turn.id,
      at,
      phase: "idle",
    }));
    return [completed, final, status];
  }

  observeTurnCompleted(input: {
    turnId: string;
    status: string;
    at?: number;
    epoch?: string;
  }): {
    deferred: boolean;
    events: SessionProjectionEventRecord[];
    legacyTurnStatus: string | null;
  } {
    if (!this.acceptEpoch(input.epoch) || this.awaitingSnapshot) {
      return { deferred: true, events: [], legacyTurnStatus: null };
    }
    const at = input.at ?? Date.now();
    const failed = isFailedTurnStatus(input.status);
    const canceled = isCanceledTurnStatus(input.status);
    const completed = isCompletedTurnStatus(input.status);
    if (!completed && !failed && !canceled) {
      return { deferred: false, events: [], legacyTurnStatus: input.status };
    }
    let turn = this.turns.get(input.turnId);
    if (turn?.settled) return { deferred: false, events: [], legacyTurnStatus: null };
    let prefix: SessionProjectionEventRecord[] = [];
    if (!turn) {
      const started = this.observeTurnStarted({ turnId: input.turnId, at });
      if (started) prefix = [started];
      turn = this.turns.get(input.turnId)!;
    }
    if (completed) {
      if (!hasFinalAssistant(turn)) {
        if (turn.pendingCompleted) {
          return { deferred: true, events: prefix, legacyTurnStatus: null };
        }
        turn.pendingCompleted = true;
        this.phase = "finalizing";
        return {
          deferred: true,
          events: [...prefix, this.record(this.envelope({
            type: "turn.finalizing",
            turnId: input.turnId,
            at,
            phase: "finalizing",
          }))],
          legacyTurnStatus: null,
        };
      }
      const events = [...prefix, ...this.settleCompletedTurn(turn, at, true)];
      return { deferred: false, events, legacyTurnStatus: "completed" };
    }
    turn.settled = true;
    turn.pendingCompleted = false;
    turn.turn.status = failed ? "failed" : "canceled";
    turn.turn.completedAt ??= at;
    this.waitingTools = false;
    this.phase = failed ? "failed" : "canceled";
    const type = failed ? "turn.failed" : "turn.canceled";
    const terminal = this.record(this.envelope({
      type,
      turnId: input.turnId,
      at,
      terminal: true,
      evidence: "terminal_failure",
      phase: this.phase,
    }));
    const final = this.record(
      this.envelope({
        type: "final",
        turnId: input.turnId,
        at,
        terminal: true,
        evidence: "terminal_failure",
        phase: this.phase,
      }),
      null,
      turn.turn.error,
    );
    const status = this.record(this.envelope({
      type: "status",
      turnId: input.turnId,
      at,
      phase: this.phase,
    }));
    return {
      deferred: false,
      events: [...prefix, terminal, final, status],
      legacyTurnStatus: input.status,
    };
  }

  observeExternalStatus(input: {
    status: string;
    externalBusy?: boolean;
    at?: number;
    epoch?: string;
  }): {
    status: string;
    event: SessionProjectionEventRecord | null;
  } {
    if (!this.acceptEpoch(input.epoch) || this.awaitingSnapshot || !this.session) {
      return { status: input.status, event: null };
    }
    const at = input.at ?? Date.now();
    const previousPhase = this.phase;
    this.session = {
      ...this.session,
      status: input.status as SessionSummary["status"],
      ...(input.externalBusy === undefined ? {} : { externalBusy: input.externalBusy }),
    };
    const active = this.activeTurn();
    if (
      input.status === "idle"
      && active
      && !active.settled
      && !hasFinalAssistant(active)
    ) {
      this.phase = active.pendingCompleted ? "finalizing" : "executing";
    } else {
      this.phase = this.derivePhase();
    }
    const status = this.normalizedStatus() ?? input.status;
    if (status === this.lastLegacyStatus && this.phase === previousPhase) {
      return { status, event: null };
    }
    this.lastLegacyStatus = status;
    return {
      status,
      event: this.record(this.envelope({
        type: "status",
        turnId: this.latestTurn()?.turn.id ?? null,
        at,
      })),
    };
  }

  observeUsage(input: {
    usage: SessionUsage;
    at?: number;
    epoch?: string;
  }): SessionProjectionEventRecord | null {
    if (!this.acceptEpoch(input.epoch) || this.awaitingSnapshot) return null;
    const at = input.at ?? Date.now();
    this.usage = { ...input.usage };
    return this.record(this.envelope({
      type: "usage.updated",
      turnId: this.latestTurn()?.turn.id ?? null,
      at,
      usageInputs: projectionUsageInputs(this.usage),
    }));
  }

  observeRequestState(input: {
    requestIds: string[];
    at?: number;
    epoch?: string;
  }): SessionProjectionEventRecord[] {
    if (!this.acceptEpoch(input.epoch)) return [];
    this.pendingRequestIds = new Set(input.requestIds);
    if (this.awaitingSnapshot) return [];
    const at = input.at ?? Date.now();
    const previous = this.phase;
    this.phase = this.derivePhase();
    if (this.phase === previous) return [];
    return [this.record(this.envelope({
      type: "status",
      turnId: this.activeTurn()?.turn.id ?? null,
      at,
      phase: this.phase,
    }))];
  }

  observeTurnPatch(input: {
    turns: TranscriptTurn[];
    session?: SessionSummary | null;
    at?: number;
    epoch?: string;
  }): SessionProjectionEventRecord[] {
    if (!this.acceptEpoch(input.epoch) || this.awaitingSnapshot) return [];
    if (input.turns.length === 0) return [];
    const at = input.at ?? Date.now();
    if (input.session) this.session = cloneSummary(input.session);
    let changed = false;
    for (const raw of input.turns) {
      const existing = this.turns.get(raw.id);
      if (existing?.settled) continue;
      let normalized = normalizeTurn(raw);
      if (!existing) {
        this.turnOrder.push(raw.id);
      } else {
        normalized = mergeTurn(existing, raw, normalized);
      }
      this.turns.set(raw.id, normalized);
      changed = true;
      if (normalized.pendingCompleted && !normalized.settled) {
        this.phase = "finalizing";
      }
    }
    if (!changed) return [];
    this.phase = this.derivePhase();
    return [this.record(this.envelope({
      type: "turn.progress",
      turnId: input.turns.at(-1)?.id ?? this.latestTurn()?.turn.id ?? null,
      at,
    }))];
  }

  private acceptEpoch(epoch?: string): boolean {
    return !this.awaitingSnapshot && epochMatches(this.connectionEpoch, epoch);
  }

  snapshot(afterCursor = 0): SessionProjectionResponse | null {
    if (this.awaitingSnapshot) return null;
    const snapshot = this.snapshotView();
    if (!snapshot) return null;
    const oldest = this.events[0]?.envelope.sequence ?? this.sequence + 1;
    const cursorReset = afterCursor < oldest - 1 || afterCursor > this.sequence;
    const events = cursorReset
      ? this.events
      : this.events.filter((event) => event.envelope.sequence > afterCursor);
    return {
      snapshot,
      events,
      nextCursor: this.sequence,
      cursorReset,
    };
  }
}

function epochMatches(current: string, requested?: string): boolean {
  return !requested || requested === current;
}
