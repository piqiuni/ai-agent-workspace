# ADR 0044: Private Local IPC, WebSocket Compression Bounds, and Memory Reclamation

- Status: Accepted
- Date: 2026-12-25
- Decision owner: user
- Refs: #557

## Context

Sovrel runs a single local Gateway daemon serving both desktop (Tauri) and
browser clients alongside long-lived WebSocket channels (agent relay, mapped
dev-service proxies, and interactive PTY terminals). As multi-workspace usage
grows (following Paseo v0.20.0–v0.22.0 lessons):

1. Loopback TCP (`127.0.0.1:8060`) is reachable by any local process on the
   machine; security-sensitive local tooling benefits from an opt-in OS-private
   IPC endpoint alongside loopback TCP.
2. Unbounded WebSocket `permessage-deflate` contexts or default `ws`
   `maxPayload` limits (100 MiB) expose the daemon to per-connection zlib RAM
   retention (~256 KiB per idle socket) and decompression-bomb memory spikes.
3. Unbounded or long-lived transcript, rollout, static-asset, and diff caches
   retain memory for archived workspaces, closed agents, and unopened subagent
   panes in both the Gateway daemon and the renderer.

## Decision

### 1. Opt-in Private Local IPC (`server/src/localIpc.ts`)

1. Enable strictly via `SOVREL_LOCAL_IPC=1` (off by default). The listener
   runs **alongside** the existing HTTP TCP listener (`HOST:PORT`, default
   `8060`) and never replaces, disables, or falls back to an all-interfaces TCP
   bind.
