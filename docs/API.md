# codex-hub API contract (v1)

All endpoints are JSON. Authentication is a signed session cookie set by
`POST /api/auth/login` (`ch_session`). Every `/api/*` route except the auth
routes requires that cookie. A user may only ever see hosts and sessions owned
by that user; ownership is checked server-side on every request.

Project execution history, session association, start-work idempotency and the
WorkItem archive overlay are documented in [Project execution history](project-run-history.md).

Project review preview, explicit confirmation and source conflict behavior are
documented in [Review drafts](pm-review-drafts.md).

Provider, Display, and End-to-end speed fields and their ordered-event adapter
contract are documented in [Trusted TPS metrics](trusted-tps-metrics.md).

## Product health

`GET /api/health` is unauthenticated and returns
`{ ok: true, product: "ai-agent-workspace", version: "<product version>" }`.
`version` is deployment metadata, not request input. It is resolved in this
order: `CODEX_HUB_VERSION` from the process supervisor, `version.json` stamped
into the packaged Gateway resource root by `prepare:tauri-gateway`, then the
repository `package.json`. `"unknown"` means no readable descriptor was found;
callers must not treat it as a build identity.

## Web UI asset root

The bundled browser UI is resolved relative to the Gateway installation, not
the process working directory. Source builds use `web/dist`; packaged resources
use the sibling `web` directory. `CODEX_HUB_WEB` remains the explicit override,
relative overrides are resolved from the launch directory, and startup fails
before listening when the override does not contain `index.html`.

## Admin diagnostics

- `GET /api/diagnostics/memory` (`requireAdmin`): returns `localIpc`, `memory` (including `idleLocalConnections` local+SSH counts and `acpSessions` pool counts), integer-only `db` storage metrics (`autoVacuumMode`, `pageSize`, `pageCount`, `freelistCount`, `freelistBytes`, `dbBytes`, `walBytes`), and `runtime` event-loop/slow-request snapshot.
- `GET /api/diagnostics/runtime` (`requireAdmin`): returns `{ ok: true, runtime, db }` with event-loop delay percentiles (`p50`, `p95`, `p99`, `max`), RSS/heap counters, `inFlightHttp`, `activeSseStreams`, and rate-limited redacted `recentSlowRoutes` (route template only, zero query/body/PII). Unauthenticated callers receive `401`; non-admin users receive `403`.
- Read-only hot endpoints (`/api/usage/overview|hosts|sessions`, `/api/hosts/:id/files`, `/api/hosts/:id/workspace-entries`, `/api/hosts/:id/sessions/:sid/files`, `/api/hosts/:id/config/inventory`) use tenant-keyed in-process SWR/single-flight caches while keeping `Cache-Control: no-store`. Mutations are never cached or replayed.
  - `GET /api/usage/overview` includes an additive `byHost?: Array<{ hostId, hostName, sessionsCount, totalTokens, totalKnownCostUsd }>` array sorted by `totalTokens` descending.
- `429 resource_exhausted` is returned when ACP (AGY) global or per-Host session pools are full and no idle session can be evicted via LRU.
`version` is deployment metadata, not request input. It is resolved in this
order: `CODEX_HUB_VERSION` from the process supervisor, `version.json` stamped
into the packaged Gateway resource root by `prepare:tauri-gateway`, then the
repository `package.json`. `"unknown"` means no readable descriptor was found;
callers must not treat it as a build identity.

## Desktop local owner mode

In Tauri-managed desktop loopback deployments (`CODEX_HUB_MANAGED=1`, `effectiveRemoteSecurityMode === "loopback-dev"`, and `SOVREL_REQUIRE_LOCAL_AUTH` not set to `1`), the Gateway operates in cookie-free **local-owner** mode (no local login wall, no setup wall, no 30-day session expiry):

- `GET /api/me` and `GET /api/auth/me` return `{ user: { id, username, role }, authMode: "local-owner" | "session" }`. Existing primary admin accounts are reused in-place; empty DBs silently create an internal `local` admin account whose password hash (`local-unassigned`) cannot authenticate remotely.
- `GET /api/auth/setup-status` returns `{ required: false, localOwnerMode: true }` in local-owner mode.
- Loopback browser boundary middleware enforces strict `Host` allowlisting (`127.0.0.1` / `localhost` / `[::1]`, blocking DNS rebinding), `Sec-Fetch-Site` (`same-origin` / `none`), `Origin` (rejecting `null` and cross-origin/cross-port pages; allowing same-origin, local Vite `:5173`, and exact `tauri://localhost`), and `Referer`, and sets `Cross-Origin-Resource-Policy: same-origin`. Rejected requests return `403` (`local_host_rejected`, `local_fetch_site_rejected`, `local_origin_rejected`, `local_referer_rejected`).
- Unmanaged, non-loopback, `remote-secure`, or `SOVREL_REQUIRE_LOCAL_AUTH=1` deployments continue requiring `ch_session`, with automatic sliding renewal when remaining TTL falls below half of `CODEX_HUB_SESSION_TTL_MS`.

## Errors, ownership, and operation IDs

API errors use `{ error, code, operationId? }`. The human-readable `error` field
is retained for existing clients; `code` is the stable value clients should use
for branching. Malformed JSON and unknown `/api/*` paths also return this JSON
shape instead of Express's default HTML response.

| HTTP status | Default code |
| --- | --- |
| 400 | `validation_failed` |
| 401 | `unauthenticated` |
| 403 | `forbidden` |
| 404 | `not_found` |
| 409 | `conflict` |
| 413 | `payload_too_large` |
| 415 | `unsupported_media_type` |
| 429 | `rate_limited` |
| 502, 503, 504 | `upstream_failed` |
| other 5xx | `internal_error` |

Operation-specific codes are `invalid_operation_id`,
`idempotency_key_reused`, `operation_in_progress`, and
`operation_outcome_unknown`.

For authenticated JSON mutations under `/api/users`, `/api/agents`, `/api/hosts`,
`/api/projects`, `/api/workspaces`, and `/api/sessions`, clients may send
`Idempotency-Key` with a UUID. The key is scoped to the authenticated user and
bound to the HTTP method, URL, and canonical request body:

- Repeating a completed operation with the same key and request replays the
  saved HTTP status and JSON body, with `Idempotency-Replayed: true`.
- Reusing a key with a different request returns 409
  `idempotency_key_reused`.
- A duplicate while the first request is active returns 202 with
  `state: "in_progress"` and `Retry-After: 1`.
- If the process stopped while an operation was pending, a later retry returns
  409 `operation_outcome_unknown` with `state: "outcome_unknown"`. The operation
  is not replayed; reconcile it with the target before starting a new operation.
- Records are user-scoped and eligible for opportunistic pruning after 30 days.
  A caller that retries must reuse the same key; generating a new key creates a
  new operation.

The client generates a key for eligible mutations. Creating an Agent and
creating a service mapping are excluded because their responses contain
bearer-style credentials; command execution is excluded because arbitrary
stdout/stderr may contain sensitive data. Those responses must not be persisted
in the operation journal. Request fingerprints are keyed so password-bearing
request bodies are not represented by an unkeyed digest. Non-JSON bodies,
including multipart media uploads, also bypass this contract.

`SessionSummary.liveOwner` remains the compatible active-writer hint
(`hub | external | null`). The additive `ownership` field describes session
control ownership independently: `hub-owned`, `native-external`,
`linked-readonly`, or `unknown`. A loaded thread is not ownership evidence:
opening multiple read-only windows does not create a Hub owner. External
ownership is bounded by `externalActivity.observedAt` / `expiresAt` from an
actual writer-lock, Paseo metadata, or transcript-growth observation. Canonical
`idle` / `error` status always clears `externalBusy` and `liveOwner`.

The shared Provider vocabulary defines IDs (`codex`, `agy`, `claude-code`),
capability names, availability, version, and per-capability
`supported | unsupported | unknown` values. Runtime descriptors are available
from `GET /api/providers` (all user Hosts) and
`GET /api/providers/:provider?hostId=...` (one Provider on one Host).
`Host.providers` is the Host-level Provider allowlist: omitted means all,
`[]` means none, and any explicit list is authoritative across descriptors,
probes, refresh, Host status, Quick Window, and session creation. It is not a
capability grant. Descriptors for Providers outside this allowlist are omitted;
a direct descriptor or probe request returns
`409 { code: "provider_disabled" }` before touching the Provider. Descriptors
are conservative metadata and do not authorize writes.
`availability` describes whether the configured adapter supports the target;
`runtimeStatus` is separate (`unknown`, `online`, `offline`, `auth-required`).
Reads do not launch providers or open connections. For Codex, `online` and
`version` come from a current app-server handshake, directly or via a live
Agent announcement. That handshake does not prove account authentication or
tool permissions. An Agent disconnect can establish `offline` for AGY, but
its Codex handshake cannot establish an AGY version or reachability. Claude
metadata discovery does not establish a running Claude CLI.
`discover` covers indexed session metadata; `read` means full session
transcript access. Claude Code currently supports `discover` but not `read`.
`imageInput` reports whether the structured Composer can send image
attachments for the selected Provider; callers pass `sessionId` to scope it to
an active ACP mode (`GET /api/providers?hostId=...&sessionId=...`).
Both list forms include `hostId` on every descriptor so clients can bind it
to the selected host. A host outside the current user's scope returns 404.

Provider CLI presence is a separate, explicit probe:
`POST /api/hosts/:id/providers/:provider/probe`. It runs one bounded,
read-only `<cli> --version` on a local or SSH Host and returns
`availability: 'available' | 'missing' | 'unsupported' | 'unknown'`.
`missing` means the configured executable was not found, `unsupported` means
this Host/Provider has no CLI probe contract (AGY/Claude Code require an
explicit binary), and `unknown` covers timeouts, SSH reachability failures,
or an unclassified exit. The command is fixed and never writes on the
target. The JSON body is optional: `{ force?: boolean }`. Omitting it or
sending `true` forces a fresh bounded probe; `force: false` reuses a valid
60-second cache entry and only launches the CLI when no cache exists. A
Provider outside `Host.providers` returns `409 provider_disabled`.
Concurrent probes for the same user/Host/Provider share one subprocess.
Changing Host configuration advances that Host's probe epoch, so cached and
in-flight results from the old configuration are never reused. GET
descriptors stay passive and surface the cached result as `probe`; they never
launch a CLI probe. `probe` is additive and may be `null` until an explicit
probe has run; it does not change descriptor `availability` or capability
grants. A disabled Host returns `409 conflict/disabled`, and a WS or Agent
Host returns `409 conflict/unsupported` before any probe runs. The route is a
repeatable diagnostic and is not wrapped by `Idempotency-Key` operation
replay.

For Codex on a `local` or `ssh` Host, a successful `--version` probe is
followed by one bounded `<cli> login status`. `loginStatus` is
`authenticated` (a positive logged-in message), `unauthenticated` (a
not-logged-in message, even when the CLI exits 0), or `unknown`; it is `null`
for other Providers and skipped probes. A bare exit 0 without a recognizable
status is not treated as authenticated. It reports CLI login state only, never
model or network reachability, and raw CLI output is never returned.

`availability: "missing"` means the Host actually ran the CLI lookup and did
not find it. On an SSH Host, a Gateway-side failure to start the local `ssh`
executable is `availability: "unknown"` (the remote CLI was never checked), so
the UI does not send the user to install Codex on the wrong machine.

## Stable entity identities

`Project`, `Workspace`, `Conversation`, and `ConversationFork` are the shared
domain contract for the project-first index:

- `Project.id`, `Workspace.id`, and `ConversationFork.id` are opaque UUIDs
  generated once and persisted. They are not derived from mutable names, paths,
  branches, or Git remotes.
- A workspace belongs to a stable `hostId`, has a host-canonical absolute
  `cwd`, and may belong to one logical `projectId`. Branch changes do not change
  its identity. A Git Worktree is a separate workspace with
  `kind: "worktree"` and an optional `parentWorkspaceId`.
- `Conversation.id` is `conversationIdentityKey(identity)`, a versioned,
  collision-resistant encoding of `[providerId, providerInstanceId, hostId,
  nativeId]`. A missing or blank provider instance is `default`. Project and
  workspace associations are deliberately excluded, so reclassification does
  not change conversation identity.
- A conversation may have `workspaceId: null` until its host-side path can be
  matched without guessing. Its logical Project is derived through the
  Workspace, not from a Provider's native project identifier.
- `ConversationFork.id` identifies the fork operation. It links the source
  conversation to its target Provider/instance/workspace and, once created, the
  target conversation. `kind` distinguishes a native Provider fork from a
  cross-Provider context fork; `state` distinguishes in-progress, ready, and
  failed outcomes.

The `GET /api/hosts/:id/projects` endpoint lists Provider-native
projects. `SessionSummary.nativeProjectId` names that value explicitly.
`SessionSummary.projectId` remains a deprecated compatibility alias for the
same Provider-native ID; it must never be interpreted as a logical Project ID.
Logical Project and Workspace records are persisted by the project-first index
and managed through the routes below. Existing native conversation histories
remain owned by their Provider; the UI associates them through explicit
Workspace path mappings without copying transcript data.

## Auth

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| POST | `/api/auth/login` | `{ username, password }` | `{ user: { id, username, role } }` |
| POST | `/api/auth/logout` | - | `{ ok: true }` |
| GET | `/api/me` | - | `{ user: { id, username, role } }` |
| GET | `/api/auth/remote-entry` | - | `RemoteEntryDescriptor` (authenticated) |
| GET | `/api/auth/device-pairing` | - | `DevicePairingDescriptor` (authenticated) |
| POST | `/api/auth/device-pairing` | - | `DevicePairingDescriptor` (201) / `409 pairing_intent_active` |

### Remote entry capability

`GET /api/auth/remote-entry` returns a read-only description of the current
browser/mobile entry boundary. It is authenticated, sends `Cache-Control:
no-store`, and never changes the bind address, session cookie, CSRF policy,
CSP, or Relay state.

```ts
type RemoteEntryDescriptor = {
  revision: 'remote-entry-v2';
  readOnly: true;
  gateway: {
    host: string;
    port: number;
    exposure: 'loopback' | 'all_interfaces' | 'specific_address';
  };
  boundary: {
    deploymentMode: 'loopback' | 'lan-http' | 'https-proxy' | 'tunnel' | 'unknown';
    bindMode: 'loopback' | 'non-loopback';
    scheme: 'http' | 'https' | 'unknown';
    forwardedProto: 'http' | 'https' | null;
    trustedProxies: boolean;
    csrfEnforced: boolean;
    cspSet: boolean;
    secureCookie: boolean;
  };
  entrypoints: {
    browser: 'same_spa';
    mobile: 'responsive_same_spa';
  };
  session: {
    cookieName: 'ch_session';
    httpOnly: true;
    sameSite: 'lax';
    secure: false;
    ttlSeconds: number;
  };
  headers: {
    referrerPolicy: 'no-referrer';
    frameOptions: 'SAMEORIGIN';
    contentTypeOptions: 'nosniff';
  };
  csrf: { status: 'not_enforced'; detail: string };
  csp: { status: 'not_set'; detail: string };
  relay: { status: 'not_configured'; detail: string };
  warnings: string[];
};
```

The descriptor records the current implementation rather than a release
promise. `exposure` classifies `HOST` as loopback, all interfaces, or a
specific address. `boundary.deploymentMode` is derived per request from the
bind, the socket protocol, and normalized `X-Forwarded-Proto` /
`X-Forwarded-Host` headers; it is observational and never accepted from query
or body input. `forwardedProto` is reported without raw headers, and
`trustedProxies` reflects whether Express trusts proxy headers. The session
cookie remains non-Secure, so `secureCookie` is false even behind TLS.
Non-loopback binds, LAN HTTP transport, non-Secure cookies, missing CSRF, and
missing CSP produce explicit warnings. No Relay is created or joined, and the
descriptor does not open a public port or enable a deployment mode.

