# Mobile Runs and Artifacts

Issue #451 adds the real Gateway read boundary consumed by mobile Runs. The
implementation is read-only; it never probes a Provider, replays a write,
resets task history, opens a file, or opens a service URL.

## Protocol Surface

The single `core.runs` capability (revision 1) registers:

- `runs.snapshot` (`read`, grant `tasks.read`)
- `runs.follow` (`stream`, grant `tasks.read`, topic `runs.overview`)
- `runs.artifacts` (`read`, grant `transcripts.read`; service resources also
  require `services.open`)

The production startup composition injects `GatewayMobileRunsReadModel`
automatically. Runtime construction without an explicit model does not advertise
these methods. A read model failure is returned as a protocol error and is never
replaced with demo data.

## Real Source

`createGatewayMobileRunsSource()` reuses existing Gateway application state:

- task rows use the same persisted evidence as the desktop Task Center
  (`projectTasks`, Host availability, turn failures, queued messages, pending
  approvals, and delegation runtime rows);
- delegation summaries use persisted plans, queue posture, and runtime results;
- Swarm summaries use the indexed AGY conversation summary when available;
- task artifacts use persisted delegation results or the existing bounded
  transcript reader. Media is exposed only when an existing `media_refs` row
  matches the authenticated user, Host, and expiry; path-only transcript media
  is reported as out of scope rather than converted into a file URL;
- host services are listed only for the task Host. The opaque service resource
  is omitted unless the device has `services.open`.

All lookups are scoped by the authenticated `userId`. `runs.artifacts` recomputes
the user's task projection and requires the submitted scope to match the task's
mobile session identity (or task identity when no session exists).

## Bounds and Privacy

- snapshots are capped at 500 tasks, 200 delegations, 64 Swarms, 64 members,
  and 48 KiB JSON so read responses remain inside the 64 KiB control-message
  limit;
- artifact snapshots are capped at 400 changes, 200 artifacts, 100 services,
  32 KiB per patch, 160 KiB total patch bytes, and 48 KiB JSON;
- absolute, traversal, encoded-separator, control-character, and sensitive
  path segments are redacted; credentials, URLs, and absolute paths are removed
  from display text and patches;
- large changes carry a bounded patch and truncation flag; binary changes omit
  the text patch; inline document text is capped at 32 KiB with an explicit
  `textTruncated` flag; expired, permission-denied, unsupported, and unavailable
  artifacts preserve explicit failure placeholders;
- no raw Host path, media path, service token, URL, or provider prompt is sent.

`runs.follow` uses the shared `BoundedReplayStream` cursor/ACK contract. Removals
or more than 64 changes in one refresh reset the snapshot epoch so the client
performs a fresh resync.

## Deliberate Limits

This slice does not implement generic retry, task cancellation over the mobile
protocol, native file open/share, or a Gateway binary transfer adapter. The
mobile preview panel therefore prepares explicit user-initiated intents and
never opens anything automatically.
