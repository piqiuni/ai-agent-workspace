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
  approvals, and delegation runtime rows), including history from disabled
  Hosts with `unknown` availability;
- delegation summaries use persisted plans, queue posture, and runtime results;
- Swarm summaries read only the process-local, fresh AGY list cache and never
  issue an Agent/Provider RPC during `runs.snapshot`; a missing or stale cache
  keeps the Swarm capability `unknown`, and count/byte budgets are applied to
  raw cached candidates before summary mapping or sorting;
- task artifacts use persisted delegation results or the existing bounded
  direct transcript reader for the task's authoritative Host, Provider, and
  native conversation identity (no session discovery or AGY list RPC). Media is exposed only when an existing `media_refs` row
  matches the authenticated user, Host, and expiry; path-only transcript media
  is reported as out of scope rather than converted into a file URL;
- host services are listed only for the task Host. The opaque service resource
  is present only when the Host is `reachable` and an active `services.open`
  grant names that exact service; offline, unknown, expired, and unapproved
  services carry no resource.

All lookups are scoped by the authenticated `userId`. Active grant scopes and
expiry are enforced: `tasks.read` accepts the current Gateway or exact task
scope, `transcripts.read` accepts the current Gateway, resolved Workspace, or
raw/mobile conversation identity, and `services.open` requires an exact service
scope. Workspace resolution uses persisted `conversation_state`,
`task_workspace_sessions`, and conversation-fork bindings, so cold starts do
not depend on an in-process session summary cache. Task-scoped reads omit
delegation and Swarm summaries. Stream state is
isolated by user, device, Gateway, grant revision, and a digest of active scope
constraints, so one device cannot reuse another device's stream cache.

## Bounds and Privacy

- snapshots are capped at 500 tasks, 200 delegations, 64 Swarms, 64 members,
  and 48 KiB JSON so read responses remain inside the 64 KiB control-message
  limit; the response carries `truncated` and explicit `omitted` counts for
  every clipped collection/member;
- artifact snapshots are capped at 400 changes, 200 artifacts, 100 services,
  12 KiB per patch or inline text, and 48 KiB JSON, with top-level `truncated`
  and `omitted` counts so `MAX_*`, byte clipping, and JSON fitting are never
  silent; per-patch/patch-budget/text clipping stays below the shared 16 KiB
  JSON string limit and uses UTF-8/code-point-safe truncation;
- absolute, traversal, encoded-separator, control-character, and sensitive
  path segments and filenames (`.env.*`, history files, `secrets.*`, `*.pem`,
  `*.key`, and similar) are redacted; credentials, URLs, absolute paths, and
  sensitive file references are removed from display text and patches;
- large changes carry a bounded patch and truncation flag; binary changes omit
  the text patch; inline document text is capped at 32 KiB with an explicit
  `textTruncated` flag; expired, permission-denied, unsupported, and unavailable
  artifacts preserve explicit failure placeholders;
- no raw Host path, media path, service token, URL, or provider prompt is sent.

`runs.follow` uses the shared `BoundedReplayStream` cursor/ACK contract. Removals,
authorization-scope changes, or more than 64 changes in one refresh reset the
snapshot epoch so the client performs a fresh resync. A polling failure marks
the stream degraded and rotates the epoch instead of silently continuing as
live; the next `runs.snapshot` must re-read or return an explicit error.

## Deliberate Limits

This slice does not implement generic retry, task cancellation over the mobile
protocol, native file open/share, or a Gateway binary transfer adapter. The
mobile preview panel therefore prepares explicit user-initiated intents and
never opens anything automatically.