### Device pairing intent

`GET /api/auth/device-pairing` and `POST /api/auth/device-pairing` are
authenticated metadata endpoints for a future remote-device pairing flow. They
never create a session, set or modify the `ch_session` cookie, grant Host
access, or create a public entrypoint or Relay. `POST` mints one short-lived,
single-use pending code and returns `201`; a second `POST` while the intent is
still valid returns `409` with code `pairing_intent_active`. Both responses
carry `Cache-Control: no-store`.

```ts
type DevicePairingDescriptor = {
  revision: 'device-pairing-v1';
  readOnly: true;
  state: 'blocked' | 'pending_confirmation';
  autoAuthorize: false;
  authorization: {
    status: 'not_granted';
    requiresHumanConfirmation: true;
    grantsSession: false;
    grantsHostAccess: false;
  };
  sessionBoundary: {
    currentUserRequired: true;
    sessionCookie: 'ch_session';
    createsSession: false;
    modifiesCookie: false;
  };
  exposure: {
    publicBindCreated: false;
    entrypoint: 'none';
    relay: 'not_configured';
  };
  pending: {
    code: string;
    issuedAt: number;
    expiresAt: number;
    ttlSeconds: number;
    singleUse: true;
  } | null;
  blocked: { reason: 'no_pending_pairing_intent'; detail: string } | null;
  warnings: string[];
};
```

A pending code expires after 10 minutes and is stored in process memory only.
Consuming it retires the intent; this slice does not wire consumption to any
login, session, Host authorization, or device-revocation path. Treat `code` as
secret material and do not log it. `GET` without a pending intent reports the
explicit `blocked` state rather than implying that remote access is available.
The existing cookie, CSRF, CSP, and Relay posture is unchanged; use
`GET /api/auth/remote-entry` for those facts.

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
| POST | `/api/hosts/local-default` | - | `{ host: Host, created: boolean, restored: boolean }` |
| POST | `/api/hosts` | HostInput | `{ host: Host }` |
| PATCH | `/api/hosts/:id` | Partial<HostInput> | `{ host: Host }` |
| DELETE | `/api/hosts/:id` | - | `{ ok: true }` |
| POST | `/api/hosts/:id/probe` | - | `{ ok, detail, codexVersion?, latencyMs, code?, kind? }` |
| POST | `/api/hosts/:id/providers/:provider/probe` | `{ force?: boolean }` | `{ hostId, provider, availability, version, loginStatus, probedAt, expiresAt, error }` |
| GET | `/api/hosts/:id/telemetry` | - | `{ telemetry: HostTelemetry }` |
| GET | `/api/hosts/recommendation` | - | `{ generatedAt, recommendations: [HostRecommendation], excluded: [HostRecommendationExclusion] }` |
| GET | `/api/hosts/events` | optional `hostId`, `limit` | `{ events: [HostHistoryEvent], generatedAt }` |
| GET | `/api/sessions/failures` | optional `hostId`, `limit` | `{ failures: [SessionFailure], generatedAt }` |
| GET | `/api/sessions/activity` | optional `hostId`, `limit` | `{ running: [SessionActivity], runningCount, completions: [SessionActivity], generatedAt }` |
| GET | `/api/providers` | optional `hostId` | `{ providers: [{ hostId, provider, availability, runtimeStatus, version, capabilities, probe }] }` |
| GET | `/api/providers/:provider` | required `hostId` | `{ hostId, provider, availability, runtimeStatus, version, capabilities, probe }` |

`POST /api/hosts/local-default` is the explicit first-use recovery action. It
reuses the first Local Host or inserts `{ name: "Local", kind: "local" }` inside
one immediate transaction. If that Local Host was disabled, the route
re-enables it and reports `restored: true`; `created` stays `false`. Repeated
calls return the same Host and never create a second Local Host.

```ts
type HostInput = {
  name: string;
  kind: 'local' | 'ssh' | 'ws' | 'agent';
  // ssh
  sshTarget?: string;      // e.g. "tencent" (ssh config alias) or "ubuntu@1.2.3.4"
  sshPort?: number | null; // null clears on PATCH; optional, default from ssh config
  sshKeyPath?: string | null;            // server-side absolute path
  sshKnownHostsPath?: string | null;     // server-side known_hosts path
  codexSshTransport?: 'proxy' | 'managed-websocket' | null;
  // ws
  wsUrl?: string;          // e.g. "ws://127.0.0.1:8811"
  // common
  codexHome?: string;      // optional remote CODEX_HOME
  codexBin?: string;       // optional remote codex binary
  claudeBin?: string | null; // Claude Code binary; local-only PTY + local/SSH --version probe
  agyBin?: string;         // optional AGY binary; omitted means unsupported
  claudeHome?: string;     // optional local/SSH Claude Code data home; defaults to ~/.claude
  proxySocket?: string;    // optional app-server control socket path
  enabled?: boolean;       // default true; disabled Hosts are hidden from active work
  providers?: ProviderId[]; // Host allowlist; omitted means all, [] means none
}

type Host = HostInput & {
  id: string;
  status: 'unknown' | 'online' | 'offline' | 'auth-required' | 'disabled';
  // Host adapter-reported path semantics; read-only and never inferred from the
  // Gateway OS. Omitted adapter reports surface as unknown/unknown/null.
  platform: 'win32' | 'posix' | 'unknown';
  caseSensitivity: 'sensitive' | 'insensitive' | 'unknown';
  homePath: string | null;
  lastSeenAt: number | null;
  lastAttemptAt: number | null;   // when the Gateway last started a connection attempt
  lastErrorAt: number | null;     // when the last connection failure was observed
  errorKind: string | null;       // stable failure kind, see Host probe; null when healthy
  error: string | null;
  serverVersion: string | null;
};

type HostTelemetry = {
  status: 'fresh' | 'stale' | 'unsupported' | 'offline' | 'error';
  sampledAt: number | null;
  expiresAt: number | null;
  cpuPercent: number | null;
  load1: number | null;
  cpuCount: number | null;
  memory: { usedBytes: number; totalBytes: number; percent: number } | null;
  disk: { mount: string; usedBytes: number; totalBytes: number; percent: number } | null;
  gpu: null; // reserved for vendor-specific adapters
  lastAttemptAt?: number | null;
  durationMs?: number | null;
  refreshState?: 'fresh' | 'refreshing' | 'timeout' | 'error' | 'skipped';
  error: string | null;
};
```

Read-only Host collection uses three independent Gateway-wide lanes: telemetry,
Provider CLI probes and usage/quota work, each with at most two active tasks by
default. A response disconnect aborts the request's task; shared callers retain
their own result, and cancellation is propagated into remote child processes and
local scan workers. Expired telemetry can return its timestamped cache while one
background refresh runs; a timed-out refresh preserves the last successful
sample and records `refreshState: 'timeout'`. Recommendation sampling waits at
most 250ms before returning the cached/pending state. Local Codex, Claude and AGY
usage scans run off the Gateway event loop; their timeouts produce honest
warnings rather than blocking unrelated Hosts. Provider-account mutation
responses use the same bounded asynchronous rollout refresh as the account GET.
Agent telemetry uses a 5-second inner command timeout inside the 8-second outer
telemetry budget. Abort and timeout send an `execCancel` frame; the caller can
settle immediately, while the telemetry lane remains occupied until the Agent
returns an explicit `execCancelAck` with `terminated: true` or
`terminated: false` plus a reason. Only `terminated: true` completes the
cancellation. Failure, a missing acknowledgement after the bounded watchdog, or
a lost connection quarantines the failed process-tree handle, closes that
transport, rejects other pending work conservatively, and keeps the lane slot
reserved. A fresh Agent `instanceId` may establish normal ownership, but it
cannot clear capacity quarantine or release the reserved slot. Capacity returns
only after confirmed termination or an explicit operator recovery that records
the actor, reason and ownership/proof evidence. Every superseded or quarantined
`instanceId` remains retired; old instances cannot reclaim ownership after a
fresh instance connects.

Agent HTTP `poll` and `events` requests must carry
`x-sovrel-agent-instance`. WebSocket and HTTP transports are staged until an
authenticated `hello` binds their `instanceId`. Staged transports cannot evict a
healthy owner or consume its outbox; token-only and retired-instance polling are
rejected. At most eight staged transports are retained per Agent, with a
30-second inactivity TTL and oldest-transport eviction.
`x-sovrel-agent-instance` is a wire upgrade: Agents must be upgraded to send the
header on every poll, event-flush and disconnect request before Gateways begin
requiring it. Older Gateways ignore the extra header, whereas an enforcing
Gateway rejects headerless requests with `400 agent instance header is
required`, so upgrading the Gateway first would disconnect older Agents.

Ownership retirement, capacity quarantine, process handles, reserved holds and
recovery audit are stored in SQLite. Gateway restart hydrates this state and
rebuilds reserved lane capacity before accepting a new Agent transport; retired
IDs and unknown process handles are not reclaimed. The owner-only recovery
surface is `GET /api/agents/:id/capacity-quarantine` and
`POST /api/agents/:id/capacity-recovery`. Recovery requires owner session
authentication, `confirm: true`, a reason and ownership/proof evidence; Agent
Bearer tokens are rejected, and every accepted recovery appends an immutable
audit row before capacity is released.

Capacity fences are journaled before their ownership, quarantine, hold and lane
commit. If the atomic commit fails, all Host-probe lanes fail closed across
retries and restarts until the complete fence commits; memory-only reservations
and zero-row updates are never accepted.

`claudeBin` is per-Host configuration for the Claude Code executable, not a
capability grant. It is trimmed on POST/PATCH; input longer than 1,024
characters or containing C0 control characters (`\u0000` to `\u001f`) is
rejected with `400 { error: "claudeBin is invalid" }`. An explicit `null` or a
blank string clears a stored value on PATCH, and omitting the field leaves it
unchanged. `CODEX_HUB_CLAUDE_BIN` is the Gateway-wide default when a Host sets
none, on local and SSH alike; with neither configured, a local Host reports
Claude Code `terminal` as `unsupported`, and the explicit CLI probe answers
`unsupported` without running a command. A configured value feeds that Host's
bounded `--version` probe on `local` and `ssh` Hosts. The Claude Code PTY
itself is still local-only: an SSH Host rejects Claude terminal requests with
`409 conflict`, so `claudeBin` there never starts a process beyond the
read-only probe.

`errorKind: "auth-required"` also covers an explicit WebSocket HTTP 401 upgrade
and stable OpenSSH authentication failures (`Permission denied (...)`,
`Authentication failed`, `Too many authentication failures`). SSH stderr for the
stdio proxy and managed-websocket transports is read only for that
classification, bounded in memory, stripped of ANSI escapes, and never stored
or returned; the public errors are the fixed `ssh authentication failed` and
`ssh host key verification failed`. WS auth errors use the fixed
`websocket authentication failed`, without the URL or upgrade text. 403 and
generic network failures remain `unreachable`. Unknown or changed SSH host keys
surface `errorKind: "host-key"` with an actionable fixed detail while the Host
lifecycle status remains `auth-required`.

### Host lifecycle history

`GET /api/hosts/events` returns an append-only, bounded history of settled Host
transitions. The Gateway writes an event only when a real connection settles on
`online`, `offline`, or `auth-required`; repeated observations of the same
status are not recorded. History is pruned to the newest 200 events per Host.
The route is read-only: it does not probe, retry, or promote a Host to online.

`GET /api/sessions/failures` returns persisted Provider terminal turn failures.
The Gateway writes only an explicit app-server `turn/completed` notification
with `turn.status: "failed"`; interrupted, completed, missing, or stale session
snapshots never become failures. Duplicate notifications for the same
Host/thread/turn are ignored, history is bounded to 200 per Host, and the route
never reads a Provider session, probes, retries, or replays a turn.

`GET /api/sessions/activity` returns explicit turn observations persisted from
app-server notifications. `running` is a bounded list of `turn/started`
identities without a terminal event; `runningCount` is the exact `COUNT(*)` for
those rows and must not be derived from the bounded list. The 500-row history
prune applies only to non-running terminal rows, so it can never lower
`runningCount`. `completions` contains only `turn/completed` notifications with
`turn.status: "completed"`. A replayed start never overwrites a terminal row.
Transport close and Gateway restart move unfinished turns to `outcome_unknown`,
which is not a completion. Duplicate Host/thread/turn rows are coalesced, history
is bounded per Host, and the route never reads a session snapshot, probes a
Provider, retries, or invokes a turn.

```ts
type HostHistoryEvent = {
  id: string;
  hostId: string;
  hostName: string;
  hostKind: 'local' | 'ssh' | 'ws' | 'agent' | 'unknown';
  status: 'online' | 'offline' | 'auth-required';
  previousStatus:
    'unknown' | 'online' | 'offline' | 'auth-required' | 'disabled' | null;
  errorKind: string | null;   // stable probe kind on failures
  error: string | null;       // path-redacted, bounded to 500 chars
  at: number;
};
```

```ts
type SessionFailure = {
  id: string;
  hostId: string;
  hostName: string;
  hostKind: 'local' | 'ssh' | 'ws' | 'agent' | 'unknown';
  threadId: string;
  threadTitle: string | null; // opportunistic in-memory title, never fetched here
  turnId: string;
  status: 'failed';
  errorCode: string | null;   // explicit Provider TurnError label when string
  error: string | null;       // path-redacted, bounded to 500 chars
  at: number;
};
```

### Host recommendation

`GET /api/hosts/recommendation` answers only "which Host currently has the most
resource headroom for a human to pick?". It is read-only advice: it never
routes a task, migrates a session, changes a Host, or opens a Provider. The
client remains responsible for the explicit Host choice.

Only enabled `local`, `ssh`, and `agent` Hosts are candidates. Their existing
telemetry is sampled through the normal 15-second cache and bounded 8-second
collection; a Host whose last sample is outside `expiresAt` is stale even if its
status field still says `fresh`. Agent Hosts use the outbound connector, so a
non-Linux or unavailable Agent sample is excluded as `unsupported`/`offline`.
Disabled, WS, stale, offline and error Hosts are returned under `excluded` with
a stable `code`, never as healthy capacity.

```ts
type HostRecommendationTelemetry = {
  status: 'fresh' | 'stale' | 'unsupported' | 'offline' | 'error';
  fresh: boolean;
  sampledAt: number | null;
  expiresAt: number | null;
  ageMs: number | null;
};

type HostRecommendation = {
  hostId: string;
  name: string;
  kind: 'local' | 'ssh';
  status: 'unknown' | 'online' | 'offline' | 'auth-required' | 'disabled';
  rank: number;                 // 1-based, only over fresh Hosts
  score: number | null;         // 0..100 headroom; null when no metric exists
  reasons: Array<
    'fresh_telemetry'
    | 'best_headroom'
    | 'cpu_unknown'
    | 'cpu_pressure'
    | 'memory_pressure'
    | 'disk_pressure'
  >;
  signals: {
    cpuPercent: number | null;
    memoryPercent: number | null;
    diskPercent: number | null;
  };
  telemetry: HostRecommendationTelemetry;
};

type HostRecommendationExclusion = {
  hostId: string;
  name: string;
  kind: 'local' | 'ssh' | 'ws' | 'agent';
  status: 'unknown' | 'online' | 'offline' | 'auth-required' | 'disabled';
  code: 'disabled' | 'unsupported' | 'stale' | 'offline' | 'error';
  detail: string;
  telemetry: HostRecommendationTelemetry | null; // null before sampling
};
```

The score is `100` minus weighted utilization: CPU `0.5`, memory `0.3`, disk
`0.2`. When CPU is unknown (Windows has no load average), the remaining weights
become memory `0.6` and disk `0.4`, and `cpu_unknown` is reported. Hosts with
fresh telemetry but no usable metric keep a `null` score and sort last. Equal
scores break by name, then Host ID.

