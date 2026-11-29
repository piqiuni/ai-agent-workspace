# SSH service remote HMR fixture

Self-contained loopback HTTP + WebSocket fixture for verifying SSH Host service
previews. Python standard library only, no npm install, no external network
access. It binds `127.0.0.1` on an ephemeral port.

The page at `/` shows `HMR marker v1`. Its script opens `hmr` relative to the
document URL with the `vite-hmr` subprotocol, so a Hub preview served under
`/svc/<id>/` connects to `/svc/<id>/hmr`; the server accepts `/hmr` and any
path ending in `/hmr`. After the upgrade the server sends
`{"type":"connected"}` and, after `--update-delay`, `{"type":"update",...}`;
the page then shows `HMR marker v2`.

The temporary loopback `sshd` shared by the SSH smokes is documented in
`WSL_SSHD_FIXTURE.md`. Library callers may pass
`permitOpen: ["127.0.0.1:<port>"]` when allowing TCP forwarding; entries are
validated as `host:port` (with `*` allowed for host or port) before any
`sshd_config` is written.

Artifacts are written only under `--run-root`:

- `server.json`: pid, host, port, URLs, subprotocol, status, stop reason.
- `fixture.log`: startup/shutdown and WebSocket event log.

The run root must be an absolute, empty directory inside `--allowed-base`
(default: system temp dir) and is rejected if it resolves into the home
directory, `~/.codex`, `~/.ssh`, or `CODEX_HOME`.

## Launch

```powershell
$run = Join-Path $env:TEMP ("aiaw-ssh-service-hmr-" + [guid]::NewGuid().ToString("N"))
python scripts/fixtures/ssh-service/remote_hmr_fixture.py --run-root (Join-Path $run "run")
```

Read `run/server.json` for the port, or the single `{"status":"ready",...}`
stdout line. Stop gracefully with `SIGTERM`, `--exit-after N`, or
`--shutdown-on-stdin` (a `shutdown` line or stdin EOF). Exit codes: `0`
graceful, `1` runtime failure, `2` invalid arguments or run root.

## Self-test

```powershell
python scripts/fixtures/ssh-service/selftest.py
```

The self-test starts a fixture in a temp run root, checks the HTML marker,
`/healthz`, the WebSocket handshake (Accept key and `vite-hmr`), both server
frames, client frame parsing, graceful shutdown, and the run-root guard.

## Node harness

`remote-harness.mjs` lets a Node smoke own the fixture lifecycle on a target
without touching Hub or server code:

- `createLocalRunner()` for local validation, `createWslRunner({ distro, user })`
  for the Tier-1 WSL fixture, and `createSshRunner({ host, user, keyPath,
  knownHostsPath, port })` for a dedicated SSH test account. The SSH runner
  refuses `root`, host strings containing `@`, and keys or known_hosts files
  inside the user's default `~/.ssh`.
- `resolveRemoteRunRoot({ runner, baseDir })` returns a fresh
  `<base>/aiaw-ssh-service-hmr-<16 hex>` root; the base defaults to the remote
  `$HOME/.cache` and rejects `.codex`, `.ssh`, relative paths, and `..`.
- `installFixtureSource({ runner, remoteRoot, sourcePath })` copies this
  directory's Python fixture into `<remoteRoot>/bin` (base64 over `sh` for
  POSIX targets).
- `startRemoteHmrFixture(...)` launches the fixture with `--shutdown-on-stdin`,
  a bounded `--exit-after`, and `--allowed-base <remoteRoot>`, then reads and
  validates `<remoteRoot>/run/server.json`.
- `stopRemoteHmrFixture(handle)` closes stdin, and only if that fails falls
  back to a PID kill after matching `/proc/<pid>/cmdline` against the run root.
- `cleanupRemoteFixture(handle, { verified, fixtureRoot })` removes the run root
  only after a stopped state was read and the caller marks the acceptance
  result proven. When the caller passes the installed per-run root, it is
  removed too; otherwise all paths are preserved for inspection.

Example wiring, as used by `smoke-service-ssh-hmr-managed.mjs`:

```js
const runner = createWslRunner({ distro: "Ubuntu-24.04", user: "aiaw-test" });
const remoteRoot = resolveRemoteRunRoot({ runner });
const fixturePath = await installFixtureSource({
  runner,
  remoteRoot,
  sourcePath: "scripts/fixtures/ssh-service/remote_hmr_fixture.py",
});
const handle = await startRemoteHmrFixture({
  runner,
  fixturePath,
  runRoot: `${remoteRoot}/run`,
  allowedBase: remoteRoot,
});
// Map handle.state.port through the Hub SSH service and prove HMR marker v2.
await cleanupRemoteFixture(handle, { verified: true, fixtureRoot: remoteRoot });
```

The harness does not create SSH forwards, start the Hub, or execute a real
remote Host. The WSL Tier-1 SSH smokes exercise the POSIX removal and PID
helpers through a loopback `sshd`; `remote-harness.test.mjs` covers the local
lifecycle and the SSH/WSL argument guards.

## Fake app-server

`fake_codex_app_server.py` is a stdlib-only stand-in for the managed-workspace
Codex app-server used by `smoke-service-ssh-hmr-managed.mjs`. It accepts the normal
invocation, including the leading `app-server` token:

```powershell
python scripts/fixtures/ssh-service/fake_codex_app_server.py app-server \
  --listen ws://127.0.0.1:41234 \
  --ws-auth capability-token \
  --ws-token-sha256 <sha256-of-test-token> \
  --run-root <absolute-empty-dir>
```

- Binds only `127.0.0.1` and serves `GET /readyz`.
- WebSocket upgrade requires `Authorization: Bearer <test-token>` whose SHA-256
  matches `--ws-token-sha256`; wrong or missing tokens get HTTP 401.
- JSON-RPC supports `initialize` and `command/exec`; `initialized` is accepted
  as a notification.
- `command/exec` executes only Python `-c` proxy commands (`python3` on Linux;
  the Windows self-test passes the same interpreter path) and returns
  `{exitCode, stdout, stderr}`. Shell and other commands are rejected with RPC
  error `-32602`.
- Writes `app-server.json` and `app-server.log` under `--run-root`; child
  `HOME`, `TMPDIR`, and `cwd` stay inside that root. Stop with `SIGTERM`,
  `--exit-after`, or `--shutdown-on-stdin` (a `shutdown` line or stdin EOF).

Self-test:

```powershell
python scripts/fixtures/ssh-service/selftest_app_server.py
```

`synthetic_stdio_app_server.py` is a separate, narrower proxy fixture used by
`smoke-service-ssh-hmr.mjs`. It only accepts the Hub's loopback HTTP
`command/exec` shape and is intended for isolated WSL tests, never for a real
Tier-2 development host.
