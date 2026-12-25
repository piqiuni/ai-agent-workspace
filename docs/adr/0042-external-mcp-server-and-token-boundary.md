# ADR 0042: External MCP Server and Scoped Token Boundary

- Status: Accepted
- Date: 2026-12-25
- Work package: P2 Track W1-C
- Tracking Issue: #554
- Related ADRs:
  [ADR 0016](0016-device-identity-pairing.md),
  [ADR 0018](0018-remote-entry-security-posture.md),
  [ADR 0019](0019-worker-apply-safety.md),
  [ADR 0038](0038-mobile-remote-protocol-and-write-safety.md)
- Reference inspiration: Paseo v0.22.0 external MCP control boundary (#11988, #12603, #13537)

## Context

External developer tools (IDE assistants, desktop copilots, and automation scripts) increasingly connect to orchestrators through the Model Context Protocol (MCP) over JSON-RPC 2.0. Sovrel already manages outbound MCP server definitions for Codex and Claude Code (`server/src/mcpSkills/`), but does not expose an inbound, least-privilege MCP server allowing external apps to inspect hosts, workspaces, sessions, and approvals or submit bounded session prompts.

Directly exposing existing browser-cookie REST endpoints to external clients would weaken Sovrel's remote-entry posture ([ADR 0018](0018-remote-entry-security-posture.md)), blur per-user ownership boundaries, risk leaking secrets or raw local filesystem paths, and risk allowing arbitrary shell execution, filesystem access, or repository mutation bypassing [ADR 0019](0019-worker-apply-safety.md).

## Decision

### 1. Opt-In Endpoint and Kill Switch

1. Sovrel exposes a stateless Streamable-HTTP-compatible MCP JSON-RPC 2.0 endpoint at `POST /api/mcp/external` (`GET` and `DELETE` return `405 Method Not Allowed`).
2. **Opt-in by design:** zero tokens exist by default. Without a valid, non-revoked, unexpired Bearer token, `/api/mcp/external` always fails closed with HTTP `401` and `WWW-Authenticate: Bearer realm="sovrel-mcp"`.
3. **Global kill switch:** setting `SOVREL_EXTERNAL_MCP_ENABLED=0` (or `false`/`no`) immediately disables `/api/mcp/external` with HTTP `503 external_mcp_disabled`, even if tokens exist in SQLite.
4. Cookie authentication (`ch_session`) and query-string tokens (`?token=...`) are strictly rejected on `/api/mcp/external`. Only `Authorization: Bearer svm_...` is accepted.

### 2. Per-App Revocable Tokens (SHA-256 At Rest)

1. Tokens are managed per authenticated user through `/api/mcp/tokens` (`GET`, `POST`, `PATCH /:id`, `POST /:id/revoke`, `DELETE /:id`). These routes require `requireUser`, enforce strict `user_id` ownership isolation (cross-user access returns `404`), and remain inside [ADR 0018](0018-remote-entry-security-posture.md) `remote-secure` CSRF/CSP boundaries.
2. Token format is `svm_<32 random bytes base64url>`. Only the SHA-256 hex digest (`token_hash`) and a short non-secret display prefix (`token_prefix`, first 12 characters) are persisted in SQLite (`mcp_tokens`).
3. Plaintext tokens are returned **once** in the `201` creation response with `Cache-Control: no-store`. Sovrel cannot retrieve or re-display a token afterward.
4. Verification checks format and length bounds, hashes the candidate token with SHA-256, verifies against `token_hash` using `crypto.timingSafeEqual`, checks `revoked_at IS NULL`, checks `expires_at IS NULL OR expires_at > now`, and updates `last_used_at`.
5. Each user may hold at most 50 active tokens, with optional expiration between 1 and 365 days. Revocation takes effect immediately on the next request.

### 3. Fine-Grained Scopes (No Wildcard Scope)

Tokens require an explicit, non-empty subset of five scopes. Wildcard scopes (`*`) and unknown scopes are rejected.

| Scope | Permitted Tools | Notes |
| --- | --- | --- |
| `hosts:read` | `sovrel_list_hosts` | Sanitized host inventory and reachability only |
| `workspaces:read` | `sovrel_list_workspaces` | Verified workspace metadata with basename label only |
| `sessions:read` | `sovrel_list_sessions`, `sovrel_read_session` | Bounded listings and redacted transcripts |
| `sessions:write` | `sovrel_create_session`, `sovrel_send_prompt` | Verified `workspaceId` required; no raw `cwd` or `full` permission mode |
| `approvals:read` | `sovrel_list_approvals` | Strictly read-only pending approval inventory |

`tools/list` returns only the tools authorized by the caller token's scopes. `tools/call` re-checks the required scope fail-closed and returns JSON-RPC error `-32003` (`data: { code: "insufficient_scope", requiredScope }`) when denied.

### 4. Hard Negative Security Boundaries

The external MCP server **must never**:

1. Expose arbitrary shell execution, PTY, or terminal upgrade routes.
2. Expose arbitrary filesystem read, write, browse, upload, or delete tools.
3. Expose Git checkout, apply, merge, push, reset, or worktree mutation tools ([ADR 0019](0019-worker-apply-safety.md)).
4. Mutate or decide pending approvals (approvals are strictly read-only via `approvals:read`).
5. Accept raw `cwd` paths or `permission: "full"` (`danger-full-access`) in `sovrel_create_session`. Only an existing `workspaceId` owned by the token user and `default` / `readonly` / `workspace` permissions are allowed.
6. Read or modify MCP tokens, user accounts, device pairings, secret bundles, or Vault exports.
7. Bypass [ADR 0018](0018-remote-entry-security-posture.md) security headers (`Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, and `Content-Security-Policy` in `remote-secure` mode) or CSRF protection on browser-cookie management routes.

### 5. Protocol Contract, Bounds, and Output Sanitization

1. Supported JSON-RPC 2.0 methods (protocol version `2025-03-26`, backward-compatible negotiation with `2024-11-05`):
   - `initialize`
   - `notifications/initialized` (returns HTTP `202 Accepted` with empty body when sent as a notification without `id`)
   - `ping`
   - `tools/list`
   - `tools/call`
2. Unknown methods return `-32601`; malformed JSON returns `-32700`; invalid JSON-RPC envelopes return `-32600`; invalid tool names or parameters return `-32602`; missing scopes return `-32003`.
3. Bounds enforced server-side:
   - Request payload maximum: 256 KiB (`413` on overflow)
   - Prompt text maximum: 32 KiB
   - List result limit maximum: 100 items
   - Transcript read maximum: 80 turns
   - Serialized tool output maximum: 256 KiB (array shrinking / text truncation with `truncated: true`)
4. Sanitization enforced on all tool outputs:
   - Host records omit `sshTarget`, `sshKeyPath`, `sshKnownHostsPath`, `wsUrl`, `proxySocket`, `codexHome`, `codexBin`, `claudeBin`, `agyBin`, `claudeHome`, `homePath`, and `agentId`.
   - Workspace and session summaries omit raw absolute `cwd` paths and return only a basename `label` / `cwdLabel`.
   - Titles, error messages, transcript items, tool outputs, and approval descriptions redact absolute Windows/POSIX paths and common secret patterns (`PEM` private keys, `Bearer` values, `svm_` tokens, `sk-`/`ghp_`/`xox`-style keys, `AKIA` keys, and key-value secret assignments).
5. `sovrel_send_prompt` rejects read-only `paseo:` mirror sessions and routes writes through the existing `executeSessionMessageInput` application boundary under the token owner's `userId`.

### 6. Optional Stdio-to-HTTP Bridge

`scripts/sovrel-mcp-stdio.mjs` provides a dependency-free stdio bridge for local MCP clients:

1. Reads `SOVREL_MCP_TOKEN` strictly from the environment (never logs or echoes it).
2. Defaults `SOVREL_MCP_URL` to `http://127.0.0.1:8060/api/mcp/external`.
3. Refuses non-loopback plain `http://` endpoints unless `SOVREL_MCP_ALLOW_INSECURE_HTTP=1` is explicitly set.
4. Reserves `stdout` strictly for JSON-RPC response frames; HTTP `202`/`204` notifications emit no stdout output. Diagnostics go to `stderr` without secrets.

## Consequences

- External MCP clients get a standard, auditable, least-privilege integration surface without weakening Sovrel's remote-entry CSRF/CSP or Git safety guarantees.
- Compromise of a single external app token is bounded by its owning user, explicit scopes, optional TTL, and sanitized outputs, and can be revoked instantly from Settings → Security.
- Automated tools cannot approve permissions, execute arbitrary shell commands, touch files outside verified workspaces, or merge/push code.

## Acceptance Gates

1. SQLite stores only SHA-256 token digests and prefixes; plaintext tokens appear only on `POST /api/mcp/tokens`.
2. Unauthenticated, cookie-only, query-token, wrong-prefix, expired, and revoked requests return HTTP `401`; kill-switch disabled returns `503`.
3. Cross-user token management returns `404`; cross-user host/workspace/session/approval access fails closed.
4. `tools/list` filters by scope; `tools/call` denies missing scopes with `-32003`; oversized requests return `413`; oversized outputs truncate with `truncated: true`.
5. Host, workspace, session, transcript, and approval payloads omit raw private paths, SSH settings, and credential patterns.
6. `sovrel_create_session` rejects raw `cwd` and `permission: "full"`.
7. Bilingual Settings UI (`zh-CN` + `en-US`) supports token creation with one-time copy, scope selection, expiry, last-used display, revocation, and deletion with zero unmigrated i18n strings.
8. `scripts/sovrel-mcp-stdio.mjs` completes `initialize` → `notifications/initialized` → `tools/list` → `tools/call` over stdio against a live HTTP test server.
