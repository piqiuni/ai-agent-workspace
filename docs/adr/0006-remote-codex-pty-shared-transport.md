# ADR 0006: Remote Codex PTY Must Share the Observed App-Server

- Status: Accepted
- Date: 2026-11-28
- Scope: WP3.1 SSH Host Codex PTY

## Context

The current SSH `HostConnection` runs `codex app-server proxy` over SSH and
uses that transport for structured reads, writes, queue inspection, and
approval observation. A tempting PTY implementation is to start a second
remote `codex resume` process under `ssh -tt`.

That second CLI process is not proven to use the same app-server connection as
the Hub observer. If it uses a separate runtime, the Hub may not observe its
active turn or pending approval. The existing handoff guard could then mistake
an active remote TUI session for an idle thread and return write ownership to
the structured client.

## Decision

1. Do not enable SSH-host PTY by simply running `ssh -tt codex resume`.
2. A remote PTY must attach to the same Codex app-server transport observed by
   the Gateway, or provide an equivalent verified shared state and
   connection-bound approval channel.
3. Keep the current local Gateway-managed PTY available. SSH, Agent, and other
   non-local Hosts continue to fail closed for native Codex PTY until the
   shared transport bridge is implemented and verified.
4. Remote terminal input remains user-directed native CLI input. The bridge
   may carry TUI protocol traffic, but must not translate terminal display
   text into synthetic approvals or claim that a PTY write acknowledgement
   proves turn completion.

## Required Verification

- Active turn, queued input, and TUI-originated approvals are visible through
  the same HostConnection used by the handoff guard.
- A remote TUI cannot bypass Gateway input ownership while the structured
  channel owns the thread.
- SSH disconnect and Gateway restart do not replay terminal bytes or revive
  stale approvals.
- SSH credentials remain on the Gateway host; the browser receives only the
  authenticated terminal WebSocket.

## Candidate Spike

A candidate topology is to run one Codex app-server on the SSH host, bound only
to its loopback interface, and expose it to the Gateway through an SSH local
port forward. The Gateway observer and native TUI would connect as separate
WebSocket clients to that same app-server instance. The current SSH
`app-server proxy` stdio stream is not itself a TUI attach endpoint.

This topology is not approved for product use yet. Shared thread state does not
prove that every server request is delivered to every connection. An earlier
isolated run answered `decline`, which was not among the provider-advertised
decisions; the observer then saw the command item start and a new pending
approval. That command outcome remains unknown and must not be described as a
successful denial.

A later fresh SSH-forwarded fixture used matching Windows/Linux Codex CLI
`0.172.0` versions. A second WebSocket client declaring
`requiredHumanApproval` received the TUI-originated
`item/commandExecution/requestApproval`, verified that `cancel` was advertised,
and returned it using the original JSON-RPC request ID. The turn reached a
terminal state, the thread returned to idle, and the synthetic command marker
was absent both before and after app-server shutdown. This verifies one
command-approval request type only; it does not prove file-change approval,
elicitation, user-input routing, reconnect replay, or production ownership.
Human-command approval is capability-gated, and reconnect replay behavior must
be validated independently.

The first implementation slice must therefore remain a diagnostic spike, not
an SSH PTY feature. Extend the isolated fixture across request types and
reconnect behavior. Record whether the observer sees live state, receives each
server request, can answer it through its own connection, and observes correct
resolution after reconnect. Also test active turns, queued input, concurrent
handoff races, SSH disconnect, and Gateway restart. Any missing or ambiguous
state must keep the handoff guard fail-closed.

### Diagnostic evidence (2026-11-28)

An isolated Linux Codex CLI `0.172.0` app-server was started in WSL on
`ws://127.0.0.1:44444` with capability-token authentication. A Windows SSH
local forward exposed it only at the Gateway-side loopback
`ws://127.0.0.1:44445`. A separate Windows observer reached the remote
`/readyz`, completed WebSocket `initialize`, and successfully issued
`thread/start`; the handshake identified the Linux host. The server was not
bound to a non-loopback interface.

This verifies SSH public-key authentication, local forwarding, the observer
RPC path, and (in the later matching-version fixture) one TUI-originated
command approval answered with an advertised `cancel`. The test uses only a
temporary SSH host, app-server, workspace, key, and synthetic model endpoint.
It does not verify file-change approvals, other server-request types,
queue/owner behavior, reconnect replay, or Gateway disconnect/restart behavior.
No product SSH PTY path is enabled by this result; all those cases remain
required before implementation approval.