2. Platform-native endpoint derivation (overrideable via
   `SOVREL_LOCAL_IPC_PATH` with strict validation):
   - **Windows**: named pipe `\\.\pipe\sovrel-<uid-hash>` where `<uid-hash>` is
     a lowercase 16-hex SHA-256 prefix over local user identity (and optional
     instance `dataDir` scope). Only exact `\\.\pipe\sovrel-...` prefixes with
     safe `[a-z0-9._-]` characters are accepted; remote pipes, `\\?\`,
     wildcards, and traversal sequences are rejected fail-closed.
   - **POSIX (Linux/macOS)**: Unix domain socket inside a `0o700` owner-only
     directory (`XDG_RUNTIME_DIR` when owned and private, otherwise `dataDir`
     when within the `sun_path` budget, otherwise `os.tmpdir()`). Total UTF-8
     path length is strictly capped at `<= 100` bytes (under macOS 104 / Linux
     108 byte limits). Immediately after bind, socket mode is set to `0o600`.
     Explicit `SOVREL_LOCAL_IPC_PATH` overrides on POSIX should also live
     inside an owner-only `0o700` directory rather than a shared sticky
     directory (such as `/tmp`) to avoid any brief `listen()` → `chmod(0o600)`
     window.
3. **Stale socket recovery & ownership cleanup (POSIX)**:
   - Before binding, inspect any existing path with `lstat`. Symlinks and
     non-socket files fail closed and are never unlinked.
   - Probe an existing socket with a short connect timeout (`<= 500 ms`). An
     active listener fails closed with `local_ipc_already_in_use`; only
     `ECONNREFUSED` / `ENOENT` sockets are unlinked as stale.
   - On graceful shutdown, the process unlinks the Unix socket only when
     `lstat` confirms it is a socket matching the exact inode bound by this
     process.
4. **Windows DACL note**: Node.js `net`/`http` named pipes inherit the creator
   process default DACL (current user, SYSTEM, and local Administrators).
   Strict path validation prevents hijacking foreign pipe names; custom
   explicit Win32 `SECURITY_DESCRIPTOR` DACLs for hostile multi-user Windows
   hosts are a separate native follow-up and are not overclaimed here.
5. **Fail-closed auth parity**:
   - Local IPC attaches the exact same Express application, `securityHeaders`,
     `csrfProtection`, session-cookie auth (`currentUser` / `requireUser` /
     `requireAdmin`), and Bearer agent auth middleware as TCP HTTP, plus the
     same WebSocket upgrade router.
   - Local IPC narrows OS-level reachability; it never bypasses application
     authentication or authorization.
6. **Redacted observability**:
   - Public `/api/health` remains unchanged and never exposes local IPC paths
     or usernames.
   - Admin-only `GET /api/diagnostics/memory` (`requireAdmin`) returns redacted
     IPC status (`enabled`, `listening`, `transportKind`, `permissions`,
     `endpointHash`, `startedAt`) alongside daemon memory reclamation stats.
7. **Startup failure isolation**:
   - Unsafe socket paths, active-instance collisions, or bind errors fail
     closed inside `startLocalIpcServer` (no unsafe listener is opened and no
     fallback bind is attempted). The Gateway logs a structured diagnostic code
     and leaves existing TCP loopback/configured HTTP serving intact.

### 2. Bounded WebSocket `permessage-deflate` (`server/src/wsCompression.ts`)

1. All Gateway-managed plaintext/authenticated WebSocket servers use
   `buildBoundedWsServerOptions`:
   - `threshold: 1024` bytes (skip compressing tiny keystrokes/pings).
   - `zlibDeflateOptions: { level: 3, chunkSize: 16384, memLevel: 7 }`
     (low-latency compression with bounded working buffers).
   - `zlibInflateOptions: { chunkSize: 16384 }`.
   - `serverNoContextTakeover: true` and `clientNoContextTakeover: true`
     (mandatory — never retaining sliding zlib dictionaries across messages
     on idle connections; attempts to disable either throw `RangeError`).
   - `concurrencyLimit: 10` (caps concurrent zlib calls in Node's threadpool).
   - Strict positive `maxPayload <= 32 MiB` (enforced by `ws` during
     `zlib.InflateRaw` streaming, rejecting zip-bombs with close code `1009`
     `WS_ERR_UNSUPPORTED_MESSAGE_LENGTH` before buffering unbounded output).
2. Per-channel `maxPayload` budgets:
   - Interactive terminal sockets (Shell, Codex, Claude Code):
     `MAX_INPUT_BYTES + 2048`.
   - Mapped service proxy socket (`/svc/*`): `8 MiB`.
   - Agent relay socket (`/api/agent/ws`): `16 MiB` (matches agent buffer cap
     and accommodates `12 MiB` rollout windows while eliminating the `100 MiB`
     default).
3. Encrypted mobile E2EE binary relay sockets
   (`server/src/mobile/gateway/relaySocketFactory.ts`) **MUST** keep
   `perMessageDeflate: false` to avoid compression-ratio side channels and
   preserve wire-protocol framing.

### 3. Daemon Memory Reclamation (`server/src/memoryReclaim.ts`)

1. Periodic prune loop (default every `5 min`, `.unref()` timer) runs alongside
   an admin-only manual trigger (`POST /api/diagnostics/memory/reclaim`,
   `requireAdmin`).
2. Reclamation targets and default budgets:
   - `rolloutCache`: evict entries whose conversation is archived
     (`conversation_state.archived = 1`), whose `cwd` belongs exclusively to
     archived task workspaces (`task_workspaces.archived = 1` with no active
     workspace sharing that path), or that exceeded `30 min` idle TTL.
   - Daemon diff cache (`BoundedCache`): max `64` entries / `16 MiB`; evicts
     archived workspace/session entries, closed-agent entries, and expired
     idle entries first, then LRU.
   - Static asset `gzipCache` in `server/src/index.ts`: bounded to `128`
     entries / `32 MiB` via `BoundedCache` and registered for pressure/manual
     pruning.
3. **Active-session invariant**: entries marked active (open/live sessions or
   sessions with in-flight turns) are strictly preserved during TTL, archive,
   and closed-agent sweeps.
4. Diagnostics expose counts, byte totals, RSS/heap bytes, and eviction
   counters only — never transcript text, diff contents, or filesystem paths.

### 4. Renderer Memory Budgets (`web/src/lib/transcriptMemoryBudget.ts`)

1. **Unopened subagents**: `SubagentTranscriptBudget` retains only lightweight
   metadata stubs (id, status, title, turn/item count, bounded `240`-char
   preview) until a subagent pane is explicitly opened. Full transcripts are
   discarded on ingestion for unopened subagents and dropped again when closed.
2. **Open subagent cap**: default max `3` retained full subagent transcripts
   and `2 MiB` total approximate UTF-8 bytes, evicting least-recently-used
   non-active subagents back to metadata stubs while preserving the active
   subagent.
3. **Diff cache cap**: `DiffCacheBudget` bounds retained diff strings to max
   `32` entries, `4 MiB` total bytes, and `512 KiB` per entry (recording
   truncation flags for localized UI rendering without hardcoding prose),
   evicting LRU non-pinned entries and clearing on `MEMORY_TRIM_EVENT`.

## Consequences

- Opt-in private IPC improves local isolation without altering default
  installations, Docker setups, or loopback TCP behavior.
- Disabling context takeover trades a small compression-ratio reduction on
  tiny repetitive frames for deterministic, bounded per-connection RAM and
  strict `1009` anti-zip-bomb enforcement.
- Periodic reclamation frees stale archived transcript/diff/gzip memory while
  preserving active sessions and keeping diagnostics free of sensitive data.
- Renderer budgets prevent background subagent storms and large diffs from
  driving unbounded WebView heap growth.
- Native Win32 explicit pipe DACL tightening remains an optional future
  hardening slice if untrusted multi-user Windows hosts become a target.

## Verification

- `server/test/local-ipc-ws-memory.test.ts`: real named-pipe / Unix socket
  HTTP round-trip, auth parity, path validation, stale socket cleanup &
  non-socket refusal, WS compression bounds + inflated zip-bomb `1009`
  rejection, and memory reclamation preserving active sessions.
- `web/test/transcript-memory-budget.test.ts`: unopened subagent stub-only
  retention, LRU eviction honoring active subagent, per-diff and total diff
  cache caps, workspace eviction, and `MEMORY_TRIM_EVENT` cleanup.
