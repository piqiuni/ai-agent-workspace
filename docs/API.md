# codex-hub API contract (v1)

All endpoints are JSON. Authentication is a signed session cookie set by
`POST /api/auth/login` (`ch_session`). Every `/api/*` route except the auth
routes requires that cookie. A user may only ever see hosts and sessions owned
by that user; ownership is checked server-side on every request.

## Auth

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| POST | `/api/auth/login` | `{ username, password }` | `{ user: { id, username, role } }` |
| POST | `/api/auth/logout` | - | `{ ok: true }` |
| GET | `/api/me` | - | `{ user: { id, username, role } }` |

## Users (admin only)

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| GET | `/api/users` | - | `{ users: [{ id, username, role, createdAt }] }` |
| POST | `/api/users` | `{ username, password, role? }` | `{ user }` |
| DELETE | `/api/users/:id` | - | `{ ok: true }` |
| POST | `/api/users/:id/password` | `{ password }` | `{ ok: true }` |

## Hosts

`kind` is one of:

- `local`: run `codex app-server proxy` on the hub machine (uses the local
  non-elevated Codex daemon socket).
- `ssh`: run `codex app-server proxy` through SSH on a dev machine.
- `ws`: connect directly to an already running `codex app-server --listen ws://...`
  (used for local development/testing).

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| GET | `/api/hosts` | - | `{ hosts: [Host] }` |
| POST | `/api/hosts` | HostInput | `{ host: Host }` |
| PATCH | `/api/hosts/:id` | Partial<HostInput> | `{ host: Host }` |
| DELETE | `/api/hosts/:id` | - | `{ ok: true }` |
| POST | `/api/hosts/:id/probe` | - | `{ ok, detail, codexVersion?, latencyMs }` |

```ts
type HostInput = {
  name: string;
  kind: 'local' | 'ssh' | 'ws';
  // ssh
  sshTarget?: string;      // e.g. "tencent" (ssh config alias) or "ubuntu@1.2.3.4"
  sshPort?: number;        // optional, default from ssh config
  sshKeyPath?: string;     // optional, server-side absolute path
  // ws
  wsUrl?: string;          // e.g. "ws://127.0.0.1:8811"
  // common
  codexHome?: string;      // optional remote CODEX_HOME
  codexBin?: string;       // optional remote codex binary
  proxySocket?: string;    // optional app-server control socket path
}

type Host = HostInput & {
  id: string;
  status: 'unknown' | 'online' | 'offline' | 'auth-required';
  lastSeenAt: number | null;
  error: string | null;
  serverVersion: string | null;
};
```

### Agents

An agent is a per-user service that dials the hub and exposes Codex histories.
It can run on every machine with `local` as its only host, which needs no SSH
and no inbound port, or on one workstation that reaches dev machines through
its own SSH config. Hosts created by an agent appear as `kind: "agent"` and
cannot be created through `POST /api/hosts`.

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| GET | `/api/agents` | - | `{ agents: [{ id, name, online, hosts, lastSeenAt }] }` |
| POST | `/api/agents` | `{ name }` | `{ agent, token }` (token shown once) |
| DELETE | `/api/agents/:id` | - | `{ ok: true }` (revokes the token and its hosts) |

Transport is plain HTTPS so it survives tunnels and proxies:

```
POST /api/agent/poll     Authorization: Bearer <token>
     -> { agentId, frames: [...], needHello }
POST /api/agent/events   Authorization: Bearer <token>
     body { frames: [hello | host | rpcResult | notify | srvReq | tailResult] }
```

`agent/install-agent.sh` installs the outbound-only shape on Linux and macOS;
`agent/install-agent.ps1` does the same on Windows. The hub never receives SSH
keys or opens a connection to a dev machine.

## Sessions

A session id is the Codex thread id. `status` is derived from thread status
(`running`, `waiting`, `idle`, `error`) and never from local guesses alone.

| Method | Path | Query | Response |
| --- | --- | --- | --- |
| GET | `/api/hosts/:id/sessions` | `limit`, `cursor`, `search`, `live=1` | `{ sessions: [SessionSummary], nextCursor }` |
| GET | `/api/hosts/:id/sessions/:sid` | `turns`, `itemsView` | `{ session, turns: [Turn], nextCursor }` |
| GET | `/api/hosts/:id/projects` | - | `{ projects: [{ id, name, roots }] }` |
| GET | `/api/hosts/:id/models` | - | `{ models: [{ id, displayName, isDefault, supportedReasoningEfforts }] }` |
| GET | `/api/hosts/:id/sessions/:sid/stream` | SSE | `event: snapshot / turn / item / status / approval / error` |
| POST | `/api/hosts/:id/sessions/:sid/messages` | body | `{ ok, mode, turnId?, queued? }` |
| POST | `/api/hosts/:id/sessions/:sid/interrupt` | `{ turnId? }` | `{ ok }` |
| POST | `/api/hosts/:id/sessions/:sid/approvals/:approvalId` | `{ decision }` | `{ ok }` |

```ts
type SessionSummary = {
  id: string;
  title: string;
  cwd: string | null;
  projectId: string | null;
  source: string | null;
  updatedAt: number | null;
  createdAt: number | null;
  status: 'running' | 'waiting' | 'idle' | 'error' | 'unknown';
  model: string | null;
  preview: string | null;
  liveOwner: 'hub' | 'external' | null;
};

type Turn = {
  id: string;
  status: string;
  startedAt: number | null;
  completedAt: number | null;
  items: Item[];
};

type Item = {
  id: string;
  type: string;          // userMessage | agentMessage | reasoning | commandExecution | fileChange | mcpToolCall | image | video | ...
  text?: string;
  images?: MediaRef[];
  videos?: MediaRef[];
  media?: MediaRef[];
  raw?: unknown;         // original protocol item, kept for detail views
};

type MediaRef = {
  kind: 'image' | 'video' | 'file' | 'audio';
  url: string;           // hub URL, already authenticated
  path?: string;         // host path (never rendered as a link target)
  mime?: string;
  name?: string;
  bytes?: number;
};
```