### Disabled Hosts

`enabled` defaults to `true`. Setting it to `false` is a control-plane state;
it does not delete configuration or provider history. A disabled Host is
described as `status: "disabled"` with `lastSeenAt`, `lastAttemptAt`,
`lastErrorAt`, `errorKind`, `error`, and `serverVersion` all `null`, and the
Gateway does not create a
`HostConnection` just to describe it.

Both operations below stop before connecting or sampling and return HTTP 409:

```json
// POST /api/hosts/:id/probe
{
  "ok": false,
  "disabled": true,
  "detail": "host is disabled",
  "latencyMs": 0,
  "code": "conflict",
  "kind": "disabled"
}

// GET /api/hosts/:id/telemetry
{
  "error": "host is disabled",
  "code": "conflict",
  "kind": "disabled"
}
```

Re-enabling the Host restores the normal probe/telemetry path.

Every other Host-scoped activity path refuses a disabled Host with the same
`409 { error: "host is disabled", code: "conflict", kind: "disabled" }` before
opening a transport, spawning a process, or touching Host files: session list
and read/write routes, media read/upload, service list/create/proxy, AGY routes,
and Codex terminal creation. Native terminal DELETE still releases an existing
PTY without reconnecting.

### Host probe

`POST /api/hosts/:id/probe` answers the diagnostic question "can the Gateway
connect to this Host right now?" A refused connection is therefore a normal
result: the endpoint returns **HTTP 200** with `ok: false`, a stable `kind`,
and a bounded, sanitized `detail`. It never returns raw provider stderr or
server-side paths. When Codex is disabled by `Host.providers`, the probe checks
only the enabled local/SSH Providers instead of claiming the Host is missing
Codex. A disabled Host still returns `409` (see above).

| `kind` | Meaning |
| --- | --- |
| `auth-required` | Provider or SSH layer requires authentication |
| `host-key` | SSH host key is unknown, changed, or failed verification |
| `unreachable` | Endpoint refused, closed, or could not be reached |
| `timeout` | Connection or initialization exceeded its deadline |
| `cli-missing` | Codex CLI or binary was not found on the Host |
| `protocol-error` | Transport opened but the Provider rejected the request |
| `internal` | Unclassified Gateway-side failure |

```json
// success
{
  "ok": true,
  "detail": "0.172.0",
  "codexVersion": "0.172.0",
  "latencyMs": 42,
  "lastErrorAt": null
}

// diagnostic failure (HTTP 200)
{
  "ok": false,
  "detail": "host could not be reached",
  "latencyMs": 42,
  "code": "upstream_failed",
  "kind": "unreachable",
  "lastErrorAt": 1770000000000
}
```

Probe is a read-only diagnostic and is excluded from idempotent write
handling; it never replays a cached probe result. `Host.error` in listings is
path-redacted for the same reason.

`lastErrorAt` is the time of the failed attempt that produced this result. It
stays `null` on a first successful probe and is never advanced by a replay.

### Host state timestamps

Host listings expose connection truthfulness alongside `status`:

- `lastSeenAt` is the last successful handshake. Agent Hosts report the Agent
  table's persisted heartbeat; the Gateway does not substitute `Date.now()`.
- `lastAttemptAt` is when the Gateway last started a connection attempt. It
  stays `null` until the first explicit `probe` or provider request, because
  connections are opened on demand.
- `lastErrorAt` and `errorKind` are set when a connection attempt fails or an
  established transport closes, and cleared on a successful handshake.

`errorKind` uses the same stable vocabulary as the Host probe (`auth-required`,
`host-key`, `unreachable`, `timeout`, `cli-missing`, `protocol-error`,
`internal`). It is `null` while healthy. These fields describe observed state
only; the Gateway does not run a background retry loop, so an idle Host shows
its last result rather than a live re-check.

SSH transport classification reads a bounded stderr tail only to recognize
stable OpenSSH authentication or host-key text and returns a fixed message; raw
stderr is never exposed or persisted. Managed-websocket SSH startup captures the
same bounded tail from its server and tunnel processes.

Non-Agent Hosts also expose `codexCompatibility`. It is the last bounded
app-server compatibility check, not an independently probed cache:

- `status: "checking"` while `initialize` is in flight;
- `status: "compatible"` only after the response identifies Codex with one
  unambiguous version and an absolute `codexHome`;
- `status: "incompatible"` with a stable `errorCode`, sanitized `message`, and
  concrete `nextAction` when initialization fails or the response is unusable.

`codexCompatibility` never contains `codexHome` or raw provider stderr. A Host
does not become `online` or report a connected Codex runtime while the report is
checking or incompatible. `transportConnected` can remain `true` on an
incompatible result so clients can distinguish a working SSH/WebSocket
transport from a provider-protocol failure.

Telemetry is read-only and cached by the Gateway for 15 seconds. Local Hosts
use the Gateway process's OS metrics; SSH Hosts run a bounded read-only
`/proc`/`df` command on the remote machine. Agent Hosts run the same bounded
script through the outbound Agent connector, so no inbound development-machine
port is needed; POSIX Agent platforms report `unsupported` when the script
identifies a non-Linux OS. The Windows Agent exec contract is not validated and
may report `offline`. WS Hosts return `unsupported`. A failed refresh returns
`stale` when a previous sample exists,
or `offline` when no sample has ever succeeded. Every sample includes its
sampling and expiry timestamps; clients must not treat an expired sample as
current.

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

## Logical projects and workspaces

All records are scoped to the authenticated user. A Project is a logical group;
a Workspace registers one absolute path on one Host and may be associated with
one Project. Multiple Workspaces on different Hosts can belong to the same
Project.

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| GET | `/api/projects` | - | `{ projects: [{ id, name, workspaces: [Workspace] }] }` |
| POST | `/api/projects` | `{ name }` | 201 `{ project: { id, name } }` |
| PATCH | `/api/projects/:id` | `{ name }` | `{ project: { id, name } }` |
| DELETE | `/api/projects/:id` | - | `{ ok: true }`; associated Workspaces remain and become unassigned |
| GET | `/api/workspaces` | - | `{ workspaces: [Workspace] }` |
| GET | `/api/workspaces/identity-audit` | - | Read-only same-Host conflict and cross-Host match diagnostics |
| POST | `/api/workspaces` | `{ hostId, cwd, projectId?, branch?, kind?, parentWorkspaceId? }` | 201 `{ workspace: Workspace }` |
| PATCH | `/api/workspaces/:id` | partial `{ projectId, branch, kind, parentWorkspaceId }` | `{ workspace: Workspace }` |
| GET | `/api/workspaces/:id/delete-impact` | - | Durable-reference snapshot, fingerprint, and verified-alias reparent targets |
| DELETE | `/api/workspaces/:id` | For referenced rows: `{ confirm: true, expectedFingerprint, reparentToWorkspaceId }` | `{ ok: true, deletion }`, or a transactional `409` reference snapshot |
| POST | `/api/workspaces/:id/verify` | - | `{ workspace: Workspace, verification: PathMapping }` |
| GET | `/api/workspaces/:id/preview` | - | `{ preview: WorkspaceReadOnlyPreview }` |

`cwd` must be an absolute path on the selected Host. A Workspace is unique by
its Host plus lexically canonical root (separator, `.`/trailing slash, and
Host-reported case rules). Project import, Paseo/SSH scans, and startup legacy
reconciliation reuse one canonical row instead of creating a second entry;
`POST /api/workspaces` still returns `409 conflict` for a duplicate. `kind` is
`checkout` or `worktree`; checkout Workspaces cannot
have a parent. A Worktree parent must exist on the same Host, and parent
relationships cannot contain cycles. Changing `branch` or Project association
does not change the Workspace ID; Host and `cwd` are immutable identity
locators, so moving a checkout requires creating a new Workspace mapping.

All runtime creators use one transactional create-if-missing operation,
including local/SSH Git worktrees, local and remote artifact scopes, terminal
registration, Paseo/vault import, and project import. The strict insert variant
uses the same canonical check instead of relying only on the exact-text unique
index. Reconciliation considers both registered `cwd` and a verified
`PathMapping.hostRoot` alias. Different Project owners, branches, parents, or
conflicting verified Host semantics remain conflicts; an old checkout/worktree
label difference may merge onto the verified Worktree row.

Identity used by creation, conflict detection, reconciliation, and destructive
operations is conservative. A Host with unknown platform uses the raw trimmed
path, so separator and case variants remain distinct. Known platform with
unknown case semantics normalizes platform separators but never folds case.
Only read-only verification-context diagnostics may use an explicitly named
path-shape fallback for legacy display.

Startup and Host-semantics updates move durable references in a savepoint
before removing a duplicate. Side chats, forks, media, delegation/runtime
records, project configuration, and child Workspaces are retained. A failed
reference update rolls back that group and is recorded in the reconciliation
journal; `GET /api/workspaces/identity-audit` reports `autoMergeAllowed: false`
and `previous_reference_conflict` for the exact unresolved Workspace set.
`cross_host_match` groups are diagnostic only and never merge.

Workspace cleanup is checked and applied in one immediate transaction. A
reference-free binding may be deleted directly. Otherwise an unconfirmed
`DELETE` returns `409 workspace_references_require_resolution` with the current
snapshot and fingerprint. The snapshot includes durable reference counts, child
IDs, same-Host reparent candidates, the Workspace revision, Host
platform/case/revision, and the current `PathMapping` revision, so changing
either verification or the reference set invalidates an older audit. Explicit
cleanup requires `confirm: true`, the exact fingerprint, and a
`reparentToWorkspaceId` that is a verified canonical alias of the source root
on the same Host. Compatible Project ownership is preserved or explicitly
rejected. Reparenting moves every durable reference, updates denormalized
`delegations.target_workspace_root` and `conversation_state.promoted_project_id`,
proves the source has no remaining references, and only then removes the source
row and its derived path verification. A constraint conflict rolls back the
whole operation; cascade deletion of execution history is never a fallback.

ADR 0009 reserves `workspace:<workspaceId>/<relative>` for clients that need a
Workspace-relative reference. `server/src/hostPath.ts` resolves that form
lexically using explicit Host semantics (`platform`, `caseSensitivity`,
`homePath`); it rejects bare paths, NUL bytes, `..` escapes, absolute-path
injection, wrong-platform shapes, device paths, and references to another
Workspace. Host descriptions now surface those semantics with `unknown`
defaults, but `HostInput` does not accept them: they are adapter-reported
internals, not browser-writable path authority. Local and SSH verification can
now persist a report; WS and Agent Hosts remain explicitly unsupported.

`POST /api/workspaces/:id/verify` asks the Host adapter for one bounded,
read-only report and persists it as a `PathMapping`. Local Hosts report the
Gateway's own canonical directory, platform, case sensitivity, and home path.
SSH Hosts ask the remote shell for `pwd -P`, `uname -s`, and `$HOME`. WS and
Agent Hosts answer `409 platform_unsupported` until they have a verified path
capability. The browser never supplies these fields. A failed check is recorded
as `state: "failed"` with a stable error code. Only a deterministic path
rejection (`invalid_path`, `path_unverified`, or `path_outside_scope`) may
revoke an existing verified mapping and delete its media refs. Transport,
authentication, capability, and other non-deterministic failures do not revoke
an existing verified mapping: the request still returns its error status and
code (for example `502 host_offline`), so callers must re-read
`GET /api/workspaces` to observe the preserved `state: "verified"` mapping. If
no verified mapping existed, the failed attempt may still be recorded as
`failed`. A successful check stores `state: "verified"` and `hostRoot`.

Workspace projections add a read-only `verificationContext` alongside the
persisted `verification` mapping. It distinguishes `verified`, `unverified`,
`missing_path`, `verified_on_other_host`, `host_offline`, `mapping_conflict`,
`failed`, `disabled`, `unsupported`, and `missing_host` without upgrading or
downgrading `PathMapping.state`. The directory preview carries the same
context inside `verification.context`; `verification.state` remains the
three-state persisted adapter value for API compatibility.

A late verification response cannot overwrite a newer result or a Host edit.
Both success and failure commits compare the Host `updatedAt`, the Workspace
identity and `cwd`, and the `PathMapping` fields captured before the bounded
probe with fresh reads. If any of them changed, the stale write is discarded:
a stale failure is not persisted, and a stale success returns
`409 { error, code: "conflict" }` without saving a mapping, updating Host path
semantics, or deleting media refs. A successful commit responds with the
surviving canonical Workspace and its current PathMapping after reconciliation
re-reads; it never returns the ID of a duplicate removed during the commit.
Freshness checking, mapping persistence, changed-root media invalidation, Host
semantics update, and duplicate reconciliation share one immediate transaction.
Any failure rolls the complete verification commit back. The route still only
records authorization evidence and never grants file, execution, media, or
cross-machine access by itself.

This route only records authorization evidence. It does not by itself grant
media reads, session execution, file writes, or cross-machine `@` authority.

`GET /api/workspaces/:id/preview` is a separate metadata-only diagnostic for
an unverified Workspace. It accepts no path input: the server uses the
Workspace's immutable `hostId` and registered `cwd` to ask a local or SSH Host
for at most 80 top-level directory entries. The response is explicitly
`readOnly: true`, `pathAuthority: "preview_only"` and
`writeAuthority: "none"`, and contains names, kinds, sizes and mtimes only --
never file contents. It cannot create a session, terminal, media authorization
or write, and it never upgrades `PathMapping.state`. Missing paths, disabled
Hosts, unsupported Host kinds and timeouts return stable error codes instead of
a fabricated empty directory.

```ts
type Workspace = {
  id: string;
  projectId: string | null;
  hostId: string;
  hostName: string | null;
  hostKind: 'local' | 'ssh' | 'ws' | 'agent' | null;
  cwd: string;
  branch: string | null;
  kind: 'checkout' | 'worktree';
  parentWorkspaceId: string | null;
  verification: PathMapping | null;
  verificationContext?: {
    state:
      | 'verified' | 'unverified' | 'missing_path' | 'verified_on_other_host'
      | 'host_offline' | 'mapping_conflict' | 'failed' | 'disabled'
      | 'unsupported' | 'missing_host';
    reasonCode: string | null;
    verifiedHostId: string | null;
    verifiedHostName: string | null;
    conflictingWorkspaceId: string | null;
  } | null;
};

type PathMapping = {
  id: string;
  hostId: string;
  workspaceId: string | null;
  localRoot: string | null;
  hostRoot: string | null;
  state: 'unverified' | 'verified' | 'failed';
  platform: 'win32' | 'posix' | 'unknown';
  caseSensitivity: 'sensitive' | 'insensitive' | 'unknown';
  homePath: string | null;
  verifiedAt: number | null;
  errorCode: string | null;
  error: string | null;
};
```

### Markdown memory scope

`GET /api/workspaces/:id/memory` returns a read-only descriptor and index for
one Workspace whose `PathMapping` is currently `verified`. It reads exactly
`AGENTS.md` and `PROJECT_MEMORY.md` from that mapping's root, at most 64 KiB
per file, and never lists other Workspaces. A missing mapping answers
`409 path_unverified`; local and SSH adapters can read, while WS and Agent
Hosts answer `409 platform_unsupported`.

The descriptor keeps three authorities separate:

- `AGENTS.md` is `kind: "rules"`, `authority: "instruction"`, precedence 1.
- `PROJECT_MEMORY.md` is `kind: "project_memory"`,
  `authority: "fact_and_decision"`, precedence 2.
- `MEMORY.md` is declared as `kind: "user_memory_index"`,
  `scope: "user"`, `readable: false`. This slice does not resolve a home
  directory, so the user index stays `status: "unresolved"`.

