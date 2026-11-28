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
