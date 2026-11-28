# ADR 0005: Codex Input Ownership Across Structured RPC and Native PTY

- Status: Accepted
- Date: 2026-11-28
- Work package: WP3.1

## Evidence

On Windows with Codex CLI `0.172.0`, the native TUI resumed an isolated
read-only thread over the same app-server as a structured client. The
structured client submitted a turn while the TUI was attached. After that
client disconnected and a new client resumed the thread, the TUI submitted
another turn and the new client received `turn/completed`. Both inputs reached
a synthetic loopback-only endpoint. This demonstrates that the shared
app-server does not enforce a single input writer merely because a TUI is
attached. It does not establish the behavior of a pending approval during a
disconnect or a race between turns.

## Decision

1. Keep app-server for structured history, turns and approvals. Offer native
   PTY as a distinct input surface, not as a slash interpreter for Composer.
2. Before enabling writes from PTY, enforce a single input owner at the
   Gateway for each managed conversation key. Switching between structured
   and PTY input must be explicit. The non-owner cannot send, steer, queue
   or interrupt; it may continue to observe. Refuse a switch during an
   active turn, pending approval or unresolved transport outcome.
3. Bind an approval to the original Provider connection, its request
   identity and thread. Do not forward an old decision onto a replacement
   connection or synthesize approvals from terminal output. A reconnect
   restores observation but does not itself transfer input ownership.
4. Gateway ownership cannot fence an independent CLI or desktop client that
   connects directly to the Provider. Do not advertise exclusive ownership
   for an external thread where it cannot be established. Start with
   Gateway-managed sessions and keep external attachment read-only until
   its boundaries are verified.

## Implementation Status

Structured approval handles now expire with their origin transport or Provider
resolution. The browser rebuilds approval state on stream attach rather than
replaying approval actions. The Agent connector also binds forwarded requests
to its upstream connection; older connectors must be upgraded to forward them.
Gateway-created and Gateway-forked Codex threads now register a structured
input owner. Structured message, queue and interrupt operations are fenced
before dispatch; an ambiguous result retains its operation ID on disk.
Structured approvals check the input channel while retaining origin-transport
binding. Legacy/discovered sessions retain their existing behavior without
an exclusive Gateway claim. The internal handoff guard now reads loaded thread
status and active flags, drains the paginated native input queue, and checks
Gateway-observed requests before changing ownership. Missing, malformed,
unloaded, or unsupported state fails closed. This inspection path is covered by
unit tests and isolated Codex `0.172.0` shared-session smokes for active/idle,
empty/non-empty queue observations, and TUI-originated approval visibility.
The structured observer sees `waitingOnApproval` while the native TUI owns the
pending request; the synthetic command remains unexecuted. No user-facing
handoff or native PTY runtime called the guard at that point. The current
implementation status and remaining verification are recorded below.

Input ownership is persisted as `ready`, `reserved`, `dispatching`, `switching`,
or `outcome_unknown`. SQLite conditional updates arbitrate competing Gateway
writers. A completed or definitely rejected dispatch releases its reservation;
an ambiguous transport result preserves its operation ID and cannot be retried.
On startup, an abandoned `dispatching` operation becomes `outcome_unknown`;
pre-dispatch reservations and read-only handoff inspections return to `ready`.
Manual reconciliation temporarily uses `switching` with the unknown operation
ID retained as a durable lock; an interrupted reconciliation returns to
`outcome_unknown`, unlike a read-only handoff with no operation ID.
Handoff increments an owner epoch so subsequent reservations are fenced against
the previous channel generation. The old `unresolved_operation` schema migrates
to the new state representation.

The Gateway now starts a native Codex TUI over a local PTY for Gateway-managed
local threads only. A user action performs the structured-to-PTY handoff before
the terminal becomes writable; returning to chat performs the reverse check and
then kills the PTY. Detaching the view does not kill the session. Each PTY input
write is serialized through the durable owner reservation. The WebSocket ack
means only that bytes were written to the PTY; it is not evidence that Codex
parsed the input or completed a turn. A dropped socket does not replay pending
input.

The isolated Windows ConPTY smoke uses the bundled Codex CLI
`0.171.0-alpha.13.2`, a temporary `CODEX_HOME`, and a loopback-only synthetic
Responses fixture. It verifies empty-session rejection without changing the
structured owner, first-turn materialization, native `/` completion and
`/status`, and explicit return of control. This smoke covers only the local
Gateway. A restart smoke now verifies the persisted PTY channel survives a Hub
shutdown, a new native TUI process can resume the same thread, and control can
be returned to structured input. SSH/Agent Host PTY behavior is not yet verified.
Unknown input can be manually reconciled only after explicit
confirmation, and only when live Provider reads prove idle state, no pending
approval, and no queued input. This is not proof that the previous input was
processed. New threads cannot be resumed in the TUI until a first user message
has materialized their rollout.