Every descriptor is `writable: false`, `automaticWrite: false`, and
`requiresHumanConfirmation: true`. The index projects `##` level-2 entries from
`PROJECT_MEMORY.md`; each usable entry must declare:

```md
## Entry title
- source: docs/progress.md
- date: 2026-11-29
- applies-to: memory scope
```

`status: stale` and `stale-reason: ...` mark outdated content for the user to
revise. Entries missing `source`, `date` or `applies-to`, or carrying an
invalid date, are excluded from `entries` and reported in `diagnostics`
instead of being guessed. Headings inside code fences are ignored.
`index.boundaries` fixes `crossProjectReads`, `crossHostReads`,
`userHomeReads`, `fileWrites`, and `providerCalls` to `false`.

```ts
type MemoryScopeResponse = {
  revision: 'memory-scope-v1';
  readOnly: true;
  writeAuthority: 'none';
  automaticWrite: false;
  computedAt: number;
  scope: {
    workspaceId: string;
    projectId: string | null;
    hostId: string;
    root: string;
    pathAuthority: 'verified_workspace';
  };
  documents: MemoryDocumentDescriptor[];
  index: {
    revision: 'memory-index-v1';
    computedAt: number;
    workspaceId: string;
    projectId: string | null;
    hostId: string;
    root: string;
    documents: Array<{
      kind: 'rules' | 'project_memory';
      relativePath: string;
      status: 'present' | 'missing' | 'unsupported' | 'error';
      bytes: number | null;
      truncated: boolean;
      entryCount: number | null;
      error: string | null;
    }>;
    entries: MemoryEntry[];
    diagnostics: MemoryEntryDiagnostic[];
    userIndex: {
      descriptor: MemoryDocumentDescriptor;
      status: 'unresolved';
    };
    boundaries: {
      crossProjectReads: false;
      crossHostReads: false;
      userHomeReads: false;
      fileWrites: false;
      providerCalls: false;
    };
  };
};

type MemoryEntry = {
  id: string;
  title: string;
  source: string;
  date: string;
  appliesTo: string;
  status: 'active' | 'stale';
  staleReason: string | null;
  line: number;
};
```

`POST /api/workspaces/:id/memory/diff-intent` accepts
`{ document, content }`, where `document` is `AGENTS.md` or
`PROJECT_MEMORY.md` and `content` is at most 64 KiB. It answers
`409 memory_write_blocked` with a line diff intention:

```json
{
  "code": "memory_write_blocked",
  "intent": {
    "revision": "memory-diff-intent-v1",
    "apply": "blocked",
    "writeAuthority": "none",
    "automaticWrite": false,
    "requiresHumanConfirmation": true,
    "currentReadable": true,
    "diff": { "changed": true, "lines": [] }
  }
}
```

No route in this slice writes, creates, renames, or deletes a Markdown file.
Diff lines are capped at 600 input lines per side and 400 output lines; larger
or unreadable documents report `truncated` without a line list.

## Sessions

A Provider-native session id is preserved. The existing host-scoped routes
continue to operate Codex sessions; AGY uses its native conversation routes.
The cross-provider index adds normalized Provider/Host/Workspace metadata and
Hub-owned read/archive state without modifying native histories.

| Method | Path | Query | Response |
| --- | --- | --- | --- |
| GET | `/api/hosts/:id/sessions` | `limit`, `cursor`, `search`, `live=1` | `{ sessions: [SessionSummary], nextCursor }` |
| GET | `/api/hosts/:id/sessions/:sid` | `turns`, `itemsView`, `fresh=1` | `{ session, turns: [Turn], nextCursor }` |
| GET | `/api/hosts/:id/projects` | - | `{ projects: [{ id, name, roots }] }` |
| GET | `/api/hosts/:id/models` | - | `{ models: [{ id, displayName, isDefault, supportedReasoningEfforts }] }` |
| GET | `/api/hosts/:id/sessions/:sid/stream` | SSE | legacy plus `event: snapshot / turn / item / status / usage / session_event / request-state / request / request-invalidated / error`, each progress event carrying `projection` |
| GET | `/api/hosts/:id/sessions/:sid/projection` | `cursor?` | `{ snapshot, events, nextCursor, cursorReset }` from the same ordered projection as SSE |
| GET | `/api/hosts/:id/codex/observer` | optional `threadId` | SSE `observer-descriptor` / `codex-observed`; read-only, no replay |
| GET | `/api/hosts/:id/requests` | - | `{ requests: [{ id, method, params, at }], connected, hostStatus, inventory }` |
| POST | `/api/hosts/:id/requests/:requestId` | native result | `{ ok }` for requests without a `threadId` |
| GET | `/api/hosts/:id/sessions/:sid/user-input` | - | `{ schemaVersion: 1, requests: [UserInputRequest], connected, hostStatus }` |
| POST | `/api/hosts/:id/sessions/:sid/user-input/:requestId` | `{ decision: "submit" \| "cancel", answers? }` | `{ ok, requestId, decision }` |
| POST | `/api/hosts/:id/sessions` | `{ provider, workspaceId?, model?, permission? }` | 201 `{ provider, sessionId, session }` |
| POST | `/api/hosts/:id/sessions/:sid/exec` | `{ command, workspaceId?, cwd? }` | `{ ok, exitCode, stdout, stderr, cwd, durationMs }` |
| POST | `/api/hosts/:id/sessions/:sid/messages` | `{ text, attachments?, mode?, model?, effort?, permission?, context?: { citationSnapshotIds } }` | `{ ok, mode, turnId?, queued? }` |
| POST | `/api/hosts/:id/sessions/:sid/interrupt` | `{ turnId? }` | `{ ok }` |
| GET | `/api/hosts/:id/sessions/:sid/input-control` | - | `{ managed, channel, state, operationId? }` |
| GET | `/api/hosts/:id/sessions/:sid/input-control/diagnose` | - | `{ threadId, readOnly, connected, hostStatus, activeTurn, queuedInput, pendingApprovals, pendingRequests, inputControl, blockers, handoffReady }` |
| POST | `/api/hosts/:id/sessions/:sid/approvals/:approvalId` | `{ decision }` | `{ ok }`; 404 stale; 409 `operation_outcome_unknown` |
| GET | `/api/agent-messages/targets` | `hostId?`, `providerId?`, `fresh=1` | `channel: "live-agent-message"`, target identities/generations, and separate `readOnlyContextMention: { readOnly: true }` |
| POST | `/api/agent-messages` | `{ messageId, target, mode: "queue"\|"steer"\|"interrupt", text, expectedTurnId? }` | 202 dispatch receipt; exact retries return the existing 200 receipt |
| GET | `/api/agent-messages/:messageId` | - | `{ message: AgentMessageRecord }` with separate delivery receipt and turn settlement |
| GET | `/api/agent-messages/:messageId/events` | `cursor?`, `connectionEpoch?`, `follow=1` | JSON event snapshot or SSE events fenced by generation and connection epoch |
| GET | `/api/sessions` | `host`, `project`, `provider`, `status`, `q`, `archived=0\|1\|all`, `limit` | `{ sessions, nextCursor, warnings }` |
| GET | `/api/sessions/search` | `q`, `host`, `project`, `provider`, `status`, `archived=0\|1\|all`, `includeContent=0\|1`, `limit`, `fresh=1` | `{ results: [{ session, score, matchedFields, snippet }], total, scannedContent, warnings }` |
| GET | `/api/sessions/naming/settings` | - | `{ settings, presets }` |
| PUT | `/api/sessions/naming/settings` | `{ settings }` or `{ app, projects }` (rules accept optional `modelEndpointId` & `modelId`) | `{ settings }` |
| POST | `/api/sessions/naming/preview` | `{ prompt, projectId?, hostId?, cwd?, provider?, rule? }` | `{ title, ruleSource, preset, matchedType, referencedActiveTitles, deduplicated }` |
| POST | `/api/sessions/naming/apply` | `{ provider, hostId, nativeId, prompt, projectId?, cwd?, force? }` | `{ applied, reason, title, ruleSource, preset, matchedType, referencedActiveTitles, deduplicated }` |
| GET | `/api/sessions/mentions` | same filters as `/api/sessions`; `limit<=100` | `{ mentions, warnings }` |
| POST | `/api/sessions/mentions/resolve` | `{ provider, hostId, nativeId, identityKey?, turns?, itemIds? }` | `{ citation }` |
| PATCH | `/api/sessions/state` | `{ provider, hostId, nativeId, identityKey?, archived?, readThroughAt? }` | `{ identityKey, archived, archivedBy, archivedByUnresolved, lastReadAt }` |
| GET | `/api/delegations` | - | `{ delegations }` |
| GET | `/api/delegations/queue` | - | `{ queue: { computedAt, entries, counts } }` |
| GET | `/api/delegations/:id` | - | `{ delegation }` |
| GET | `/api/delegations/:id/runtime` | - | `{ execution: null | <latest runtime> }`; read-only and user-scoped |
| POST | `/api/delegations` | `{ sourceAgentId, target: { providerId, hostId, workspaceId }, permission, acceptanceProfiles?, acceptanceCommands?, dependsOn?, timeoutSeconds? }` | 201 `{ delegation }` |
| POST | `/api/delegations/batch` | `{ sourceAgentId, sourceHostId?, sourceSessionId?, aggregationAgentId?, maxRounds?, steps: [{ stepId, target, taskText, permission, acceptanceProfiles?, acceptanceCommands?, timeoutSeconds?, dependsOnStepIds? }] }` + `Idempotency-Key` | 201 `{ review, plans, steps }`; 400 `validation_failed` / `duplicate_step_id` / `unknown_step_dependency` / `dependency_depth_exceeded`; 409 `dependency_cycle` / `provider_not_supported` |
| POST | `/api/delegations/:id/cancel` | - | `{ delegation }` |
| POST | `/api/delegations/:id/execute` | `{ executor: "fixture" }` | 201 `{ execution, operationToken }` |
| GET | `/api/delegations/:id/execution` | - | `{ execution }` |
| POST | `/api/delegations/:id/execution/cancel` | - | `{ execution }` |
| POST | `/api/delegations/:id/execution/cleanup` | - | `{ execution }`; 409 `execution_active` / `cleanup_*` |
| GET | `/api/delegations/:id/apply-preflight` | - | `{ preflight }`; 404 `not_found` |
| GET | `/api/delegation-reviews` | - | `{ reviews }` |
| GET | `/api/delegation-reviews/:id` | - | `{ review }` |
| POST | `/api/delegation-reviews` | `{ planIds, maxRounds?, aggregationAgentId? }` | 201 `{ review }` |
| POST | `/api/delegation-reviews/:id/confirm` | - | `{ review }`; 409 `conflict` / `review_plan_terminal` |
| POST | `/api/delegation-reviews/:id/cancel` | - | `{ review }` |
| GET | `/api/delegation-reviews/:id/controller` | - | `{ review, controller, aggregation }` |
| POST | `/api/delegation-reviews/:id/controller/advance` | `{ confirm: true, budget? }` | `{ review, controller, dispatched, skipped }`; 400 `confirmation_required`; 409 `review_confirmation_required` / `controller_terminal` / `budget_locked` |
| POST | `/api/delegation-reviews/:id/controller/cancel` | `{}` | `{ review, controller }`; 409 `controller_already_terminal` |
| POST | `/api/delegation-reviews/:id/controller/aggregate` | `{ reinject?: boolean }` | `{ review, controller, aggregation }` |

### Request inventory and handoff diagnosis

`GET /api/hosts/:id/requests` keeps its existing `requests`, `connected` and
`hostStatus` fields and adds an `inventory` projection over the same snapshot.
`inventory` contains `total`, `byCategory`, `byMethod` and `items`. Each item
carries the Hub request ID, exact Provider method, a fixed category,
`threadId` when the request names one, and the observed `at` timestamp.

Categories are fixed by the app-server protocol, not inferred from method text:
`approval` covers command, file-change, permissions, apply-patch and legacy exec
approvals; `user-input`; `elicitation`; `tool`; `auth`; `attestation`; and
`other` for an unrecognized method. Only command and file-change approvals are
actionable through the existing approval route. Every other request is
read-only here: the inventory route never responds to a request.

`GET /api/hosts/:id/sessions/:sid/input-control/diagnose` is a read-only
handoff observation. It calls Codex `thread/read` and `thread/queue/list`,
reads the Hub's current pending requests for that thread, and returns the
current input-control owner plus `activeTurn`, `queuedInput`,
`pendingApprovals`, the same `pendingRequests` inventory, and `blockers`.
Blockers identify an unmanaged session, an unknown previous write outcome, a
busy/changing owner, an active turn, queued input, and each pending request
ID. `handoffReady` is true only when no blocker exists.

The diagnose route never begins a handoff, switches or transfers input
control, resumes a thread, answers an approval/elicitation, or starts a turn.
It is observation only and sets `Cache-Control: no-store`.

### Agent user-input and elicitation

`GET /api/hosts/:id/sessions/:sid/user-input` projects the pending Codex
`item/tool/requestUserInput` and `mcpServer/elicitation/request` requests bound
to exactly that thread. The versioned `UserInputRequest` projection contains
`requestId`, `hostId`, `sessionId`, `providerId`, `sourceMethod`, one of
`confirm | select | multiselect | text | form`, bounded plain-text
`fields`, `expiresAt`, and an explicit `supported` flag. Unknown schemas and
external-URL elicitations are returned with `supported: false` and no fields;
the UI never opens the URL or guesses a response.

`POST /api/hosts/:id/sessions/:sid/user-input/:requestId` accepts only
`decision: submit | cancel` plus answers keyed by the projected field IDs.
The route re-reads the pending request, verifies that its `threadId` matches
the session URL, validates option IDs and text bounds, and writes one response
to the original transport. A second write returns `404 stale`. Codex
`requestUserInput` answers are returned as
`{ answers: { [questionId]: { answers: [string] } } }`; MCP elicitation
answers use `{ action: "accept", content: { ... }, _meta: null }` or
`{ action: "cancel", content: null, _meta: null }`. Codex user-input requests
cannot be canceled without an answer and return `409 unsupported_cancel`.

The response never goes through the generic approval endpoint, never accepts a
browser-selected transport or provider, and is not replayed after an
`operation_outcome_unknown`.

The index scopes all discovery and state to the authenticated user's Hosts.
`archived=0` is the default, `archived=1` lists archived entries, and `all`
includes both. `q` filters title, preview, cwd, native ID, and Host name.
Warnings identify a Host/Provider discovery failure without discarding results
from other Providers or Hosts. `identityKey` must match the supplied Provider,
Host, and native session ID when included.

Mention search reuses the same user-scoped Host/Provider discovery as the
session index. It never reads transcripts. `POST /api/sessions/mentions/resolve`
requires an explicit Provider, Host, and native session ID (plus a matching
`identityKey` when supplied), and then re-runs the same discovery before any
transcript read. A native ID that the current user cannot discover on that Host
and Provider returns `404 not_found`; it is not authorization by itself. Codex
uses bounded `readSession` turns; AGY uses the Agent's read-only `history`
operation; Claude Code returns `409 conflict` because its transcript is not
readable. The successful response is a live, non-mutating citation containing
identity, source link, summary, capture time, bounded turn metadata, and
selected user/assistant text. Tool output, reasoning, approvals, media, and
other execution surfaces are excluded. `turns` is clamped to 1–8, `itemIds` to
32 IDs, and text to 16,000 characters. Missing or non-text selected IDs return
`409 conflict`; malformed identity returns `400 validation_failed`.

Every successful citation also has a Gateway-generated `snapshotId`. The Codex
message route accepts `context.citationSnapshotIds` with 1–4 explicit IDs. Each
ID must belong to a snapshot previously captured by the authenticated user;
unknown or cross-user IDs return `404 not_found` with
`capability: "citation_context"`. The Gateway builds a bounded (16,000
character) read-only context text item from the stored snapshot. It does not
re-read the source transcript, copy tool output, or write to the source
conversation. A missing context protocol target such as AGY returns
`409 { code: "conflict", capability: "citation_context", support: "unsupported" }`.

