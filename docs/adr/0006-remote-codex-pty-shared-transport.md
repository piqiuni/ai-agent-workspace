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

The Gateway-managed SSH observer now uses this topology for HostConnection:
it starts a remote loopback-only app-server, opens a dedicated SSH local
forward, and uses the forwarded WebSocket as the sole structured transport.
The observer declares `requiredHumanApproval`; pending request IDs are bound
to that transport and invalidated when it closes. A random bearer token remains
in Gateway memory, while only its SHA-256 hash is passed to the remote process.
The remote PID file and cleanup command include a unique runtime identity and
verify the expected token hash in the process arguments before signaling it.
Host replacement waits for the previous managed cleanup before opening a new
runtime.

This does not approve product SSH PTY yet. Shared thread state does not prove
that every server request is delivered to every connection. An earlier
isolated run answered `decline`, which was not among the provider-advertised
decisions; the observer then saw the command item start and a new pending
approval. That command outcome remains unknown and must not be described as a
successful denial.

A later fresh SSH-forwarded fixture used matching Windows/Linux Codex CLI
`0.172.0` versions. A second WebSocket client declaring
`requiredHumanApproval` received the TUI-originated
`item/commandExecution/requestApproval`, verified that `cancel` was advertised,
and returned it using the original JSON-RPC request ID. The same fixture also
triggered `item/fileChange/requestApproval` from a structured observer while a
native TUI was attached; the response was validated against the `0.172.0`
file-change schema and answered with `cancel`. Both turns reached a terminal
state, their threads returned to idle, and the synthetic command/file markers
were absent both before and after app-server shutdown. This verifies two
approval request types only; it does not prove elicitation, user-input
routing, reconnect replay, or production ownership. Human-command approval is
capability-gated, and reconnect replay behavior must be validated independently.

The deterministic `HostConnection` fixture also exercises command and
file-change request routing over the managed WebSocket transport. It verifies
native request-ID preservation, thread-bound replies, Provider-originated
resolution, invalidation on transport close, and that reuse of a native ID
after reconnect receives a new Hub request ID rather than reviving the old
approval. This is a unit-level lifecycle test; it does not establish that a
real Codex app-server delivers or replays those request types across SSH.

The managed observer is an implementation slice, not an SSH PTY feature.
Before enabling SSH PTY, extend real SSH-forwarded verification across request
types and reconnect behavior. Record whether the observer sees live state,
receives each server request, can answer it through its own connection, and
observes correct resolution after reconnect. Also test active turns, queued
input, concurrent handoff races, SSH disconnect, and Gateway restart. Any
missing or ambiguous state must keep the handoff guard fail-closed.

### Diagnostic evidence (2026-11-28)

An isolated Linux Codex CLI `0.172.0` app-server was started in WSL on
`ws://127.0.0.1:44444` with capability-token authentication. A Windows SSH
local forward exposed it only at the Gateway-side loopback
`ws://127.0.0.1:44445`. A separate Windows observer reached the remote
`/readyz`, completed WebSocket `initialize`, and successfully issued
`thread/start`; the handshake identified the Linux host. The server was not
bound to a non-loopback interface.

This verifies SSH public-key authentication, local forwarding, the observer RPC
path, and (in the later matching-version fixture) TUI/observer approval
cancellation for command and file-change requests. The diagnostic test uses
only a temporary SSH host, app-server, workspace, key, and synthetic model
endpoint. It does not verify other server-request types, queue/owner behavior,
approval replay, queue/owner behavior, or abrupt Gateway termination/restart.

The optional product `HostConnection` transport uses the same remote-loopback
and forwarded-WebSocket arrangement. A Windows-to-WSL smoke starts the real
Gateway process, creates a Host, Workspace, and Codex thread through its HTTP
API, then terminates the Gateway-owned SSH local-forward process. It verifies
that the Host goes offline, the old remote app-server process and listener
disappear, and the next Provider request reconnects and freshly reads the same
thread ID and remote workspace. It then stops the isolated sshd, verifies the
Host goes offline and the remote runtime is removed, restarts sshd, and confirms
that a fresh Provider request reconnects and reads the same thread/workspace
with one runtime. A normal stdin shutdown then exits successfully and removes
the replacement runtime. The full fixture also checks TUI/observer command and
file-change approval cancellation. This does not cover abrupt Gateway
termination/restart, approval replay, or owner/handoff behavior.

The new transport is explicitly opt-in per SSH Host; the existing
`codex app-server proxy` remains the default. Product SSH PTY remains disabled.
Other request types, approval replay, queue/owner integration, abrupt Gateway
recovery and concurrent handoff remain required.

### Product stale-approval and cleanup verification (2026-11-29)

The product smoke now starts a real managed SSH Host through the Gateway API,
triggers a pending command approval through the synthetic model endpoint, and
then terminates the Gateway-owned local forward. The SSE observer receives
`request-invalidated`; posting the old Hub request ID returns 404; after the
next Provider request reconnects the Host, both `/requests` and the session
SSE `request-state` are empty. This proves the Gateway handle cannot be reused
or replayed in the UI.

This product smoke alone does not establish Provider approval replay: its
managed disconnect also tears down the remote app-server, so a later connection
starts a new runtime. A separate persistent app-server fixture now verifies the
narrow command-approval reconnect case documented below.

The same product smoke leaves an approval pending while cleanup runs. Remote
cleanup verifies the PID and token hash, sends `TERM`, waits a bounded window,
and sends `KILL` only if the process still has the same token identity. This
prevents a blocked approval from leaving a remote listener behind without
using broad process-name matching.

### Same-runtime approval replay (2026-11-29)

A separate full SSH fixture keeps one Linux Codex `0.172.0` app-server alive
while reconnecting only its WebSocket observers. Observer A receives a pending
command approval and disconnects; observer B resumes the same thread and
receives the approval with matching `turnId`, `itemId`, and full request
payload. B answers only with `cancel`, after confirming it is advertised on
that replayed request. The turn reaches a terminal event, the thread returns to
idle, the synthetic command marker remains absent, and the app-server PID is
unchanged.

A second case has A create and hold the pending request, disconnect, then B
resume and cancel it. A later observer C resumes the resolved thread and sees
no approval replay during a fixed two-second observation window. In both
`0.172.0` runs the original and replayed JSON-RPC request IDs happened to match;
the test replies using the ID received on the active observer connection and
does not treat ID preservation as a cross-version protocol guarantee.

The fixture uses temporary Hub data, SSH keys, known_hosts, workspace,
`CODEX_HOME`, WSL sshd, and a loopback synthetic model endpoint. Workspace
verification is performed through the Gateway API before creating the
workspace-scoped session.

This evidence is limited to command-approval replay across client WebSocket
reconnects while the same Provider app-server remains alive. It does not cover
Gateway restart, Provider runtime restart, other server-request types,
owner/queue/handoff races, native TUI attach to an SSH Host, or SSH PTY. Product
SSH PTY remains disabled.
