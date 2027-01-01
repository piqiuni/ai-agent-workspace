# Trusted TPS Metrics

ADR 0047 defines three independent, nullable token-speed metrics. They must not
be collapsed into one number or calculated by subtracting timestamps from
different clock domains.

## Definitions

- **Provider TPS** uses provider-verified output tokens divided by a positive
  generation interval whose start and end are in one provider clock domain.
- **Display TPS** uses increases of verified cumulative output tokens observed
  by one client. Its denominator runs from the first positive token receipt to
  the latest increased receipt on that client's monotonic clock.
- **End-to-end TPS** uses final provider-verified output tokens divided by the
  client monotonic interval from dispatch acceptance to terminal projection.

Missing usage produces `state: "unavailable"` and `value: null`. A verified zero
may produce a zero value. Live values that stop updating become
`state: "stale"` after their per-metric deadline while retaining the last
trustworthy value and interval.

## API

`GET /api/usage/speed` and `GET /api/usage/speed/stream` may include
`trustedTps` on the snapshot, each `byHost` item, and each `activeSessions`
item:

```ts
type UsageTrustedTpsMetrics = {
  provider: UsageTpsMetric;
  display: UsageTpsMetric;
  endToEnd: UsageTpsMetric;
  scope?: "active" | "terminal";
};
```

Each `UsageTpsMetric` carries `value`, `state`, `source`, calculation and
receipt clock domains, `observedAtClientMonotonicMs`, `staleAfterMs`, the token
count and interval used by the calculation, and a stable unavailable/stale
reason. Existing numeric speed fields remain for backward compatibility.

## Ordered Event Hook

The `#739` ordered turn stream should bind one adapter per authenticated user:

```ts
const adapter = createTrustedTpsMetricsAdapter(userId);
adapter.accept({
  type: "verified_display_tokens",
  eventId,
  hostId,
  providerId,
  sessionId,
  turnId,
  agentGeneration,
  connectionEpoch,
  connectionEpochOrdinal,
  sequence,
  cumulativeOutputTokens,
});
```

The adapter stamps local monotonic receipt time and the receipt clock domain.
Map ordered events to these four inputs:

- `dispatch_accepted`
- `verified_provider_usage`
- `verified_display_tokens`
- `terminal_projection`

The accumulator rejects duplicate event IDs and non-monotonic sequence/time
replays. `agentGeneration` is required and cannot change within a turn.
Connection epoch ordinals are monotonic; lower ordinals are rejected after a
newer epoch. Reconnect snapshots may advance the cumulative token maximum, but
the same cumulative value is never counted twice.

Terminal projection may carry verified `finalOutputTokens`. End-to-end TPS uses
that value without requiring a Provider generation interval. Provider TPS
remains unavailable unless the same provider clock domain has a positive
generation interval; turn duration and `sampledAt` are never substituted.

Top-level and Host aggregates expose `scope`. They use active session keys when
present; otherwise terminal values are explicitly marked `terminal` together
with `contributingTurns`.

## Integration Ownership

`TurnTpsMetricsAccumulator` and the adapter contract are independent of the
session projection implementation. The single production bridge subscribes to
accepted `#739` records and maps each envelope to at most one TPS event; the
usage route reads that store and decorates `/api/usage/speed`.

Those REST values are gateway-observed: the bridge stamps its own monotonic
clock and labels them `gateway_stream` / `gateway_dispatch_terminal`. A
`turn.started` event is a gateway-visible boundary, not proof of when an
independent browser submitted the prompt. Provider TPS remains unavailable
without a provider-clock generation interval.

The normal session UI uses the browser receipt clock instead. Before an HTTP
send, the browser records a bounded Host+session dispatch token with
`performance.now()`; a failed request cancels that token. After the
`SessionProjectionStreamGuard` accepts a new turn snapshot, the first pending
token is consumed as the E2E start. Display token intervals and terminal
receipts are stamped only when accepted envelopes arrive in the browser.
Missing dispatch markers, terminal usage, or token intervals stay
`unavailable`; they are never replaced with zero or with the Gateway clock.
The inspector shows client Display/E2E and uses the API only for Provider
fallback.
