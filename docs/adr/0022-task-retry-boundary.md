# ADR 0022: Task retry boundary

- Status: Accepted
- Date: 2026-12-03
- Work package: WP6

## Context

Task Center surfaces `running`, `queued`, `waiting_approval`, `stopped`, `failed`,
`outcome_unknown`, and `offline` rows, and exposes a guarded delegation cancel
backed by `task_operations`. It has no generic retry action, and the current
WP6.3 wording leaves open what "retry" should mean.

A task row is a read-only projection over heterogeneous evidence: Provider turn
activity, queue intents, pending approvals, delegation runtime rows, and Host
availability. It is not a Provider execution handle. A retry button would imply
that the Hub can resume or replay the execution behind the row.

No Provider has a verified contract for safely resuming or replaying a task
execution. Codex native app-server supports `thread/resume` to reopen a thread
and bounded observer event replay for display and reconnect, but neither replays
a failed turn, command, or approval decision. AGY/ACP and Claude PTY have
different lifecycle, ownership, and input semantics. Writes without an
idempotency key must not be replayed. The Hub's `Idempotency-Key` middleware
replays a saved HTTP response or returns `operation_outcome_unknown`; that is not
evidence that a Provider executed, accepted, or can safely repeat a write.
[ADR 0017](0017-acp-adapter-and-gateway-worker-dispatch.md) freezes the native
Codex app-server path and keeps ACP in a separate adapter.
[ADR 0019](0019-worker-apply-safety.md) keeps review artifacts read-only and
refuses merge/apply. A retry that reuses or resets an old runtime row would also
violate the delegation single-run guard (`execution_exists`) and the rule that
abandoned or disconnected runs become `outcome_unknown`, never resume.

## Options

### A (recommended): No generic task retry

Task Center has no retry action. Failed, stopped, and `outcome_unknown` rows link
to the original session; the user sends a new message or creates a new delegation
explicitly. The old row stays immutable history and is never reset to `queued` or
`running`.

A delegation "retry" may only create a NEW execution id and persisted runtime row
when an explicit user action and a provider-safe primitive exist. It never reuses
or resets the old runtime row. Offline remains a Host availability result, not a
retryable task. Waiting approval is resolved in the original session; the Hub does
not re-dispatch it.

### B: Provider-specific retry with proven contracts

Implement retry only where a provider-specific idempotency or new-execution
contract is proven, evaluated separately for Codex app-server, AGY ACP, and
Claude PTY. Each provider path requires:

- explicit user action; no inferred retry from offline or unknown;
- an owner fence and expected revision (or equivalent CAS) captured before
  dispatch;
- a new execution identity and runtime row, with the old row untouched;
- append-only audit of `accepted | rejected | outcome_unknown` linked by
  `retryOf`;
- capability evidence for the Provider and version; missing evidence means
  `unsupported`.

No generic task retry route may precede the per-provider contracts.

### C: Replay the same RPC or turn (rejected)

Replaying the same RPC, turn, command, or approval decision, resetting the old
runtime to queued/running, or resending unacknowledged input to the old process is
rejected. It can duplicate writes, bypass approvals or owner fences, and claim an
outcome without Provider evidence.

## Decision

Accepted 2026-12-03: Option A is the formal parent acceptance for WP6.3, and
WP6.3f is closed. The product boundary is: no generic task retry. Failed, stopped,
and `outcome_unknown` rows remain immutable history; the user sends a new message
in the original session or creates a new delegation explicitly.

Option B is not authorized by this decision. A future provider-specific retry
still requires a separate proven idempotency or new-execution contract, a new
execution identity and runtime row, an owner fence, and append-only audit. Option
C is rejected under every choice. This decision closes WP6.3f, not the WP6.3
parent; the remaining evidence below still applies.

## Consequences

- UI must not show a dead retry button. Task rows expose only actions backed by
  an implemented route and evidence: open the original session, and guarded
  cancel where already allowed.
- `outcome_unknown` and `offline` never auto-replay. Refresh, reconnect, and
  Gateway restart must not turn either state into a retry.
- Any future retry is recorded as a new operation with `retryOf` and outcome
  `accepted | rejected | outcome_unknown`; the prior operation and runtime row
  remain unchanged.
- Failed and stopped rows can still navigate to their original session; a new
  attempt is a new task or delegation identity, not a mutation of history.
- Choosing B requires a follow-up provider contract or ADR amendment before
  implementation, and does not change ADR 0017 or ADR 0019 boundaries. No merge,
  apply, automatic scheduling, or silent resume is introduced.

## Remaining evidence to close WP6.3

- [x] A recorded user/ADR decision: A is accepted as the formal parent
  acceptance for WP6.3; WP6.3f is closed.
- [ ] Negative tests proving `outcome_unknown` and `offline` rows have no retry
  action and cause no Provider call or replay on render, refresh, reconnect, or
  Gateway restart.
- For B only: a provider fixture proving a retry creates a NEW execution id and
  runtime row, leaves the old row and expected revision unchanged, enforces
  owner/CAS, and writes `retryOf` plus a terminal audit outcome.
- [ ] Task Center API and UI list only implemented `allowedActions`, with no
  placeholder retry, verified at 1440px and 390px without horizontal overflow.
- [x] `docs/progress.md` and `docs/development-plan.md` record the chosen
  boundary and remove the generic retry ambiguity.
