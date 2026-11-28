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
