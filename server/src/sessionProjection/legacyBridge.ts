import type { HostEvent } from "../rpc/host-connection.js";
import type {
  SessionSummary,
  SessionUsage,
  TranscriptItem,
  TranscriptTurn,
} from "../sessions.js";
import type {
  SessionProjectionEnvelope,
  SessionProjectionEventRecord,
  SessionProjectionMetadata,
} from "./contracts.js";
import type { OrderedSessionProjector } from "./projector.js";

export interface ProjectedLegacyEvent {
  event: string;
  data: unknown;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function withEnvelope(
  data: Record<string, unknown>,
  envelope: SessionProjectionEnvelope,
): Record<string, unknown> {
  return { ...data, projection: envelope };
}

function sessionEvent(
  event: SessionProjectionEventRecord,
  extra: Record<string, unknown> = {},
): ProjectedLegacyEvent {
  return {
    event: "session_event",
    data: {
      ...event.envelope,
      ...extra,
      ...(event.finalAssistantText !== null
        ? { finalAssistantText: event.finalAssistantText }
        : {}),
    },
  };
}

function statusFromPhase(
  phase: SessionProjectionEnvelope["phase"],
  externalBusy: boolean,
  liveOwner: unknown,
  externalActivity: unknown,
): string {
  if (phase === "failed") return "error";
  if (phase === "idle" || phase === "canceled") return "idle";
  if (phase === "waiting") return "waiting";
  if (phase === "unknown") return "unknown";
  return "running";
}

export class SessionStreamProjectionBridge {
  private requestIds = new Set<string>();
  private epoch: string;

  constructor(
    readonly projector: OrderedSessionProjector,
    epoch = projector.currentEpoch,
  ) {
    this.epoch = epoch;
  }

  syncEpoch(epoch: string | null | undefined): void {
    const next = epoch?.trim();
    if (!next || next === this.epoch) return;
    this.epoch = next;
    this.projector.switchEpoch(next);
  }

  project(event: string, rawData: unknown): ProjectedLegacyEvent[] {
    const data = record(rawData);
    if (event === "meta") {
      const current = this.projector.snapshot(0)?.snapshot;
      if (!current) return [{ event, data: rawData }];
      return [{
        event: "meta",
        data: {
          ...data,
          session: current.session,
          projection: current.projection,
        },
      }];
    }
    if (event === "snapshot") {
      const session = data.session as SessionSummary | undefined;
      const turns = Array.isArray(data.turns) ? data.turns as TranscriptTurn[] : [];
      if (!session) return [{ event, data: rawData }];
      const observed = this.projector.observeSnapshot({
        epoch: this.epoch,
        session,
        turns,
        usage: (data.usage as SessionUsage | null | undefined) ?? null,
        hasOlder: data.hasOlder === true,
      });
      return [{
        event: "snapshot",
        data: {
          ...data,
          session: observed.snapshot.session,
          turns: observed.snapshot.turns,
          usage: observed.snapshot.usage,
          projection: observed.snapshot.projection,
          projectionEvent: observed.event.envelope,
        },
      }];
    }

    if (event === "patch") {
      const turns = Array.isArray(data.turns) ? data.turns as TranscriptTurn[] : [];
      const session = data.session as SessionSummary | undefined;
      const events = this.projector.observeTurnPatch({
        turns,
        session,
      });
      if (events.length === 0) return [];
      const current = this.projector.snapshot(0)?.snapshot;
      const changedIds = new Set(turns.map((turn) => turn.id));
      const projectedTurns = current
        ? current.turns.filter((turn) => changedIds.has(turn.id))
        : turns;
      const projectionEvents = events.map((entry) => entry.envelope);
      const projectionEnvelope = events.find((entry) => entry.envelope.terminal)
        ?? events.at(-1)!;
      return [{
        event: "patch",
        data: withEnvelope(
          {
            ...data,
            ...(current ? { session: current.session } : {}),
            turns: projectedTurns,
            projectionEvents,
          },
          projectionEnvelope.envelope,
        ),
      }];
    }

    if (event === "status") {
      const observed = this.projector.observeExternalStatus({
        status: String(data.status ?? "unknown"),
        externalBusy: data.externalBusy === true,
      });
      if (!observed.event) return [];
      return [{
        event: "status",
        data: withEnvelope(
          {
            ...data,
            status: observed.status,
          },
          observed.event.envelope,
        ),
      }];
    }

    if (event === "turn") {
      return this.projectTurn(data);
    }

    if (event === "item") {
      return this.projectItem(data);
    }

    if (event === "usage") {
      const usage = data as unknown as SessionUsage;
      const projected = this.projector.observeUsage({ usage });
      return projected
        ? [{ event: "usage", data: withEnvelope(data, projected.envelope) }]
        : [];
    }

    if (event === "request-state") {
      const requests = Array.isArray(data.requests) ? data.requests : [];
      this.requestIds = new Set(
        requests
          .map((entry) => String(record(entry).id ?? ""))
          .filter(Boolean),
      );
      const events = this.projector.observeRequestState({
        requestIds: [...this.requestIds],
      });
      return [
        { event, data: rawData },
        ...events.map((entry) => sessionEvent(entry)),
      ];
    }

    if (event === "request") {
      const requestId = String(data.id ?? "");
      if (requestId) this.requestIds.add(requestId);
      const events = this.projector.observeRequestState({
        requestIds: [...this.requestIds],
      });
      return [
        { event, data: rawData },
        ...events.map((entry) => sessionEvent(entry)),
      ];
    }

    if (event === "request-invalidated") {
      const requestId = String(data.id ?? "");
      if (requestId) this.requestIds.delete(requestId);
      const events = this.projector.observeRequestState({
        requestIds: [...this.requestIds],
      });
      return [
        { event, data: rawData },
        ...events.map((entry) => sessionEvent(entry)),
      ];
    }

    return [{ event, data: rawData }];
  }

