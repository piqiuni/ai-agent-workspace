# ADR 0047: Cross-Host Agent Events and Speed Metrics

- Status: Accepted for implementation in #734 wave
- Date: 2027-01-01
- Issues: #738, #739, #740
- Decision owner: user

## Context

Cross-host work needs three projections that currently come from different
places:

- a live message sent to an agent on another Host;
- ordered progress and terminal state for the target turn; and
- provider, display, and end-to-end token speed.

Treating these as independent state machines produces ambiguous receipts,
premature `idle` status, stale session-detail snapshots, and misleading TPS
comparisons. A reconnect can also make a delayed event look like a new result
or approve an agent generation that no longer exists.

ADR 0045 makes `@host` a read-only context citation. It is not a live message
delivery channel. The implementation must keep those capabilities visibly
separate rather than overloading mention syntax.

## Decision

### 1. Explicit live-message target and generation

A live agent message targets an owned application entity with all of these
identities:

```text
userId + hostId + providerId + providerInstanceId? + sessionId + agentGeneration
```

`hostId` is the stable Sovrel Host identity, not an SSH alias or display name.
`agentGeneration` is an opaque server-issued identity for one target agent
incarnation. Reconnecting transport does not itself change the generation;
replacing or restarting the target agent does. A delivery attempt also records
the connection epoch that accepted it.

The message API rejects a missing, disabled, offline, mismatched, or retired
target with a stable error. It never substitutes another session on the same
Host and never widens the sender's authority.

### 2. Delivery intent and execution settlement are distinct

A message has an explicit mode:

- `queue` waits for the target to accept a later turn;
- `steer` requests delivery to an active turn; and
- `interrupt` requests cancellation before or with delivery.

The transport receipt states are:

```text
accepted | queued | dispatched | delivered | steered | interrupted
```

The target turn settlement remains separate:

```text
completed | failed | canceled | outcome_unknown
```

`accepted` or `delivered` is never presented as execution success. An
interrupted mode does not claim cancellation until the provider confirms it;
an unconfirmed write is `outcome_unknown` and is not replayed automatically.

A stable `messageId` and request digest provide idempotency. Repeating the same
request returns its existing receipt. Reusing the identifier with different
content fails with a conflict. Reconnect subscriptions resume from an explicit
cursor and fence events by the recorded Host, agent generation, and connection
epoch.

### 3. One ordered turn-event projection

Progress, final assistant content, activity, usage, and completion are derived
from one bounded event log for each user/Host/session/turn. Every event carries:

```text
eventId
hostId
sessionId
turnId
agentGeneration
connectionEpoch
sequence
observedAtClientMs
type
```

`sequence` is synchronous and monotonic within a Host connection epoch.
Connection replacement starts a new epoch and a snapshot with an explicit
watermark. Clients ignore duplicate events and events older than the settled
turn or active epoch. A gap requests a snapshot/resync rather than guessing.

Streaming activity and non-streaming session detail share the same revision.
An agent can show `idle` for a turn only after the same projection contains its
final assistant item or a terminal failure. Gap periods between tools are
`waiting` or `executing`, not `idle`.

### 4. Three speed metrics with separate clocks and inputs

Sovrel exposes three independent nullable metrics and never substitutes one
for another:

1. **Provider TPS** uses provider-verified cumulative output tokens and a
   provider-reported generation duration or two timestamps from one provider
   clock domain.
2. **Display TPS** uses verified cumulative-token deltas observed on
   client-received streaming events. Its elapsed time uses one client monotonic
   clock from the first observed token delta to the latest observed delta.
3. **End-to-end TPS** uses final provider-verified output tokens over the client
   monotonic interval from dispatch acceptance to the terminal assistant or
   failure projection.

Cross-host calculations never subtract a remote timestamp from a local
timestamp. Character counts, estimates, duplicated reconnect events, and
replayed messages do not contribute token deltas. If a provider does not
report trustworthy usage or timing, the affected metric is unavailable; it is
not replaced by a guessed zero. Each metric records its source, observation
time, and freshness, and the UI keeps the last trustworthy value marked stale
when a live source disappears.

### 5. API and UI presentation

The API exposes message receipts and turn projections as separate resources.
The UI provides a dedicated "message agent" action selecting Host and agent
identity. It labels `@host` as read-only context and does not present it as a
sender.

Speed displays label Provider, Display, and End-to-end definitions directly.
Transport latency remains part of end-to-end time but is not attributed to
provider generation speed.

### 6. Bounds, privacy, and failure behavior

Message payloads, event histories, subscriptions, and diagnostic fields are
bounded. Diagnostic events may contain identities, phases, stable error codes,
counts, and durations, but no prompts, tool arguments, bearer tokens, private
keys, pairing credentials, or absolute local paths.

Unknown outcomes are durable and frozen. Reconnect may resume observation of
the same message or turn, but it may not create a new provider write.

## Consequences

### Benefits

- Cross-host messages have unambiguous targets and receipts.
- `idle`, final text, activity, and detail converge from one ordering model.
- Provider, display, and end-to-end speed remain comparable without clock
  skew or token double counting.
- Reconnect and retry behavior is deterministic and fail closed.

### Costs

- Message delivery and turn projection need explicit identity and persistence
  rather than adapting an SSE buffer in place.
- Providers without verified usage cannot produce provider or token-based TPS.
- UI components must display unavailable and stale states instead of a single
  ambiguous speed number.

### Non-Goals

- Free-form agent group chat or broadcast.
- Product-level multi-hop delegation through a connected Host.
- Adding provider writes on reconnect or retrying an unknown delivery.
- Inferring model speed from network latency or text length.
