# Temporary WSL sshd fixture

`wsl-sshd-fixture.mjs` is a standalone Tier-1 fixture for SSH smoke tests. It
does not import or modify the product Gateway, the Tier-2 profile config, or the
existing Codex SSH smoke scripts.

The fixture creates a random local temp directory containing an Ed25519 client
key, a zero-byte SSH client config, pinned `known_hosts`, and `state.json`. On
the selected WSL distro it creates `/tmp/aiaw-wsl-sshd-<16 hex>`, generates a
separate host key, writes an `authorized_keys` file, validates an isolated sshd
config, launches loopback-only sshd, and verifies public-key login before
reporting ready.

The Tier-2 profile module is not a service fixture: it validates a named host
contract and builds one read-only preflight command, without sshd or key
lifecycle. This helper intentionally does not import or alter that module or
the existing Codex SSH smoke scripts.

## PowerShell

```powershell
$f = node .\scripts\fixtures\ssh-service\wsl-sshd-fixture.mjs start | ConvertFrom-Json
try {
  ssh.exe -F $f.emptySshConfigPath `
    -o BatchMode=yes `
    -o StrictHostKeyChecking=yes `
    -o "UserKnownHostsFile=$f.knownHostsPath" `
    -o IdentitiesOnly=yes `
    -o IdentityAgent=none `
    -i $f.privateKeyPath `
    -p $f.port `
    "$($f.sshUser)@127.0.0.1" true
} finally {
  node .\scripts\fixtures\ssh-service\wsl-sshd-fixture.mjs stop --state $f.statePath
}
```

Use `--allow-tcp-forwarding` when the smoke needs a temporary SSH tunnel; the
default rejects TCP forwarding. Destination restrictions are not a CLI option;
library callers can pass `permitOpen: ["127.0.0.1:<port>"]` to write one
`PermitOpen` line per destination. Entries must be `host:port` without
whitespace (`*` is allowed for host or port) and are rejected before the
remote root is created. With forwarding enabled but no explicit list, the
fixture writes `PermitOpen 127.0.0.1:*` so tunnels stay loopback-only. Pass
`--distro`, `--ssh-user`, or `--service-user` only when the defaults do not
match the machine.

## Safety boundary

- Every client command uses an explicit empty `-F` config, pinned
  `known_hosts`, an empty global known-hosts file, and `IdentityAgent=none`; no
  default `~/.ssh/config` or global known-hosts entry is trusted.
- sshd listens only on `127.0.0.1` with public-key authentication, no PAM, no
  password or empty-password login, no per-user RC/environment, and root login
  disabled. TCP forwarding is rejected by default; when enabled, `PermitOpen`
  keeps destinations on `127.0.0.1`.
- The launch account defaults to root, while the SSH login account must be a
  non-root WSL account.
- Cleanup accepts only the checked `/tmp/aiaw-wsl-sshd-<id>` root and stops only
  the PID whose `/proc/<pid>/cmdline` contains this run's sshd config.
- State and credentials live only under the OS temp directory; a failed setup
  is cleaned before the error is reported, and failed cleanup preserves the
  local state for inspection.

## Self-test

```powershell
node .\scripts\fixtures\ssh-service\wsl-sshd-fixture.mjs --selftest
node --test .\scripts\fixtures\ssh-service\wsl-sshd-fixture.test.mjs
```
