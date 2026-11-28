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

The shared-session fixture also asks the TUI to run a synthetic command that
requires approval. It checks that the structured observer sees the thread's
`waitingOnApproval` status before the command executes. The pending request is
never approved; process cleanup ends the isolated app-server.