The Gateway keeps up to 200 successful citations in memory per user identity.
If a later resolve cannot reach the Host, or the source is no longer in the
discovery index, a previously authorized citation is returned with
`snapshotState: "frozen"` and `frozenAt` set while `capturedAt` stays original.
No snapshot is fabricated for a native ID that was never authorized. This cache
does not survive a Gateway restart. Resolution itself never sends, interrupts,
starts, forks, queues, resumes or execs. The existing Composer `@file` picker
and slash-command handling are unchanged. The Gateway message input now accepts
explicit owned citation snapshot IDs as read-only context for Codex; AGY
citation context remains explicitly unsupported.

Delegation plans are persisted requests, not execution receipts. The source
Agent must belong to the current user; the target Host must exist and be
enabled; and the target Workspace must resolve through one current `verified`
PathMapping. `permission` is explicitly `readonly`, `workspace`, or `full`.
`acceptanceProfiles` is optional and contains at most 4 controlled profile IDs
from the registry (`lint`, `unit`; currently version `1`). IDs are trimmed; a
non-string entry, an unknown ID, a duplicate ID, or more than 4 entries returns
400 `validation_failed`. An empty array is allowed.
`acceptanceCommands` remains an optional legacy preview field containing 1-8
non-empty strings when present; it is display-only and never becomes execution
permission. A plan may carry profiles only, commands only, both, or neither.
`timeoutSeconds` defaults to 3600 and is clamped to 1-86400. `dependsOn` is
optional and contains up to 20 delegation plan IDs owned by the same user.
Duplicate IDs return 400
`validation_failed`, an unknown or cross-user ID returns 404 `not_found`, and a
direct or indirect cycle returns 409 `dependency_cycle`. Dependency validation
reads only the current user's plans; another user's ID is indistinguishable from
an unknown ID. Creation stores the verified Host root at
request time and returns `executionMode: "preview_only"`,
`worktreeCreation: false`, and `acceptanceExecution: "blocked"`. Each stored
profile is projected as `{ id, version, status }`; `status` is `recorded` for a
known registry entry and `unsupported` for a legacy/unknown stored ID. Neither
`recorded` nor `unsupported` means the profile ran or passed. It does not
connect to a Provider, start a turn, queue work, write files, create a
Worktree, or run an acceptance command. Plans begin as `planned`; cancel and
timeout transitions are Hub metadata only. A future executor must add its own
queue/receipt, provider-capability check and Git/Worktree boundary rather than
treating this row as success. Acceptance execution remains blocked under
[ADR 0010](adr/0010-acceptance-execution-boundary.md).

`GET /api/delegations/queue` is a read-only scheduling projection. Each entry
contains `delegationId`, `dependsOn`, `blockedByDependencies`, `queueState`,
`planStatus`, `executionStatus`, and `expiresAt`; `counts` totals the four queue
states. `queueState` is `blocked_by_dependencies` when any dependency has not
reached a terminal plan or execution state, `active` when its execution row is
`queued` or `running`, and `terminal` for `canceled`, `expired`, or
`completed_with_diff`, `failed`, `canceled` executions. Otherwise it is `ready`.
Expiry is evaluated against `computedAt` without updating stored rows, so this
GET never changes plan state, enqueues work, runs acceptance commands, or starts
an executor. The projection adds no scheduler: `planned` rows remain requests,
and dependency order is an observable contract rather than automatic execution.

`POST /api/delegation-reviews` declares a bounded plan review over 1–20 of the
current user's delegation plans. `planIds` must be unique and refer to plans
that are neither canceled nor expired; unknown IDs return 404, and a terminal
plan returns 409 `review_plan_terminal`. `maxRounds` is an integer from 1 to 3
(default 1), and `aggregationAgentId` optionally names the current user's main
Agent that will own the aggregation. The stored review begins in
`pending_confirmation`. Its public projection contains `rounds`
(`limit`, `completed`, `execution: "blocked"`), `aggregation` (`mode:
"main-agent"`, optional Agent ID/name, `summaryStatus: "not_generated"`), an
explicit `confirmation` block, and a `graph` computed on read from the current
plans and execution rows. The graph lists reviewable nodes with their queue
state, declared `dependsOn` edges, unresolved plan IDs, and queue-state counts.
No Provider connection, Agent turn, free-form chat turn, summary, acceptance
command, or Worktree is involved.

`POST /api/delegation-reviews/:id/confirm` records the authenticated user's
decision once, from `pending_confirmation` only. It re-reads the referenced
plans and returns 409 `review_plan_terminal` if any has since been canceled or
expired, so confirmation cannot silently accept a stale request. Repeating
confirmation, or canceling a confirmed review, returns 409 `conflict`.
`POST /api/delegation-reviews/:id/cancel` is also pending-only. Neither route
starts work, and GET routes never mutate plan or review rows.

`GET /api/delegation-reviews/:id/controller` is a strictly read-only inspection
of a review's finite-round controller snapshot (`controller`) and bounded
main-Agent aggregation (`aggregation`), without mutating rows or dispatching
plans. `POST /api/delegation-reviews/:id/controller/advance` advances at most
one dependency frontier step; it requires a `confirmed` review and an explicit
`confirm: true` on every call (optional `budget` overrides `maxRounds`,
`maxDispatches`, `maxParallel`, `maxTokens`, `maxWallMs` before first start and
locks thereafter). Dispatch strictly requires supported production capability
evidence and confirmed dispatch intents; budget exhaustion, Host disconnect,
blocking dependencies, or `outcome_unknown` settle deterministically into a
terminal non-completed state (`blocked`, `budget_exhausted`, `disconnected`,
`outcome_unknown`) that cannot be replayed. `POST /api/delegation-reviews/:id/controller/cancel`
cancels the controller and any in-flight runtime executions; unconfirmed
cancellation settles to `outcome_unknown`. `POST /api/delegation-reviews/:id/controller/aggregate`
builds a sanitized <=8 KiB summary strictly from authorized Worker evidence
(never reading raw `worker-stdout.log`/`worker-stderr.log`) and only reinjects
into the single shared authorized source session when `{ reinject: true }` is
explicitly passed, with `(reviewId, digest)` idempotency and no replay on
`outcome_unknown`. Neither controller nor aggregation auto-merges, pushes, or
runs acceptance commands.

`POST /api/delegations/batch` accepts 2–20 prepared steps and atomically creates
one plan per step plus one `pending_confirmation` review. Step dependencies use
preset-local `stepId` values, which are resolved to freshly generated plan IDs;
the dependency graph must be acyclic and at most three rounds deep. All target
Host, verified Workspace, advertised Provider, permission, task, acceptance,
and dependency validation runs inside one immediate SQLite transaction, so any
failure leaves no partial plan or review. The route never dispatches a plan,
calls a Provider, creates a runtime/queue row, Worktree, or acceptance result.
`Idempotency-Key` replays the original receipt for the same payload and rejects
key reuse for different content.

`POST /api/delegations/:id/execute` currently accepts only a body containing
`executor: "fixture"` and no acceptance execution parameters. Any other
`executor` value, or any acceptance/command/profile/runner parameter such as
`acceptanceProfiles`, `acceptanceCommands`, `runAcceptance`, `command`, or
`profile`, returns 409 `acceptance_execution_blocked` before a run row is
created or a process is started. It re-resolves the source Agent, target Host,
disabled state and current `verified` Workspace mapping before creating a run.
The
canonical Workspace must still equal the root stored by the plan, the Host must
be `local`, and the verified root must be the Git repository root. `readonly`
plans return 403 `permission_denied`; `workspace` and `full` currently share the
same worktree boundary. The executor never merges, never advances the source
checkout and never calls a model.

An execution row is single-shot; its branch/worktree and receipt payload are
immutable. Its status is `queued`, `running`, `failed`, `canceled`, or
`completed_with_diff`; explicit cleanup metadata is the only later mutation.
Success creates
`aiaw/delegation-<delegation>-<token>` and stages changes in a worktree under
`CODEX_HUB_DATA/delegation-worktrees/`; the receipt contains the base commit,
branch, worktree path, bounded patch, stat and changed files. Acceptance
profiles and legacy commands are recorded in the plan and marker as
`recorded, not run`; the fixture executor never passes either to a shell or
child process.

The short-lived `operationToken` is returned only by the execute response. Its
SHA-256 hash is persisted, but the token is an execution identity, not path
authority or a sandbox. A second execute for the same delegation returns 409
`execution_exists`. If the Gateway restarts while a run is queued or running,
startup recovery marks it `failed` with `operation_outcome_unknown` and never
resumes or replays it. `Idempotency-Key` response replay remains separate from
this single-run guard.

`POST /api/delegations/:id/execution/cleanup` is an explicit, terminal
operation for an existing run in `completed_with_diff`, `failed`, or
`canceled`; `queued` and `running` return 409 `execution_active`. Before any
Git command it re-checks the stored worktree path against the canonical
`CODEX_HUB_DATA/delegation-worktrees` root and rejects symlinks, paths outside
that root, and paths overlapping the source checkout with 409
`cleanup_path_unverified`. It removes only a worktree registered with the
recorded source repository and only a branch under
`aiaw/delegation-<delegation>-*`; the source checkout is never checked out,
reset, merged, or advanced. Missing artifacts are a successful no-op.

Cleanup records `not_requested` until an explicit POST. The terminal result is
one of `cleaned`, `partial`, or `failed`, with the request/completion times,
whether the worktree/branch were actually removed, and an error message.
`GET /api/delegations/:id/execution` exposes this as `execution.cleanup`.
Repeating cleanup after any terminal result returns that same stored outcome
without another Git command or a second deletion attempt. Partial or failed
cleanup returns 409 with the execution record; it is never reported as a
successful merge, application, or cleanup.

`GET /api/delegations/:id/execution` is also the read-only review contract for
this slice. When the run is `completed_with_diff`, `execution.receipt` contains
`baseBranch`, `baseCommit`, `branch`, `worktreePath`, the bounded `patch`,
`patchTruncated`, `stat`, `changedFiles`, and `createdAt`. Every execution
record carries `status`, `permission`, `executor`, time fields, `errorCode`,
`error`, and `cleanup`. The workbench reads the plan from
`GET /api/delegations/:id` and the receipt from this execution route, labels
the Host and Workspace from the current user's registries, and renders the
patch as text. It offers no execute, cancel, cleanup, merge, or apply control;
those remain separate explicit operations, and the operation token is never
part of either GET response.

`GET /api/delegations/:id/apply-preflight` is a read-only manual merge/apply
contract. Its fixed literals are `revision:
"delegation-apply-preflight-v1"`, `applyMode: "manual_confirmation_only"`,
`executionAuthority: "none"`, and `requiresHumanConfirmation: true`. The
`state` is `ready_for_human_confirmation` only when every listed check passes;
`blocked` when at least one definite precondition fails; and
`outcome_unknown` when any observation is indeterminate, including a
`queued`/`running` execution, a run recovered as
`operation_outcome_unknown`, or a failed Git read. `blockers` contains the
IDs of checks that are not `pass`.

The preflight re-reads the plan, execution and Host rather than trusting a
previous review: permission is not `readonly`; the Host still exists, is
enabled, and is `local`; the Workspace still resolves through a `verified`
PathMapping to the plan's recorded root; and that root is still the canonical
Git repository root. It then inspects the source checkout branch, HEAD and
working-tree cleanliness, the receipt branch's `aiaw/delegation-*` ownership,
whether that branch exists, whether the recorded worktree stays inside
`CODEX_HUB_DATA/delegation-worktrees` after symlink/canonical checks and is
registered to the source repository on that branch, whether the worktree HEAD
equals the branch tip, whether the branch descends from the receipt base
commit, and whether cleanup already recorded a terminal result. Any failed
mapping, path, or Git observation is surfaced as a check instead of being
silently treated as mergeable.

No preflight state is persisted. Repeating the GET recomputes the same
observations and only `evaluatedAt` changes. It never merges, applies, checks
out, resets, advances, pushes, cleans up, or executes acceptance profiles; a
future merge remains an explicit human operation outside this Gateway route.

Creating a Provider-native session with `workspaceId` uses the verified
`PathMapping.hostRoot` as its `cwd`; the stored Workspace row is only a request
and never path authority. The Workspace must belong to this user and Host
(`404 not_found` otherwise) and must have a `verified` mapping
(`409 path_unverified` otherwise). WS and Agent Hosts cannot produce a verified
path report, so they cannot create a Workspace-scoped session. The same
canonical root is passed to Codex `thread/start` and AGY conversation creation.

Session execution accepts no cwd, an explicit `cwd` with `workspaceId`, or the
legacy bare cwd used by the Terminal UI. A bare cwd is accepted only when it
exactly equals the `hostRoot` of a currently verified Workspace on this Host;
a cached session cwd follows the same lookup and is never authorization by
itself. The resolved target is checked again through Host-side realpath
containment before any Provider connection or command execution. A Workspace
from another Host returns `403 path_outside_scope`, a root without a verified
mapping returns `409 path_unverified`, and WS/Agent Hosts cannot provide the
Host-side realpath proof (`409 platform_unsupported`). A request with no cwd
and no known session cwd keeps the Provider default working directory.

### Native Codex terminal

| Method | Path | Query/Body | Response |
| --- | --- | --- | --- |
| POST | `/api/hosts/:id/sessions/:sid/terminal` | - | `{ terminalId, cwd, running }` |
| DELETE | `/api/hosts/:id/sessions/:sid/terminal` | - | `{ ok: true }` |
| WS | `/api/hosts/:id/sessions/:sid/terminal/socket` | `terminalId` | `ready / output / exit / input-ack / input-error / closing` |

The native terminal is available only on a local Host; other Host kinds are
refused before a connection or PTY attempt. Its working directory is not
trusted from the Provider response: `thread/read.cwd` is only a lookup key and
must exactly match the `hostRoot` of a currently verified Workspace
`PathMapping`. The canonical real path is then re-checked through the Host-side
realpath containment, and only that path becomes the PTY `cwd`. An unregistered
or drifted session cwd returns `409 path_unverified`; a WS/Agent Host cannot
substitute Gateway filesystem proofs. The same re-authorization runs when an
exited PTY is resumed, so deleting the Workspace or revoking its mapping blocks
relaunch. A session created without `workspaceId` therefore needs an explicitly
registered and verified Workspace before the terminal can open.

Read and archive state is Hub metadata, keyed by user and stable conversation
identity. `readThroughAt` is monotonic: a stale client cannot move the read
watermark backwards. Archive and unarchive do not mutate or delete native CLI
history. Archiving a conversation also archives its ready fork descendants in
the Hub index. The relationship is tracked separately from each child's own
archive choice, so unarchiving a parent removes only that parent's cascade and
preserves children independently archived by the user. If a child is forked
from an already archived conversation, the child inherits the effective
archived state. Archive state is Hub metadata and can be updated while a Host is
offline; the response returns the effective state. No remote CLI archive action
is implied.

Indexed sessions and the state response expose `archivedBy`: a bounded,
stable insertion-order list of ancestor conversations (`identityKey`,
`providerId`, `hostId`, `nativeId`) whose archive currently cascades to this
session. It is empty for a session archived on its own. Restoring a derived
child alone cannot succeed while its ancestor remains archived, so PATCH with
`archived: false` returns the effective `archived: true` plus the same
`archivedBy` instead of pretending the child re-entered the active list.

`archivedByUnresolved` is `true` when at least one stored archive link could not
be parsed into a conversation identity. The session stays archived and the
unreadable identity is omitted from `archivedBy`; clients must not treat an
empty `archivedBy` as "archived on its own" while this flag is set.

