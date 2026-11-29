# Codex PTY smoke test

Run from the repository root with Rust/Cargo and a native Codex executable (not
the npm shell shim). Replace `$bin` with its absolute path:

```powershell
$bin = 'C:\path\to\codex.exe'
cargo run --locked --manifest-path scripts/codex-pty-smoke/Cargo.toml -- $bin
cargo run --locked --manifest-path scripts/codex-pty-smoke/Cargo.toml -- $bin --remote
```

Verified on Windows ConPTY with `codex-cli 0.172.0`. The first run uses
`--no-daemon`; the second connects the native TUI to a temporary loopback
app-server. Both assert native slash completion, `/status` output, and a
synthetic filename in the native `@` picker. The file is not selected or sent.

This uses a temporary `CODEX_HOME` and workspace, read-only sandbox, and a
fixture model endpoint on loopback. It does not log in, attach to an existing
session, or submit a model turn. It does not test the Hub Composer, SSH,
shared-session ownership, or approvals. The assertions use CLI display text
and may need adjustment after a CLI upgrade.

## Shared session and reconnect

On Windows, use the same `$bin` with the Node fixture:

```powershell
cargo build --locked --manifest-path scripts/codex-pty-smoke/Cargo.toml
node scripts/smoke-codex-shared-session.mjs $bin scripts/codex-pty-smoke/target/debug/workspace-codex-pty-smoke.exe
```

The fixture owns the temporary app-server, WebSocket token, isolated thread
and synthetic Responses endpoint. It verifies that a structured client and
the attached TUI can each submit in sequence, and that a reconnected
structured client receives the next TUI turn's completion event. Model
requests stay on the local fixture; ordinary prompts complete without invoking
an external model.

The shared-session fixture reconnects a structured observer with the
`requiredHumanApproval` capability, then asks the TUI to run a synthetic
command that requires approval. It checks that the observer receives
`item/commandExecution/requestApproval`, verifies that `cancel` is one of the
provider-advertised decisions, sends that decision over its own app-server
connection, and observes the turn complete without the command executing.
This verifies one command-approval request type on a shared local WebSocket
app-server. It does not establish file-change approval, other server-request
types, SSH forwarding behavior, or production approval ownership policy.

## SSH loopback transport diagnostic

On 2026-11-28, an isolated Linux Codex CLI `0.172.0` app-server bound to
`127.0.0.1` in WSL was reached from Windows through an SSH local forward. A
separate observer completed `/readyz`, WebSocket `initialize`, and
`thread/start`; the handshake reported the remote Linux host. This was a
transport-only diagnostic and did not attach a TUI or submit a model turn.

The result does not verify shared-session TUI ownership, approval routing over
SSH, file approvals, other server requests, reconnect behavior, or Gateway
restart/disconnect handling. SSH PTY remains disabled until those cases pass.

## SSH shared-session command approval

Use matching Windows and Linux Codex CLI versions. The verified run used
`0.172.0` for both the Windows TUI and Linux app-server; the Windows app's
`0.171.0-alpha.13.2` binary did not attach to the `0.172.0` server.

```powershell
$codex = 'C:\path\to\codex.exe'
$linuxArchive = "$env:TEMP\codex-ssh-approval-cancel\codex-x86_64-unknown-linux-musl.tar.gz"
node scripts/smoke-codex-ssh-approval.mjs $codex `
  scripts/codex-pty-smoke/target/debug/workspace-codex-pty-smoke.exe `
  $linuxArchive
```

The fixture creates a temporary WSL sshd, remote loopback app-server, SSH
local/remote forwards, Windows ConPTY TUI, observer, and synthetic Responses
endpoint. The product Gateway phase verifies forward disconnect/reconnect and
an sshd stop/restart while preserving the same thread and workspace. In a
read-only thread, the full fixture verifies that the observer receives both
the TUI's command approval and a proposed file-change approval, then observes
terminal turns and absent command/file markers before and after app-server
shutdown. It confirms `cancel` is advertised before answering the command
approval and validates the file-change request/response against Codex 0.172.0's
schema before answering with `cancel`. The command approval is initiated
through TUI input; the file-change approval is initiated through a structured
observer turn while a native TUI is attached. It does not enable the product
SSH PTY path. At the end of the full fixture, a third synthetic command
approval is left pending while only the observer WebSocket is disconnected and
reconnected. The script verifies the app-server process identity stayed the
same and records whether the new observer receives an approval for that thread
within a three-second window; it sends no decision to either connection. This
is bounded observation, not proof that replay never occurs or that a response
is acknowledged. Other server requests, Gateway ownership, and abrupt Gateway
termination/restart remain untested. Failed runs preserve their isolated
fixture paths for inspection.

## Gateway-managed terminal

Build the Hub and Web UI, then pass an absolute path to a native Codex binary:

```powershell
npm run build
node scripts/smoke-codex-managed-terminal.mjs 'C:\path\to\codex.exe'
```

This starts an isolated Hub with a temporary database, `CODEX_HOME`, and
workspace. It creates a read-only managed thread, verifies that an empty thread
is rejected without transferring input ownership, materializes the first turn
through a loopback-only synthetic Responses fixture, then attaches the native
TUI through the authenticated Gateway PTY WebSocket. It checks native `/`
completion, `/status`, the read-only session status, and explicit transfer back
to chat. It does not use Codex login credentials or send a request to an external
model. The terminal write acknowledgement proves only that input reached the
PTY, not that the CLI handled it. The fixture then restarts the Gateway against
the same isolated database, verifies that the `pty` input owner is preserved,
starts a new terminal process for the same native thread, runs `/status` again,
and explicitly returns control to chat.

The Windows ConPTY run currently uses the bundled Codex CLI
`0.171.0-alpha.13.2`. TUI attachment requires a thread with a materialized
rollout; send the first message through chat before opening the terminal. This
smoke does not cover SSH/Agent Hosts or manual resolution of an
`outcome_unknown` PTY write.
