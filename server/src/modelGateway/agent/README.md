# Direct Model Agent Runtime Core

This package is the deterministic domain core for Issue #411 and ADR 0040. It
does not contain a real file, shell or network tool adapter.

## Boundary

- Direct Chat has no tools. An `AgentRun` is a separate explicit capability.
- `toolCalling` must be `supported`; unknown/unsupported models cannot create a
  run.
- Read-only is the default. Write and command tools require an
  `isolated-worktree` authority and never target a source checkout.
- The model receives only canonical server tool definitions. A tool call is a
  request, not permission.
- Write and command calls suspend as `waiting_approval`. Approval binds the
  run, workspace, tool version, normalized arguments and effect digest.
- Paths are bounded canonical workspace-relative POSIX paths. Absolute paths,
  traversal, drive/UNC forms, Windows ADS/device names and unknown fields fail
  closed before any adapter dispatch.
- Model and tool dispatches are durably fenced before the injected adapter is
  called. Re-entering a snapshot with an `inFlight` record never re-dispatches;
  it becomes `outcome_unknown`.
- Budgets cover model calls, tool calls, optional observed input/output tokens
  and known cost, and wall time. A configured token/cost budget fails closed at
  creation unless the model advertises the required capabilities.
- Tool output is redacted and bounded before entering model context. Audit
  entries contain stable hashes/status only, never prompts, keys or output.

`InMemoryAgentRunRepository` is a deterministic test double, not durable
production storage. A later integration Issue must implement the same CAS
contract in SQLite and inject real workspace/tool adapters.

## Termination Semantics

`completed` means the bounded model loop ended normally. It does not mean the
task was proven successful; callers must inspect tool receipts and verification
evidence. `failed`, `rejected`, `canceled`, `budget_exhausted` and
`outcome_unknown` are terminal and immutable. None authorizes an automatic
retry.