Claude Code discovery is currently metadata-only on local and SSH Hosts. It
scans at most 2,000 project directories and 10,000 entries, examines at most
5,000 candidate JSONL files, and reads only a 128 KiB tail for each returned
session. It does not persist transcripts. Claude status remains `unknown`;
transcript streaming, sending, interruption, terminal execution, and session
creation are not available through this index. SSH discovery requires
`python3` on the remote Host. Agent and WS Host discovery is not implemented
yet.

```ts
type SessionSummary = {
  id: string;
  title: string;
  cwd: string | null;
  nativeProjectId: string | null;
  projectId: string | null;  // deprecated alias of nativeProjectId
  source: string | null;
  updatedAt: number | null;
  createdAt: number | null;
  status: 'running' | 'waiting' | 'idle' | 'error' | 'unknown';
  model: string | null;
  preview: string | null;
  liveOwner: 'hub' | 'external' | null;
  ownership: 'hub-owned' | 'native-external' | 'linked-readonly' | 'unknown';
  externalBusy?: boolean;
  externalActivity?: {
    source: 'codex-writer-lock' | 'paseo-metadata' | 'agy-transcript' | 'send-conflict';
    observedAt: number;
    expiresAt: number;
  } | null;
  forkOrigin?: {
    id: string;
    sourceConversationId: string;
    sourceProviderId: ProviderId;
    sourceHostId: string;
    sourceNativeId: string;
    sourceTitle: string;
    kind: 'native' | 'context';
    state: 'creating' | 'ready' | 'failed';
  } | null;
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

## Conversation forks

Fork records are scoped to the authenticated user and connect a source
conversation to the created target. Codex-to-Codex forks on the same Host use
the Codex app-server's native `thread/fork` operation. All other supported
combinations create a context branch; Claude Code remains unsupported because
its transcript is not readable.

| Method | Path | Query / body | Response |
| --- | --- | --- | --- |
| GET | `/api/sessions/forks/preview` | source and target IDs, optional `turns`, `kind` | `{ preview }` |
| POST | `/api/sessions/forks` | `{ source, target, turns?, previewHash?, kind? }` | 201 `{ fork, session }` |
| GET | `/api/sessions/forks?conversationId=...` | source or target conversation identity key | `{ forks }` |
| GET | `/api/sessions/forks/:forkId` | - | `{ fork }` |

`source` is `{ providerId: "codex" | "agy", hostId, nativeId }`.
`target` is `{ providerId: "codex" | "agy", hostId, workspaceId? }`.
`kind` is `auto | native | context` and defaults to `auto`. The External
follow-only UI sends `context`, which allows a bounded snapshot read while the
source turn is still running. A requested native fork remains blocked with
`409 conflict` until that turn finishes; requesting native on a different
Provider/Host is also rejected rather than silently downgraded.
The target Workspace, when provided, must belong to the selected Host and have
a `verified` `PathMapping` on that Host. A missing or cross-Host Workspace is
`404 not_found`; an unverified mapping is `409 path_unverified`, and unusable
Host semantics are `409 platform_unknown` / `409 platform_unsupported`. These
checks happen before any source read, fork record, or Provider call. Preview
responses expose the mapping's canonical root as `preview.targetWorkspaceRoot`;
creation uses that root for `thread/fork`, `thread/start`, AGY conversation
creation, and the returned target session. The Workspace row's `cwd` is never
used as execution authority. Forks without `workspaceId` keep the Provider
default working directory.

Context previews contain the exact bounded snapshot to be sent to the target:
source metadata plus recent user and assistant text. Tool activity, reasoning,
approvals, files, images, and live workspace state are not copied. `previewHash`
is required for context-branch creation; the hub re-reads the source and returns
409 `conflict` if the snapshot changed after preview. This prevents stale
unreviewed content from being sent. A successful context branch starts a target
turn and stores the actual transferred text for review. Native forks do not
inject a custom context prompt. A native operation failure is reported as failed
and is never silently retried as a context branch.

Target `SessionSummary.forkOrigin` contains the source identity, fork kind,
operation ID, and state. The session toolbar uses it to show fork details and
navigate back to the source conversation. Fork records and transferred context
are only visible to their owning user.

## Conversation side chats

`ConversationSideChat` is a native Provider derivation, not a context fork. It
always uses the same Provider, Host, and verified Workspace as its parent. The
relation is durable even when the Provider thread is temporary.

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| GET | `/api/conversations/side/executors` | - | `{ endpoints }` (safe Direct Model endpoints, zero secrets) |
| POST | `/api/conversations/:parentConversationId/side` | `{ mode?, workspaceId?, storage?, model?, reasoningEffort?, initialMessage?, directModel?, hostId?, permission?: "readonly" \| "workspace-write" }` | 201 `{ sideChat, session }` (`permission` defaults to `"readonly"`) |
| GET | `/api/conversations/:parentConversationId/side` | - | `{ sideChats }` |
| POST | `/api/conversations/:parentConversationId/side/:relationId/messages` | `{ text, directModel? }` | 202 `{ ok, messageId, sideChat }` |
| GET | `/api/conversations/:parentConversationId/side/:relationId/stream` | - | Unified SSE (`meta`, `user_message`, `assistant_delta`, `assistant_done`, `status`, `done`, `error`) |
| POST | `/api/conversations/:parentConversationId/side/:relationId/interrupt` | - | `{ ok, sideChat }` |
| POST | `/api/conversations/:parentConversationId/side/:relationId/save` | - | `{ sideChat }` |
| POST | `/api/conversations/:parentConversationId/side/:relationId/reopen` | - | `{ sideChat }` |
| DELETE | `/api/conversations/:parentConversationId/side/:relationId` | - | `{ sideChat }` |

`mode` defaults to `"native"` for backward compatibility with `SideChatDialog`.
The in-place `/btw` panel sends `mode: "auto"` (optional `workspaceId`, optional
`directModel`, and `direct-model:` / `paseo:` parent IDs). When native fork is
unavailable (running Claude, Codex without a completed turn, non-fork AGY ACP,
offline Host, missing workspace, Direct Model, or Paseo mirror), it falls back
honestly to Layer 2 (`forkKind: "context"`) with `executionMode`
(`"context_direct_model" | "context_cli"`) and `fallbackReason` stored in
`boundary_json`, streaming from a redacted parent snapshot without mutating or
blocking the parent turn.

`parentConversationId` is the versioned conversation identity key. `storage` is
`ephemeral | persistent`. Side chats are forced to the `readonly` permission;
the browser cannot widen the parent's approval or sandbox authority.

The Provider adapters are intentionally different:

- Codex uses native `thread/fork` with `threadSource: "tui_side_chat"`,
  `ephemeral` for temporary chats, `developerInstructions` for the reference
  boundary, and `lastTurnId` so a running parent forks through its last
  completed turn.
- Claude Code uses `--resume <parent> --fork-session` on local Hosts and
  `--no-session-persistence` for temporary chats. The first message is required
  because Claude reports the new session ID only in its `system/init` event.
  SSH Hosts return `409 platform_unsupported`.
- AGY uses ACP `session/fork` only after `initialize` advertises
  `sessionCapabilities.fork`. Older adapters fail closed with
  `409 platform_unsupported`. ACP does not advertise an ephemeral guarantee, so
  a temporary request is created as persistent and the relation records
  `storageDowngraded: true`.

Side-chat children are omitted from the ordinary session index. They are
listed under their parent relation and can be opened in the existing split
pane. A temporary chat disappears from the Provider after close; a persistent
chat may be reopened. Unknown Providers, offline Hosts, unverified Workspaces,
and storage that cannot be promoted return structured errors and never replay a
write.

## Media

| Method | Path | Query / body | Response |
| --- | --- | --- | --- |
| GET | `/api/hosts/:id/media` | `media` | binary stream with `Content-Type`, `Accept-Ranges: bytes` |
| GET | `/api/hosts/:id/file` | `media` | `{ text, bytes, name, mime }` |
| POST | `/api/hosts/:id/media` | multipart `file` | `MediaRef` with a new opaque `media` token in the `upload` scope |
| POST | `/api/hosts/:id/media/ref` | JSON `{ workspaceId, path, cwd? }` | `MediaRef` for an existing Host file inside a verified Workspace |

Upload responses and session media URLs carry `media=<token>`. Tokens are
random, stored in SQLite, scoped to one `(user, host, path)`, and survive a
Gateway restart. A read must belong to the authenticated user and the Host in
the URL path; a cross-user or cross-Host replay returns the same
`404 { code: "media_not_found" }` as an unknown token, so it never confirms
that another user's reference exists. Response bodies never contain the
canonical Host path.

Each token also has an authorization scope:

- `upload`: minted by `POST /media` after the Hub wrote the file itself. It
  does not require a Workspace because the Hub chose the path.
- `workspace`: minted only by `POST /media/ref` together with a `workspaceId`.
  The Workspace must belong to that Host and carry a `verified` `PathMapping`
  (`409 path_unverified` otherwise). `path` may be an absolute Host path inside
  the verified root, a `workspace:<workspaceId>/<relative>` reference, or a
  plain relative path rooted at the Workspace. Escapes, absolute paths outside
  the root, traversal, and references to another Workspace are
  `403 path_outside_scope`; omitting `workspaceId` is
  `400 path_mapping_missing`.

Reads re-check the stored scope against the current mapping. A Workspace that
is deleted, fails re-verification, changes Host identity, or is re-verified at
a different root revokes its tokens even before the TTL expires. Only upload
tokens survive those checks unchanged.

Workspace-scoped reads also perform a Host-side realpath check before opening
the file. Local Hosts resolve both the verified root and the target with
`realpath`; SSH Hosts run a bounded, read-only `realpath`/`readlink -f` query.
A symlink inside the Workspace that resolves outside the root returns
`403 path_outside_scope`, and a missing target or changed root returns
`409 path_unverified`. WS and Agent Hosts answer `409 platform_unsupported`
until they expose a path-report capability. Upload-scoped tokens keep their
existing behavior. The same realpath check runs when `/media/ref` mints a token
and when a session attachment resolves `localImage.media`.

Legacy `path` reads remain only behind an explicit `legacy=1` query or
`CODEX_HUB_MEDIA_LEGACY_PATH=1`; combining `media` and `path` returns
`400 { code: "media_path_ambiguous" }`. Transcript scanning keeps legacy URLs
and does not mint persistent refs. `legacy=1` reads remain Host-level
compatibility and are not covered by Workspace scope.

Session input prefers `localImage.media`: the Hub resolves the token back to a
Host path only after ownership and scope checks. `localImage.path` is still
accepted for clients that hold an explicit Host path, but it now requires
`workspaceId` on the attachment (`400 path_mapping_missing` otherwise).

### Image attachment capability matrix (`#428`)

| Path | Image transport | Unsupported behavior |
| --- | --- | --- |
| Codex local/remote | Existing app-server `localImage` / `image` items | Unchanged |
| Claude Code local turn-resume | Anthropic `stream-json` user content blocks (`image.source.type=base64`), 20 images, PNG/JPEG/GIF/WebP, 5 MiB each and 25 MiB total | `415 unsupported_media_type` / `413 media_too_large` before spawn |
| AGY ACP (local/SSH) | ACP `session/prompt` image blocks only when `agentCapabilities.promptCapabilities.image === true` | `409 image_input_unsupported` before creating a turn; capability reports `unsupported`/`unknown` |
| AGY native `stream-json` resume and agent-host transport | Not supported by the installed AGY CLI (text content blocks only) | `409 image_input_unsupported` before spawn/message; `imageInput` disables the Composer attachment entry with a localized reason |

Verified attachments are projected into Claude and AGY transcript user items
as browser-safe `MediaRef`s (opaque upload token or bounded base64 data URL).
Verified workspace and trusted local-artifact reads always traverse from a
pinned root handle with component-relative no-follow opens and read only the
verified final descriptor; swapping a parent or target reparse point fails
closed. Windows local Hosts never execute helper artifacts from writable data
directories. A bundled C# source is compiled in memory by the ACL-protected
system `powershell.exe`, whose canonical `System32` path is verified before
spawn. The bundled source is verified against a SHA-256 digest compiled into
server code before compilation. One long-lived process receives bounded JSON
requests over stdin and returns bounded JSON over stdout. Startup is
asynchronously prewarmed and the warm request path does not run the compiler.
Shutdown advances a lifecycle fence, rejects queued/current work, and
terminates every starting or active helper; upstream response-close abort
signals are installed at image-route entry, detect already-closed responses,
remove queued work promptly and cancel active or startup reads. At most 32
reads may wait behind the active request; overflow returns a structured `busy`
result with the observed queue count without launching more work.
The helper opens the root with
`CreateFileW(..., OPEN_REPARSE_POINT)` and child components through
`NtCreateFile.RootDirectory`. Legacy runtime-compiled cache directories are
removed without being trusted. POSIX local and SSH Hosts require `python3` with
`dir_fd`, `O_NOFOLLOW`, `O_DIRECTORY` and `O_CLOEXEC`; missing runtimes or
primitives fail closed. Both paths use a byte-bounded stdout budget sized for
the 5/8 MiB limits and never accept truncated output. Unscoped upload tokens
retain only their own opened-file identity guard.
The Composer rejects overlapping paste/upload batches until the active batch
finishes, then includes those committed attachments in the next count and
aggregate-size check.

Reads go through the selected Host's own app-server. A failed `ws` or `agent`
transport returns `502 { error: "file is not readable through this Host" }` and
never falls back to the Gateway filesystem; only `local` (the Gateway itself)
and `ssh` keep their bounded fallback. Legacy absolute `path` values remain
accepted. When the Host has reported `platform: "posix" | "win32"`, the path is
lexically normalized with Host semantics: wrong-platform shapes, `..` escapes,
device paths, and `~` without a reported `homePath` return
`400 { error, code: "invalid_path" | "path_outside_scope" | "platform_unsupported" }`.
`unknown` semantics do not guess separators, case rules, or a home directory.

## Antigravity (AGY)

Hosts whose agent advertises the `agy` provider expose their Antigravity CLI
conversations without going through the Codex app-server. Conversation ids are
prefixed with `agy:` in session lists and SSE payloads; the routes accept either
form. Every route is authenticated and scoped to the host owner.

| Method | Path | Query / body | Response |
| --- | --- | --- | --- |
| GET | `/api/hosts/:id/agy/conversations` | `search`, `refresh=1`, `internal=1`, `empty=1` | `{ conversations: [AgyConversation], warning }` (each row may include `swarmSummary?: AgySwarmSummary \| null`) |
| GET | `/api/hosts/:id/agy/conversations/:cid` | - | `{ session, turns }` |
| GET | `/api/hosts/:id/agy/conversations/:cid/swarm` | `sinceSeq` (`>=0`, default `0`), `limit` (`1..100`, default `50`), `includePlan` (`0\|1`, default `1`), `refresh` (`0\|1`, default `0`) | `{ swarm: AgySwarmSnapshot \| null, warning: string \| null }` |
| GET | `/api/hosts/:id/agy/conversations/:cid/stream` | SSE | `meta / snapshot / item / turn / status / warning / swarm_update` |
| POST | `/api/hosts/:id/agy/conversations/:cid/messages` | `{ text, attachments? }` | `{ ok, mode: "start" }` |
| POST | `/api/hosts/:id/agy/conversations/:cid/interrupt` | - | `{ ok }` |

### AGY Swarm read-only visibility (`#35`)

`GET /api/hosts/:id/agy/conversations/:cid/swarm` exposes a strictly read-only,
firewall-bounded snapshot (`AgySwarmSnapshot`) of an AGY conversation's Swarm
roster, plan steps, and shared message board. Non-Swarm conversations return
`200 OK` with `{ swarm: null, warning: null }` instead of 404 noise. Invalid
conversation IDs or query parameters return `400 validation_failed`; disabled
hosts return `409 conflict`; offline/unreachable agents return `502`.