The session detail route answers with `warning: string | null`. When turn
metadata is slow the hub still returns the transcript built from
`thread/timeline/list`; it no longer fails the whole request.

`POST .../messages` accepts optional `model`, `effort` and `permission`
(`default | readonly | workspace | full`). Permission only applies to the new
turn; it never changes what the desktop app has open.

## Media

| Method | Path | Query | Response |
| --- | --- | --- | --- |
| GET | `/api/hosts/:id/media` | `path`, `cwd` | binary stream with `Content-Type`, `Accept-Ranges: bytes` |
| POST | `/api/hosts/:id/media` | multipart `file` | `MediaRef` for a host-side copy |

Media URLs are minted by the hub and are scoped to the authenticated user and
the host they belong to. The browser never receives a `file://` URL.

## Antigravity (AGY)

Hosts whose agent advertises the `agy` provider expose their Antigravity CLI
conversations without going through the Codex app-server. Conversation ids are
prefixed with `agy:` in session lists and SSE payloads; the routes accept either
form. Every route is authenticated and scoped to the host owner.

| Method | Path | Query / body | Response |
| --- | --- | --- | --- |
| GET | `/api/hosts/:id/agy/conversations` | `search`, `refresh=1`, `internal=1`, `empty=1` | `{ conversations: [AgyConversation], warning }` |
| GET | `/api/hosts/:id/agy/conversations/:cid` | - | `{ session, turns }` |
| GET | `/api/hosts/:id/agy/conversations/:cid/stream` | SSE | `meta / snapshot / item / turn / status / warning` |
| POST | `/api/hosts/:id/agy/conversations/:cid/messages` | `{ text }` | `{ ok, mode: "start" }` |
| POST | `/api/hosts/:id/agy/conversations/:cid/interrupt` | - | `{ ok }` |

The Windows agent keeps one `agy --conversation <id> --input-format stream-json
--output-format stream-json` process per open conversation. `step_update`
deltas are forwarded as `item` events; `result` closes the turn. Concurrent
sends return HTTP 409, ids are UUID-checked, and text is capped at 20 KB.
Internal and zero-step trajectories are hidden unless `internal=1` / `empty=1`
is requested.

`live=1` asks the hub to resolve the newest turn status for the first twelve
sessions (uses `thread/turns/list`), which makes the sidebar show running
sessions instead of the cheap persisted `thread.status`.

Files are read through the host's own app-server (`fs/readFile`) so Windows
paths, POSIX paths and tunneled `ws` hosts all resolve against the machine that
owns the file, not against the hub machine.

## Web service mapping

A mapped service forwards HTTP requests through the agent to a dev server on the
host's `127.0.0.1:<port>`. The agent makes local requests directly (Node fetch)
or runs the fixed Python proxy over its SSH forward for remote private-mode
hosts; the hub never needs SSH credentials itself.

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| GET | `/api/hosts/:id/services` | - | `{ services }` |
| POST | `/api/hosts/:id/services` | `{ port, label? }` | `{ service: { id, url, ... } }` |
| DELETE | `/api/hosts/:id/services/:sid` | - | `{ ok: true }` |
| any | `/svc/:sid/*` | raw | proxied response |

The proxy is authenticated with the hub session cookie and keeps requests on the
target host's loopback. Root-relative requests (`/assets/app.js`, `/api`) from a
proxied page are routed to the same service through its Referer; hub routes
without that Referer keep working normally.

Path mapping shares the hub origin. Do not map untrusted applications this way:
the proxied page can access same-origin hub APIs and set cookies on the hub
origin. A wildcard service subdomain with its own cookie scope is the hosted
mode.

WebSocket upgrades are mapped too, which covers Vite HMR and socket.io-style
services. `/svc/:sid/*` authenticates with the hub session cookie; a service
subdomain authenticates with its `ch_service` token. The hub mirrors frames to
the agent over the same authenticated control channel, and the agent dials the
service on `127.0.0.1:<port>`, directly or through a cached `ssh -L` forward.
This requires an agent host; `local` and `ssh` hosts still proxy HTTP only.

For hosted subdomains, add a Cloudflare Tunnel wildcard route (for example
`*.hmilab.site` to the hub, while keeping the exact public hostnames) and set
`CODEX_HUB_SERVICE_DOMAIN=hmilab.site`. Each service then gets a
`https://<hostLabel>.hmilab.site/?token=<token>` URL. The first request sets an
HttpOnly `ch_service` cookie scoped to that subdomain; assets and `/api` calls
use the cookie without forwarding the hub `ch_session` cookie.

## SSE conventions

`GET /api/hosts/:id/sessions/:sid/stream` emits:

```
event: snapshot      data: { session, turns }
event: item          data: { turnId, item }
event: turn          data: { turnId, status }
event: request       data: { id, method, params }   # approval / user input
event: status        data: { threadId, status }
event: notification  data: { method, params }       # other protocol events
event: error         data: { message }
```

The stream is resumable: the client sends `Last-Event-ID`; the hub replays the
last 200 events it retained for that thread. Snapshots are authoritative reads
and are emitted when any turn id, status or item text length changes, so a long
streaming message keeps growing on screen without a full re-render.
