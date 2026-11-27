# codex-hub

Self-hosted web console for Codex sessions that run on your own machines.
One page, many hosts, phone and desktop. Sign in with a password; every user
only ever sees their own hosts and sessions.

## What it does

- Reads the real sessions produced by the Codex desktop app, the CLI and IDE
  integrations (they all share `~/.codex`), preserving the full transcript:
  messages, reasoning, tool calls, command output, diffs, approvals, images,
  video and audio produced on the host.
- Follows a running turn live by tailing the rollout file, so watching never
  takes a writer lock and never disturbs the conversation in the desktop app.
- Controls turns that the hub's own app-server owns: send, steer, interrupt.
  Sessions owned by another process are shown read-only with an explicit
  ownership badge instead of a silent failure.
- Speaks the official `codex app-server` JSON-RPC protocol. The hub is an
  ordinary client; it does not patch Codex or spoof account credentials.
- Maps HTTP and WebSocket services from a host's loopback to an authenticated
  URL in the console, including Vite HMR, without opening a port on the host.

## Layout

```
web/      React + Vite single page app (desktop 3-column, mobile drawer)
server/   Express + TypeScript, node:sqlite, JSON-RPC client, SSE
scripts/  deployment helpers
docs/     API contract, UI spec, deployment notes
```

## Run locally

```powershell
npm install
npm run build
$env:PORT = "8770"
$env:CODEX_HUB_DATA = "$PWD\data"
$env:CODEX_HUB_ADMIN_USER = "admin"
$env:CODEX_HUB_ADMIN_PASSWORD = "change-me-please"
npm start
```

Open `http://127.0.0.1:8770`, sign in, then add a host:

- `local` starts a private app-server on the hub machine that shares the same
  `~/.codex` history. Best for local use and for the first test.
- `ssh` spawns `codex app-server proxy` on a dev machine over SSH, using the
  hub machine's ssh config. Nothing needs to be installed there beyond Codex.
- `ws` connects to an existing `codex app-server --listen ws://...` endpoint.

## Control semantics

| Session owner | Read | Send | Steer | Interrupt |
| --- | --- | --- | --- | --- |
| Hub app-server (created or resumed by the hub) | yes | yes | yes | yes |
| Codex desktop / CLI / IDE process | yes, live rollout tail | queued via `codex queue` | no | no |

To make desktop sessions controllable, start a daemon with remote control and
point the desktop app at it:

```bash
codex app-server daemon bootstrap --remote-control   # on the dev machine
```

That is the only supported way for two clients to share one live session; two
independent app-servers cannot interrupt each other's turns.

## One local agent for every machine

`agent/codex-hub-agent.mjs` runs on your workstation, reaches every dev machine
over the SSH config you already have, and exposes them to the hub over HTTPS.
Nothing needs to be installed on the dev machines.

```powershell
pwsh -NoProfile -File agent/install-agent.ps1 `
  -Hub https://codex.hmilab.site `
  -Token <token from Settings -> Agents> `
  -Hosts ali,zgca,zgca_gpu,zgca_cpu,tencent `
  -HubSshAlias tencent
```

It installs a per-user logon scheduled task, keeps one private app-server per
alias (`codex app-server --listen ws://127.0.0.1:<port>`), forwards that port
locally with `ssh -L`, and polls the hub every 400ms. Re-run the installer to
change hosts or the token; `-Uninstall` removes the task.

`-HubSshAlias` is optional but strongly recommended when the public hostname is
served through a Cloudflare tunnel: the agent keeps its own `ssh -L` to the hub
and sends control frames over that forward. A round trip to the origin is a few
milliseconds instead of the tunnel's multipath TTFB, which is what made
`thread/*` RPCs look like timeouts. The relay restarts automatically every
minute if it dies, and the public URL is still the only address the browser
needs.

Design notes:

- The desktop app's daemon accepts one client, so the agent never attaches to
  it. It starts its own app-server, which shares `~/.codex` history instead.
- Read-only RPCs are replayed once if the tunnel stalls; interrupt and steer
  are never replayed.
- Sessions owned by the desktop app are observable but not interruptible; see
  the control table above.

## Hosted mode: one outbound agent per machine

No SSH and no inbound port are required. Install an agent on each machine, give
it the same hub token, and let `local` be its only host:

```bash
bash agent/install-agent.sh \
  --hub https://hub.example.com \
  --token <token from Settings -> Agents> \
  --hosts local
```

The agent starts a private `codex app-server` on that machine, shares the
existing `~/.codex` history, dials the hub over HTTPS, and registers one host.
On Linux it installs a systemd user service; `loginctl enable-linger "$USER"`
makes it survive logout. macOS and containers can use `--service none` and run
the printed command under their own supervisor.

On Windows, `pwsh -File agent/install-agent.ps1 -Hosts local -Token <token>`
installs the same outbound-only shape as a per-user logon task.

This is the shape to ship for a hosted or open-source deployment: the hub never
holds SSH keys, users never open a port, and every machine needs only Node 22,
the Codex CLI, and an agent token. Keep the agent control loop on a direct TLS
origin; a Cloudflare Tunnel in front of the hub is for the browser entry point,
not for the 250ms control poll. The optional `--hub-ssh-alias` relay exists for
the homelab setup above and is not needed here.

## Security notes

- Password hashing uses scrypt, session cookies are HMAC-signed, login is rate
  limited, and every host lookup is scoped to the authenticated user.
- Host configuration never stores Codex credentials. SSH access uses the hub
  machine's own keys/agent.
- Media is streamed through an authenticated route; the browser never receives
  a `file://` URL or an unrestricted filesystem path.
- Serve the hub over TLS (nginx, Caddy, Tailscale) before exposing it publicly.

See `docs/DEPLOY.md` for the tencent deployment.