When an AGY conversation SSE stream (`GET /api/hosts/:id/agy/conversations/:cid/stream`)
is open and a Swarm exists, the server emits an initial `swarm_update` event
(`AgySwarmUpdateEvent`) and pushes incremental updates whenever the Swarm
revision changes (rate-limited to `>= 1000ms` with at most 20 `boardDelta`
messages per event). All Swarm payloads pass through the output firewall
(bounded member/message/plan sizes, 128 KiB snapshot cap, local path and secret
redaction) and never expose write operations.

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
the proxied page can access same-origin hub APIs and storage. Application
`Set-Cookie` headers are dropped, but this is not origin isolation. Path-prefix
requests preserve `/svc/<id>/...` on the upstream side, so an application must
serve under that base; Vite uses `--base=/svc/<id>/`. A wildcard service
subdomain with its own cookie scope is the hosted mode.

WebSocket upgrades are mapped too, which covers Vite HMR and socket.io-style
services. `/svc/:sid/*` authenticates with the hub session cookie; a service
subdomain authenticates with its `ch_service` token. Local hosts dial
`127.0.0.1:<port>` from the hub. Agent hosts mirror frames over their
authenticated control channel and dial the service directly or through a cached
`ssh -L` forward. SSH hosts use an independent loopback `ssh -L` forward for
WebSocket upgrades. WSL Tier-1 HMR acceptance covers the server-side transport;
the UI capability gate and real SSH Tier-2 acceptance remain separate.

Path-prefix WebSocket paths also keep `/svc/<id>/...` upstream. Hostname HTTP and
WebSocket routes consume a `token` query parameter only when it equals the
service token. Once the host-only `ch_service` cookie authenticates the request,
an application query token with the same name remains intact. Preview responses
display service URLs with the service token query redacted; navigation accepts
only http/https hosted URLs for the generated service label or `/svc/<id>/`
path-prefix URLs.

For hosted subdomains, add a Cloudflare Tunnel wildcard route (for example
`*.hmilab.site` to the hub, while keeping the exact public hostnames) and set
`CODEX_HUB_SERVICE_DOMAIN=hmilab.site`. Each service then gets a
`https://<hostLabel>.hmilab.site/?token=<token>` URL. The first request sets an
HttpOnly `ch_service` cookie scoped to that subdomain; assets and `/api` calls
use the cookie without forwarding the hub `ch_session` cookie.

`CODEX_HUB_SERVICE_SCHEME` changes only the generated public URL scheme; it
defaults to `https`. A loopback browser fixture can set `CODEX_HUB_SERVICE_DOMAIN`
to `localhost:<hubPort>` and `CODEX_HUB_SERVICE_SCHEME=http`, then open
`http://<hostLabel>.localhost:<hubPort>/`. Service requests still use fixed
HTTP loopback upstream regardless of this setting.

## SSE conventions

## Desktop notification bridge (Tauri IPC)

The native shell owns OS notification settings and delivery. This is not an
HTTP route and is unavailable to the remote Gateway origin:

```ts
type NotificationSettings = {
  enabled: boolean;       // opt-in, default false
  approvals: boolean;
  failures: boolean;
  completions: boolean;
  showHostName: boolean;
};

type NotificationTarget = {
  kind: "approval" | "failure" | "completion";
  hostId: string;
  sessionId: string;
  requestId: string | null; // approval only
  turnId: string | null;    // failure/completion only
  createdAt: number;
};
```

Tauri commands:

- `notification_settings` returns the persisted settings.
- `notification_capabilities` returns platform, desktop support, permission
  status, the Focus Assist hint and the last preparation error.
- `set_notification_settings({ settings })` validates and persists the settings
  in the app config directory before applying them.
- `send_test_notification` sends one explicit test toast.
- `consume_notification_target` returns and clears a click target that may
  predate the WebView listener.

The shell emits `sovrel:open-notification-target` with a validated
`NotificationTarget` when a toast body is clicked. The WebView revalidates every
field and re-reads the current Host/session/pending request before navigation;
it never accepts provider text, URLs or commands from the notification payload.
An expired, offline or deleted target opens the Approval Inbox instead.

The 30-second attention worker remains the only identity source. Delivery is a
projection of newly entered `hostId:requestId` and
`hostId:threadId:turnId` keys; reconnects, Gateway restarts and mute changes do
not replay old identities. Browser/PWA delivery is page-lived only: it polls the
same read-only routes, uses the browser `Notification` permission, and publishes
the same in-app attention badge when permission is denied or unsupported.

`GET /api/hosts/:id/sessions/:sid/stream` emits:

```
event: snapshot      data: { session, turns }
event: item          data: { turnId, item }
event: turn          data: { turnId, status }
event: request-state data: { requests: [{ id, method, params }] }
event: request       data: { id, method, params }
event: request-invalidated data: { id }
event: status        data: { threadId, status }
event: notification  data: { method, params }       # other protocol events
event: error         data: { message }
```

The stream is resumable: the client sends `Last-Event-ID`; the hub replays the
last 200 events it retained for that thread. Snapshots are authoritative reads
and are emitted when any turn id, status or item text length changes, so a long
streaming message keeps growing on screen without a full re-render. Request
events are not replayed. Each SSE attach gets current pending requests, followed
by new requests and invalidations. A request ID is an opaque Hub-issued handle
bound to the original transport and thread, not a Provider JSON-RPC ID. A
resolved or disconnected request returns 404 even if the Provider reuses its
original ID. Session-bound decisions must use the session approval endpoint.

`GET /api/hosts/:id/codex/observer` is a separate Host-level observation stream.
It first emits a versioned descriptor:

```
event: observer-descriptor
data: {
  hostId,
  descriptor: {
    version: "codex-app-server.v2",
    readMethods: ["initialize", "thread/list", "thread/read", "thread/loaded/list"],
    observedNotifications: ["turn/started", "turn/completed", "item/started", "item/completed"],
    writeMethods: ["thread/start", "thread/fork", "turn/start", "turn/interrupt"],
    observationMode: "read_only"
  },
  replay: "bounded",
  replayCapacity: 200,
  cursorScope: "host-connection",
  replayStatus: "initial" | "replayed" | "reset"
}
```

It then emits `event: codex-observed` only for the versioned observer events
accepted by `codex-app-server.v2` (`turn/started`, `turn/completed`,
`item/started`, and `item/completed`). `threadId` optionally filters the
stream. Event payloads are bounded structural identities/statuses with
absolute paths and failure text redacted; raw notification `params`,
transcripts, tool output, and Provider request bodies are never forwarded or
persisted. The Gateway keeps at most 200 sanitized observed events in memory per
HostConnection; the buffer is not durable and is discarded when that connection
is replaced or the Gateway restarts.

Each observed event is bounded to
`{ protocol, kind, method, threadId, turnId, itemId, status, itemType,
errorCode, error, at }`. Failure text is limited to 500 characters after
absolute-path redaction. Every `codex-observed` SSE frame has an `id` cursor in
`<connection-epoch>:<sequence>` form. Reconnecting clients send the last cursor
as `Last-Event-ID`; events after it are replayed when they remain in the current
HostConnection buffer. Sequence numbers cover all observed events for that
HostConnection, including events omitted by an optional `threadId` filter.
Invalid, future, replaced-connection, or overrun cursors produce an
`observer-reset` event with a stable reason and the current cursor; clients must
discard assumptions about the missing interval and continue from the new
cursor. A reset is not a Provider or session state snapshot.

The observer endpoint is authenticated and user/Host scoped. Unknown Hosts return
`404 not_found`; invalid `threadId` values (over 256 characters or containing
control characters) return `400 validation_failed`. It sends
`Content-Type: text/event-stream; charset=utf-8` and
`Cache-Control: no-cache, no-transform`. It never starts, resumes, sends,
queues, interrupts, forks, answers approvals, or dispatches a delegation.
Disabled Hosts return `409 conflict`; connection failure returns
`502 upstream_failed`. Unknown methods, malformed schemas, missing identities,
and unsupported notification types are dropped fail-closed.

For Gateway-created and Gateway-forked Codex sessions, `input-control` reports
the current Gateway input channel (`structured` or `pty`), not exclusive
ownership over external clients. Older/discovered sessions report
`{ managed: false, channel: null, state: "unmanaged" }`. Managed input can be
`ready`, `busy`, or `outcome_unknown`. A managed write that loses its transport
result retains its `operationId` across reconnects and restarts; additional
writes return 409 rather than retrying it. `POST
/api/hosts/:id/sessions/:sid/input-control/reconcile` accepts
`{ operationId, confirmPossibleDelivery: true }`. This is an explicit user
assertion that the ambiguous input may have been delivered and will not be
resent. The Gateway CAS-locks the matching unknown operation, then reads live
Codex thread state, pending requests, and the complete input queue. It clears
the block only when all reads succeed and Codex is idle with no approvals or
queued input. Offline, malformed, active, or incomplete state returns an error
and preserves the unknown operation ID. Successful reconciliation keeps the
existing input channel and increments its owner epoch; it does not replay the
operation or claim that Codex processed it. A Gateway restart during a
reconciliation returns the operation to `outcome_unknown`.

The structured approval UI handles Codex command and file-change requests.
`approved`, `approved_for_session`, `denied`, and `abort` map to native
`accept`, `acceptForSession`, `decline`, and `cancel`. Other request types
do not accept these generic decisions. Agent forwarding requires a connector
that marks server requests with `requestScope: "connection"`; upgrade older
connectors before using structured approvals. An HTTP 200 reports dispatch
to the original transport, not confirmed execution of the action. If the
transport throws or closes while the decision is being written, the endpoint
returns 409 `operation_outcome_unknown`. The Hub consumes that pending handle
in the same operation, so it cannot be replayed; the response is not evidence
that the Provider accepted or rejected the decision.

`GET /api/hosts/:id/requests` captures `requests`, `connected`, and
`hostStatus` in one synchronous Hub read. An empty array with
`connected: false` is not an empty approval state; the Host may have closed
after an earlier Host-list read, so readers must display the status or a
problem instead of treating the scan as successfully empty. Only
`connected: true` together with `hostStatus: "online"` is a successful scan;
when `connected` is false the request array must not be shown, and an
`online` label without a live connection is reported as `unknown`.

## ProfileV1 and SecretBundle v1 (WP11, ADR 0024)

All `/api/profiles*` and `/api/secret-bundles*` responses set
`Cache-Control: no-store`.

### Independent ProfileV1 CRUD and Host bindings

ProfileV1 entities carry independent opaque IDs (`profile:v1:<uuid-v4>`),
monotonic integer `revision` values starting at `1`, and domain-separated
canonical SHA-256 `digest` values (`ai-agent-workspace/profile-v1-digest/v1\0`).
Deleting a Host cascades only its `profile_host_bindings` rows and never deletes
the Profile. All routes require an authenticated owner session (`requireUser`),
and mutating routes enforce `csrfProtection`.

- `GET /api/profiles`: lists the current owner's `ProfileV1` records, including
  `syncable`, `reference`, redacted `unknownFields`, `pathDeclarations` (every
  `workspacePaths` entry remains `status: "unresolved"` per ADR 0009), and
  `hostBindings`.
- `POST /api/profiles`: creates a new `ProfileV1` (`revision: 1`). Enforces the
  ADR 0024 four-tier fail-closed field whitelist: only `syncable` and
  `reference` fields are accepted; any `local-only` or `authorization` key (or
  plaintext credential value pattern) is rejected with `400
  profile_forbidden_field`. Unrecognized non-sensitive keys are retained only as
  redacted `{ field, valueType, classification: "unknown" }` descriptors and are
  never promoted to `syncable`.
- `GET /api/profiles/:id`: returns one owner `ProfileV1` with its bindings
  (`404 profile_not_found` if absent or owned by another user).
- `PUT /api/profiles/:id`: updates a `ProfileV1` inside a SQLite immediate
  transaction. Requires a positive integer `expectedRevision` (missing/invalid
  returns `400 profile_expected_revision_required`) and optionally accepts
  `expectedDigest`. Identical content returns `200 { profile, unchanged: true }`
  (with `converged: true` when content already converged on a newer revision).
  Stale `expectedRevision` with diverging content (or mismatched
  `expectedDigest`) is rejected with `409 profile_revision_conflict` and
  `conflict: { profileId, expectedRevision, currentRevision, currentDigest,
  incomingDigest, resolution: "explicit_user_choice_required" }` — last-writer-wins
  is prohibited.
- `DELETE /api/profiles/:id`: deletes the `ProfileV1` and its bindings without
  modifying any Host.
- `POST /api/profiles/:id/bindings`: explicitly binds `{ hostId }` owned by the
  same user, recording `boundRevision` and `boundAt`.
- `DELETE /api/profiles/:id/bindings/:hostId`: unbinds the Host without deleting
  the Profile or Host.

### CLI Runtime Profiles and restricted native config (#354/#355)

Runtime application never writes a native CLI file. `POST
/api/profiles/:id/apply` requires `{ hostId, workspaceId?, confirmed: true }`,
revalidates Provider enablement/model availability, records `lastAppliedAt`,
`lastApplyStatus`, `lastApplyDigest` and `lastApplyError` on the Host binding,
and returns the exact `sessionInput` projection. `POST
/api/profiles/:id/sync` accepts 1..32 unique Host IDs and returns independent
`applied | failed` results; one Host failure never changes another Host's
result. `GET /api/profiles/:id/targets` returns Provider capability descriptors,
field support and a per-Host diff. Runtime fields are `defaultModel`,
`reasoningEffort`, `defaultPermission`, `defaultMode` and `systemPrompt` only
where the Provider descriptor supports them; unsupported fields fail visibly.

Native config adapters are fixed to local/SSH Hosts and fixed files:
`~/.codex/config.toml` (or Host `codexHome`), `~/.claude/settings.json` (or
`claudeHome`) and `~/.gemini/antigravity-cli/settings.json`. The browser never
supplies a path or command. Reads are bounded to 1 MiB; symlink components are
rejected. All routes set `Cache-Control: no-store`.

- `GET /api/hosts/:id/cli-config/:provider`: capability, sanitized path label,
  whitelisted scalar fields, unknown-field count, file digest and backups.
- `POST /api/hosts/:id/cli-config/:provider/preview`: `{ fields }`; parses and
  applies only declared fields, preserving comments/unknown keys/line endings,
  and returns the current revision, `nextDigest` and field diff.
- `POST /api/hosts/:id/cli-config/:provider/apply`: `{ fields, expectedDigest?,
  confirmed: true }`; mismatch returns `409 config_revision_conflict`. The Host
  adapter writes a sibling temp file, fsyncs, renames atomically, keeps at most
  five backups under `.aiaw-config-backups`, re-reads the file and restores the
  backup as `500 config_write_rollback` if validation fails. It never restarts a
  running CLI/session; new or resumed sessions read the file next.
- `GET .../backups` and `POST .../rollback` (`{ backupId, confirmed: true }`)
  list/restore redacted backup metadata; config bodies never appear in responses
  or logs.
- `POST /api/profiles/:id/apply-native` and `POST
  /api/profiles/:id/sync-native` project only the Runtime Profile fields with a
  native adapter and return per-Host results; `reference` paths and secrets are
  never read or written.

### Zero-knowledge SecretBundle v1 endpoints

SecretBundle v1 (`sb:v1:<uuid-v4>`) encrypts payloads client-side with
`AES-256-GCM` (detached 16-byte tag, per-bundle random CEK) and wraps the CEK
per approved, non-revoked recipient device using
`X25519 + HKDF-SHA256 + AES-256-GCM`. Hub never receives or stores plaintext
secrets, CEKs, KEKs, or device private keys.

