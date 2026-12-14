# Project execution history

Runs record execution attempts separately from WorkItems. Completing a Run does
not complete a task, check its DoD, accept an outcome, merge code, or change its
Markdown/GitHub body or status.

`POST /api/projects/:id/pm/items/:ref/start-work` returns a `run` alongside the
existing binding, task workspace and composer draft. Supply `Idempotency-Key`
(or `operationId`) for retry safety. The immutable composite WorkItem identity
is part of the request digest. Reusing a key for another request returns 409.
Without a key, each request is a separate attempt for compatibility.

The intent is persisted before creating a worktree. A retry returns the same
Run and binding when their committed evidence is available. An interrupted
operation stays `outcome_unknown` and returns 409
`operation_outcome_unknown` with its Run ID. It never automatically retries
worktree creation, session creation or another unknown write.

## API

All paths below are relative to `/api/projects/:id/pm` and require project
ownership.

| Method | Path | Result |
| --- | --- | --- |
| GET | `/runs` | Project history, optional current-origin `?ref=` filter |
| GET | `/runs/:runId` | Run projection and append-only events |
| GET | `/items/:ref/runs` | History for the current composite WorkItem identity |
| POST | `/runs/:runId/session` | Associate a registered task workspace session |
| POST | `/runs/:runId/reconcile` | Reconcile explicit `turnId` against Hub evidence |
| GET | `/items/:ref/archive` | Hub archive overlay |
| POST | `/items/:ref/archive` | Archive, optional `reason` (500 characters maximum) |
| POST | `/items/:ref/archive/restore` | Restore active visibility |

Session association requires `taskWorkspaceId`, `hostId`, `provider` and
`sessionId`. The project workspace, Host and registered task workspace session
must match. Repeating the same association is a no-op; changing session
identity requires a new Run.

Reconciliation currently supports Codex observations in the exact
user/Host/session/turn scope after Run creation. Native activity, terminal
failure records and matching pending approvals distinguish running, waiting
for approval, failed and completed. Cancellation, interruption, unavailable
evidence and unsupported Provider evidence remain unknown. Browser-supplied
execution states are never accepted. Stale events and terminal regressions
are rejected; disconnect/restart evidence never implies success.

Host availability, local worktree existence and task workspace existence are
separate read-only validity fields. Remote filesystem paths remain unknown;
history reads do not start SSH connections or repair resources.

Legacy bindings are projected deterministically without migration writes.
Because old bindings did not retain the original Tracker instance, their
origin is explicitly unknown and they appear only in project-wide history.
Switching GitHub repositories cannot silently attribute an old `#12` to the
new repository.

Archive metadata lives in the Hub, not the Tracker. Default board, phase totals,
wave checks and start-work conflict peers hide archived tasks. The board accepts
`includeArchived=true`. Restore retains all Run history. Run snapshots have no
cascading project/Host/workspace locator keys, so locator removal does not erase
execution evidence. No API deletes history.

The legacy `DELETE /api/projects/:id` also returns 409
`hard_delete_policy_required` when either stored Runs or legacy bindings exist.
The project stays addressable for history queries; archive it instead. Empty
projects retain the existing delete behavior.