  private projectTurn(data: Record<string, unknown>): ProjectedLegacyEvent[] {
    const turnId = String(data.turnId ?? "");
    const status = String(data.status ?? "");
    if (!turnId || !status) return [];
    if (/start/i.test(status)) {
      const started = this.projector.observeTurnStarted({ turnId });
      return started
        ? [{ event: "turn", data: withEnvelope(data, started.envelope) }]
        : [];
    }
    const completed = this.projector.observeTurnCompleted({ turnId, status });
    const outputs: ProjectedLegacyEvent[] = [];
    if (!completed.deferred && completed.legacyTurnStatus) {
      const terminal = completed.events.find((entry) =>
        entry.envelope.type.startsWith("turn."),
      );
      if (!terminal) return [{ event: "turn", data }];
      outputs.push({
        event: "turn",
        data: withEnvelope(
          { ...data, status: completed.legacyTurnStatus },
          terminal.envelope,
        ),
      });
      for (const entry of completed.events) {
        if (entry === terminal) continue;
        if (entry.envelope.type === "turn.started") {
          outputs.push({
            event: "turn",
            data: withEnvelope({ turnId, status: "started" }, entry.envelope),
          });
        } else if (entry.envelope.type === "status") {
          outputs.push({
            event: "status",
            data: withEnvelope({
              threadId: this.projector.identity.sessionId,
              status: statusFromPhase(
                entry.envelope.phase,
                false,
                null,
                null,
              ),
              externalBusy: false,
              liveOwner: null,
              externalActivity: null,
            }, entry.envelope),
          });
        } else {
          outputs.push(sessionEvent(entry));
        }
      }
      return outputs;
    }
    for (const entry of completed.events) outputs.push(sessionEvent(entry));
    return outputs;
  }

  private projectItem(data: Record<string, unknown>): ProjectedLegacyEvent[] {
    const turnId = String(data.turnId ?? "");
    const item = data.item as TranscriptItem | undefined;
    const phase = data.phase === "started" ? "started" : "completed";
    if (!turnId || !item?.id) return [];
    const events = this.projector.observeItem({ turnId, item, phase });
    const outputs: ProjectedLegacyEvent[] = [];
    for (const entry of events) {
      if (entry.envelope.type === "turn.started") {
        outputs.push({
          event: "turn",
          data: withEnvelope({ turnId, status: "started" }, entry.envelope),
        });
      } else if (
        entry.envelope.type === "item.started"
        || entry.envelope.type === "item.completed"
      ) {
        outputs.push({
          event: "item",
          data: withEnvelope(
            {
              ...data,
              turnId,
              item,
              phase: entry.envelope.type === "item.started" ? "started" : "completed",
            },
            entry.envelope,
          ),
        });
      } else if (
        entry.envelope.type === "turn.completed"
        || entry.envelope.type === "turn.failed"
        || entry.envelope.type === "turn.canceled"
      ) {
        outputs.push({
          event: "turn",
          data: withEnvelope(
            {
              turnId,
              status: entry.envelope.type === "turn.completed"
                ? "completed"
                : entry.envelope.type === "turn.failed"
                  ? "failed"
                  : "canceled",
            },
            entry.envelope,
          ),
        });
      } else if (entry.envelope.type === "status") {
        outputs.push({
          event: "status",
          data: withEnvelope({
            threadId: this.projector.identity.sessionId,
            status: statusFromPhase(entry.envelope.phase, false, null, null),
            externalBusy: false,
            liveOwner: null,
            externalActivity: null,
          }, entry.envelope),
        });
      } else {
        outputs.push(sessionEvent(entry));
      }
    }
    return outputs;
  }
}

export function projectionMetadataOf(
  data: unknown,
): SessionProjectionEnvelope | SessionProjectionMetadata | null {
  const value = record(data);
  const candidate =
    value.schemaVersion === "sovrel.session-event.v1"
      ? value
      : value.projectionEvent ?? value.projection;
  if (!candidate || typeof candidate !== "object") return null;
  return candidate as SessionProjectionEnvelope | SessionProjectionMetadata;
}

export function isProjectionHostEvent(event: HostEvent): event is HostEvent & {
  method: string;
  params?: Record<string, unknown>;
} {
  return "method" in event;
}