- `GET /api/secret-bundles` (`requireUser`, optional `?scopeType=...&scopeId=...`)
  and `GET /api/secret-bundles/:bundleId` (`requireUser`): owner read-only
  metadata views (`bundleId`, `scopeType`, `scopeId`, `currentRevision`,
  `currentKeyEpoch`, `senderDeviceId`, `senderKeyFingerprint`, `recipientCount`,
  digests, timestamps, recipient device IDs/epochs). Never returns `ciphertext`,
  `wrappedKey`, `payloadNonce`, or raw signatures.
- `POST /api/secret-bundles`: device-signed (`secret-bundle-manifest/v1` Ed25519
  transcript; no `ch_session` cookie). Rejects any plaintext-like key with `400
  secret_bundle_plaintext_rejected`, verifies sender and every recipient device
  is `active` with matching active `key_epoch` and active `device_grants` for
  `(scopeType, scopeId)`, enforces +-10m clock skew and 24h persistent replay
  protection (`409 secret_bundle_replay`), and appends a redacted
  `secret_bundle_create` (or `secret_bundle_rejected`) row to `device_audit`.
- `POST /api/secret-bundles/:bundleId/rekey`: device-signed CEK rotation.
  Requires `expectedRevision` (`409 secret_bundle_revision_conflict` on
  mismatch), increments `revision` and `keyEpoch`, excludes revoked devices, and
  appends `secret_bundle_rekey` to `device_audit`.
- `GET /api/secret-bundles/:bundleId/envelope` (`?revision=<n>` optional):
  device-signed fetch using `x-device-id`, `x-device-signature`
  (`secret-bundle-fetch/v1`), `x-device-nonce`, and `x-device-issued-at`
  headers. Verifies active device, active scope grant, 24h replay window, and
  recipient membership; returns only the requesting device's own `wrappedKey`
  (never another device's wrap) and appends `secret_bundle_fetch` to
  `device_audit`. Revoking a device (`POST /api/auth/devices/:id/revoke`)
  immediately blocks future envelope reads and rekey inclusion, but cannot erase
  copies already downloaded locally.
## Relay quota monitors, speed-panel prefs, and storage retention

### Relay quota monitors

`/api/usage/relay-quotas` is authenticated and `no-store`. It is separate from
SecretBundle: a relay key must be usable by the local Gateway poller, so it is
stored in an owner-only file under the Gateway data directory (mode `0600`,
user-hashed path) and is never returned to the page, logs, or build output.
The API returns only `secretConfigured` and a masked suffix.

- `GET /api/usage/relay-quotas`: `{ monitors, snapshots }`.
- `POST /api/usage/relay-quotas`: create/update a Sub2API monitor with
  `{ id?, name, adapter: "sub2api", baseUrl, refreshIntervalSec, enabled,
  apiKey?, clearApiKey? }`. `baseUrl` accepts `https://` or loopback
  `http://127.0.0.1` / `http://localhost`, rejects embedded credentials and
  fragments, and never accepts arbitrary schemes.
- `POST /api/usage/relay-quotas/:id/refresh`: bounded GET (8s timeout,
  256 KiB response cap, redirect refusal) parsed by the Sub2API adapter.
  Snapshots are `ok`, `no_key`, `timeout`, `http_error`, `tls_error`,
  `invalid_json`, `unsupported`, `unknown`, or `stale`; failures never become a
  zero balance.
- `DELETE /api/usage/relay-quotas/:id`: removes the monitor and its local key.

### Speed panel settings

`UsageUserSettings.speedPanel` is persisted with the existing usage settings:

```ts
{
  enabled: boolean,
  position: "pill" | "usage" | "both" | "hidden",
  hostIds: string[],             // empty means all Hosts
  metrics: {
    concurrency, tps, peakTps, tokenRate, quotaBurn: boolean
  },
  refreshSec: 3 | 5 | 10 | 15 | 30 | 60
}
```

The top-bar pill and Usage panel consume the same settings event. When no
stream is active both surfaces expose standby; `quotaBurn` remains explicitly
unsupported until a trustworthy burn source is available.

### Storage retention policy

- `GET /api/hosts/:id/storage`: bucket-level `pathStatus`
  (`observed`/`not_found`/`permission_denied`/`unknown`) plus observed paths.
  SSH resolution uses the remote account's real `pw_dir`, `CODEX_HOME`,
  `CLAUDE_CONFIG_DIR`, `CODEX_HUB_AGY_APP_DATA_DIR`, and multiple AGY/Claude
  layouts. Missing directories are not reported as successful `0 B`.
- `POST /api/hosts/:id/storage/policy/preview`: accepts
  `{ policy: { agent: "codex"|"claude"|"agy", retainDays, maxHistory,
  action: "archive" } }` and returns a dry-run preview. Active sessions and
  files modified within 15 minutes are held back; symlinks and paths escaping
  the history root are ignored. AGY history remains explicitly unsupported.
- `POST /api/hosts/:id/storage/policy/execute`: same policy plus
  `confirmed: true`. It re-scans the source, moves only the previewed old JSONL
  files into the Gateway data directory, and returns a refreshed storage report.
  Provider-native compaction is not claimed.

### Declarative plugin AI prompt and Agent control

All routes require the authenticated user and `Cache-Control: no-store`.
Mutating routes inherit the global CSRF middleware. Responses never include a
local absolute path or a secret.

| Endpoint | Request | Result |
| --- | --- | --- |
| `GET /api/plugins/control` | optional `projectId` | `sovrel-plugin-control-v1` with slots, capabilities, installed plugins, enablement, project grants, conflicts and diagnostics |
| `GET /api/plugins/control/preferences` | none | current user's plugin enablement mirror |
| `GET /api/plugins/control/prompt` | optional `entrySlot=extensions\|collab` | `sovrel-plugin-creation-prompt-v1`, a validator-ready sample manifest and its validation |
| `POST /api/plugins/control/preview-install` | `{ manifest }` | read-only installation preview, normalized plugin, SHA-256 digest and conflicts |
| `POST /api/plugins/control/install` | `{ manifest, expectedDigest, confirmed: true, overwrite? }` | digest-bound, explicit installation |
| `POST /api/plugins/control/:id/enable` / `disable` | `{}` | per-user enablement mirror for an installed plugin |
| `DELETE /api/plugins/:id` | none | controlled uninstall |

The prompt is generated from the same schema constants as discovery. It states
the v1/v2/v3 compatibility matrix, allowed capabilities and project permissions,
file layout, validator command, lifecycle and the prohibition on executable
code, remote fetches and undeclared permissions. `<PROJECT_ID>` and
`<EXTENSION_SLOT>` are placeholders only; the endpoint does not read a user
directory, key, token, cookie or conversation body.

Preview never writes. Install rejects a missing or changed digest with
`409 revision_conflict`, rejects `confirmed !== true` with
`confirmation_required`, and never replays an unknown write. Project grants
remain owned by `POST /api/projects/:id/pm/extensions/grants`; the control
snapshot is read-only for authorization.
## Internal mobile Relay authorization

`POST /internal/mobile-relay/authorize` is a machine-to-machine control-plane
endpoint used only by the independent Relay process. It is disabled with `503`
unless the Gateway has `SOVREL_RELAY_CONTROL_SECRET` or
`SOVREL_RELAY_CONTROL_SECRET_FILE` configured. The Relay signs the canonical
body with headers `x-sovrel-relay-timestamp`, `x-sovrel-relay-nonce`, and
`x-sovrel-relay-signature`; the body contains only the configured signed
`keyId`, `role`, `routeId`, `connectionId`, `remoteAddress`, and the JOIN
credential SHA-256 digest.

The endpoint validates the HMAC, a 30-second clock window, and a bounded nonce
replay cache before querying live pending/approved credentials, route expiry,
device status, and revoked grants. Decisions are tri-state:

- `200 {"allowed":true}` is allowed;
- `401`/`403` or `200 {"allowed":false}` is `invalid_credential`;
- timeout, network error, `429`, `503`, `5xx`, or malformed control response is
  `unavailable`;
- Relay closes unavailable authorization with code `4011` reason
  `control_unavailable`, which mobile classifies as retryable with backoff;
  deterministic denial remains `4001 join_rejected`.

Raw credentials are never sent across this boundary.

The router is mounted before the main Gateway JSON parser and cookie/auth
middleware. It first parses at most 1 KiB of strict JSON, verifies the HMAC and
signed `keyId`, and only then charges the authenticated per-`keyId` quota.
Oversized bodies return `413 relay_control_payload_too_large`; invalid JSON
returns `400 relay_control_invalid_json`. Invalid/unauthenticated attempts use
a separate per-source-address abuse budget (`429
relay_control_abuse_rate_limited`) and never consume or block a legitimate
authenticated Relay's `keyId` quota. Authenticated quota exhaustion returns
`429 relay_control_rate_limited` with `Retry-After` and maps to unavailable.

The nonce replay cache is bounded and process-local: it is lost on Gateway
restart and is not shared between Gateway replicas. The 30-second timestamp
window bounds replay exposure; production must route one Relay `keyId` to one
Gateway control writer (or add a shared durable nonce store before horizontal
scaling). Expose this route only on a private/trusted network or behind a
trusted reverse proxy that blocks public access; never derive quota identity
from untrusted `X-Forwarded-For`, and do not publish the endpoint directly.

The file form of the shared secret must be a regular non-symlink file owned by
the current user with exact `0600` permissions on Unix. On Windows it must have
a protected ACL containing only the current user, SYSTEM, and Administrators;
unreadable ACL information or broader trustees fail closed.

### P2P signaling boundary (#463)

P2P signaling has no public HTTP endpoint and does not add a plaintext URL,
TURN service, or second business protocol. It runs only on authenticated WSS
Relay routes as the reserved opaque `SRP1` subchannel described in
[Relay authenticated opaque P2P signaling](relay/p2p-signaling.md).

The Relay validates only the fixed outer header, authenticated role, payload
length, and a route-scoped quota (`32` frames / `256 KiB` / `15 s` by default).
Session/ticket/signaling/final digest bindings, replay and confirmation order,
TTL, lease/retry limits, and participant revocation are enforced by
`P2PSignalingExchange` behind the authenticated endpoint boundary. Its live
route/device/key-epoch hook is
`PublicRelayControlPlane.authorizeP2PSignaling`, combined with the Gateway's
current `grantRevision` and `routeGeneration`. The exchange also enforces the
verified ticket projection (UDP-only/self-hosted STUN, TURN/public STUN
disabled, candidate/envelope limits) and requires a #465-derived commit-token
proof or matching trusted expected digest before accepting `confirm`.

Signaling failures return a bounded signaling reject frame and never close a
healthy Relay data connection. Existing revocation and authorization failure
semantics remain `4012 access_revoked` and `4011 control_unavailable`.

## Mobile SSH authorized_keys provisioning

Enabled only when `SOVREL_MOBILE_SSH_DIRECT=1` and
`SOVREL_MOBILE_SSH_DIRECT_AUTHORIZED_KEYS_FILE` points to the trusted absolute
`authorized_keys` file. No request may supply a filesystem path, username,
forward destination, or public-key options. Every line is re-rendered from the
verified policy Route and restricted to
`direct-tcpip` to `127.0.0.1:<mobileProtocolPort>`.

| Endpoint | Authentication | Result |
| --- | --- | --- |
| `POST /api/mobile/ssh/authorized-keys/pairing/upsert` | pairing-enrollment proof plus operation-bound mutation proof | idempotent install/replace of one bound SSH public key |
| `POST /api/mobile/ssh/authorized-keys/pairing/remove` | pairing-enrollment proof plus operation-bound mutation proof (including expired cleanup) | idempotent removal after pairing failure/denial/expiry |
| `POST /api/mobile/ssh/authorized-keys/device/upsert` | active device Ed25519 proof | rotation/install bound to gateway/device/route/key fingerprint and current active grants |
| `POST /api/mobile/ssh/authorized-keys/device/remove` | active device Ed25519 proof | idempotent key removal, route tombstone, and device-grant removal |
| `POST /api/mobile/ssh/authorized-keys/device/cleanup` | active device Ed25519 proof | non-revoking removal of only a staged key during failed rotation |
| `GET /api/mobile/ssh/authorized-keys` | owner session | owner-scoped active/pending binding metadata |
| `POST /api/mobile/ssh/authorized-keys/owner/upsert` | owner session + CSRF | owner-managed upsert |
| `POST /api/mobile/ssh/authorized-keys/owner/remove` | owner session + CSRF | owner-managed removal |
| `DELETE /api/mobile/ssh/authorized-keys/:routeHandle` | owner session + CSRF | route deletion removes its public key |

Proof routes require HTTPS for non-loopback clients. The server stores
gateway/device/owner/intent/route/route-handle/key-handle/fingerprint/status in
`mobile_ssh_authorized_keys` and route-level revocations in
`mobile_ssh_authorized_key_revocations`, appends immutable
`mobile_ssh_authorized_key_audit` rows, and performs idempotent reconciliation on
startup/owner operations. Device revocation, pairing deny/expiry,
grant/authorization loss, owner removal, and tunnel `authorization_revoked`
paths remove the old key and tombstone the route; device-signed upserts cannot
resurrect it. Only a fresh owner-issued pairing bootstrap or owner reauthorization
restores the route, and re-pairing replaces the device's Relay credential and
grants atomically. Ingress authorization consults the active ledger row, failed
atomic writes leave `removal_pending`/`upsert_pending` state, and pending writes
are safely finalized after a crash without trusting client-supplied key options
or fingerprints.

## Image Studio archive and metadata (#432)

All routes require the authenticated user. Image files remain user-scoped under
the Gateway data directory; no route accepts a filesystem path, and archive
entries never contain directory traversal names.

| Endpoint | Request | Result |
| --- | --- | --- |
| `GET /api/image-studio/items` | optional `limit`, `offset`, `search`, `category` | category-filtered items and `total`, independent `searchTotal` before category filtering, and `categories: [{ category, count }]` summaries across the current search |
| `POST /api/image-studio/items/archive` | `{ "ids": string[] }` | ordered `application/zip` download with `Content-Disposition`, `Content-Length`, and `X-Content-Type-Options: nosniff` |

Each generated item persists an optional `category` plus real decoded image
`width` and `height` metadata. Legacy rows derive dimensions from their stored
image header when available and return `null` when the format cannot be decoded;
the UI never substitutes example dimensions. Archive requests preserve the
requested ID order, prefix entries `01-`, `02-`, and so on, and reject duplicate
or empty IDs. Limits are 24 images and 200 MiB per archive. The response is
streamed from pinned file handles in bounded chunks with native CRC32
calculation, so preparation never loads the selected images into one Buffer.
The browser UI applies a lower 64 MiB selected-payload limit because browser
download handoff retains an in-memory response Blob; direct non-browser API
clients retain the 200 MiB server limit.

Archive failures are explicit: `400 archive_empty`, `archive_too_many`, or
`archive_invalid_ids`; `404 archive_files_missing` includes `requestedCount`,
`missingCount`, and `missingIds` without returning a partial ZIP; and
`413 archive_too_large` asks the client to reduce its selection.

## Task workspace worktree context (#713)

`GET /api/task-workspaces/:id/worktree` returns `{ gitContext }` with the existing
`state`, `branch`, `path`, and `changed` fields plus additive read-only repository
context:

- `repoWorktrees?: GitWorktreeEntry[]`: all worktrees returned by `git worktree list --porcelain` for the subtask's `projectCwd` (including the main checkout and linked worktrees).
- `branches?: { name: string; current: boolean; worktreePath: string | null }[]`: local `refs/heads` branches from `git for-each-ref`.

Both local and authorized SSH Hosts populate `repoWorktrees` and `branches` best-effort
without failing when a repository or host is unavailable.
