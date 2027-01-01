# Ordered session event projection

Codex session progress, final content, usage, and completion use one ordered
projection keyed by user, Host, and session. The SSE endpoint and
`GET /api/hosts/:id/sessions/:sid/projection` read the same in-process state.
The ordinary non-streaming session detail endpoint overlays the same projection.

## Event envelope

Every snapshot, progress, usage, final, and terminal SSE event carries:

```text
schemaVersion, eventId, userId, hostId, providerId, providerInstanceId,
sessionId, turnId, agentGeneration, connectionEpoch, connectionEpochOrdinal,
sequence,
observedAtClientMs, type, phase, terminal, terminalEvidence,
itemId, itemType, usageInputs, finalOutputTokens
```

Existing SSE event names and legacy payload fields remain present. Ordered
fields are attached as `projection`; snapshots additionally expose
`projection` metadata with a watermark, `activeTurnId`, and `projectionEvent`
for the envelope.
`session_event` carries phase changes that do not have a legacy event, such as
moving from a completed tool call to `waiting`, or deferring `idle` while the
final assistant item is still pending.

`observedAtClientMs` is assigned by the Gateway when it receives the event.
It is not a remote Provider timestamp. `usageInputs` exposes cumulative output
and total tokens, provider duration when available, model, and sample time; it
does not calculate the three TPS metrics reserved for #740.

## State and idle rules

- A running turn is `executing` or `waiting`. A completed tool call with no
  next item is `waiting`, never `idle`.
- `turn/completed` is deferred as `finalizing` until the final `agentMessage`
  item is visible in the same projection.
- A terminal Provider failure, cancellation, or interruption may settle
  immediately with `terminalEvidence: "terminal_failure"`.
- `idle` after a completed turn requires `terminalEvidence:
  "final_assistant"` and a final assistant item in the same snapshot.
- An empty session snapshot may report `idle` when `activeTurnId` is null. If
  an active turn exists, an `idle` status frame is downgraded until final
  assistant or terminal-failure evidence is present for that turn.
- A stale read, duplicate item, or old-epoch event cannot regress a settled or
  final-visible turn.

## Reconnect and convergence

Connection replacement starts a new epoch. A non-snapshot frame from another
epoch, host, session, or agent generation is ignored, and a sequence gap
requests a clean snapshot/resync without replaying the old cursor. Within an
epoch, `sequence` is synchronous and monotonic. Duplicate, older-sequence, and
settled-turn mutation frames are ignored; terminal follow-up status/usage
frames still advance the cursor. Previously retired epochs are fenced so a
replayed old snapshot cannot reopen them.

`connectionEpochOrdinal` is monotonic per projector. Retired epoch strings stay
fenced and a snapshot with a lower ordinal cannot replace a newer epoch. The
projection registry and event ID both cover user, Host, Provider, Provider
instance, and session.

Snapshots include `projection.watermark = projectionEvent.sequence`. The
projection API accepts `cursor=<sequence>` and sets `cursorReset: true` when the
bounded history no longer covers the requested cursor.

An active ordered projection is authoritative for non-streaming session detail
when its last client receipt is no older than the documented **5 second**
convergence bound. The detail endpoint returns that exact snapshot instead of
polling the remote transcript. A fresh read never overwrites newer live final
evidence; stale snapshots are merged monotonically and remain bounded by file
size and source history limits.

Poll patches that discover a terminal turn emit the same
`turn.completed`/`turn.failed` and `final` evidence as live notifications;
idle is never accepted from a patch without terminal evidence. Projection
history is bounded to 200 events, 4 MiB of event data, 256 turns, 512 items per
turn, and 64 KiB per retained text value, with eviction represented by
`hasOlder`.
