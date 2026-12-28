# ADR 0046: Unified Provider & Relay Accounts, Encrypted Secret Store, and Local CLI Discovery

- Status: Accepted (Phases 0–3 implemented; #578 complete)
- Date: 2026-12-28
- Issues: #578
- Numbering note: The original Issue #578 draft referenced ADR `0045`, which was assigned to Cross-Host Mentions and Recap (`#569`). This ADR is numbered `0046`.
- Extends: ADR 0015, ADR 0022, ADR 0024, ADR 0028, ADR 0040
- Decision owner: user

## Context

Sovrel manages three distinct concepts that users and earlier implementations sometimes conflated under "accounts":

1. **Sovrel identity** (who is signed into the Hub: local users, session cookies, GitHub OAuth linking, and Sovrel relay transport config).
2. **CLI OAuth multi-accounts** (saved native OAuth sessions for AGY, Codex, and Claude Code stored in per-CLI vaults).
3. **Unified Provider & Relay Accounts** (API-key endpoints, official API keys, third-party relay stations such as NewAPI/Sub2API/LiteLLM, and local loopback servers such as Ollama/LM Studio/vLLM).

Prior to this change, relay stations in `server/src/accounts/relayStations.ts` stored raw API keys in plaintext JSON files (`<id>.json` and `agy-relay/active.json`), lacked per-user ownership isolation (`ownerUserId`), performed no SSRF/DNS validation beyond basic URL parsing, and had no read-only local CLI discovery or Copy-on-Import workflow. Users had to manually re-paste existing provider URLs and keys from `~/.codex/config.toml`, `~/.claude/settings.json`, or environment variables into Settings.

## Decision

### 1. Freeze the Three-Account Taxonomy

| Category | Backing Store & Module | Purpose | Explicit Non-Goals |
| --- | --- | --- | --- |
| **1. Sovrel Identity** | SQLite `users`, `sessions`, `github_oauth_links`; `AccountPanel.tsx` | Authenticates the user to Sovrel and configures Hub-level remote transport | Must not store provider API keys or CLI OAuth tokens |
| **2. CLI OAuth Multi-Accounts** | `agyAccounts.ts`, `codexAccounts.ts`, `claudeAccounts.ts` | Snapshots and switches native CLI OAuth login sessions | Must not treat raw API relay endpoints as OAuth identities |
| **3. Unified Provider & Relay Accounts** | `relayStations.ts`, `relayCrypto.ts`, `relayUrlGuard.ts`, `localCliDiscovery.ts` | Stores encrypted provider/relay credentials with unified metadata, applies configs to Codex/Claude/AGY, and exposes scoped server-side credential resolution for Phase 2 consumers | Must not leak plaintext credentials to browsers, remote clients, `ProfileV1`, or `SecretBundle v1` |

### 2. Boundaries with Prior ADRs

- **ADR 0015 (CLI profile & secret sync boundary)**: Unified Provider & Relay Accounts remain strictly local to the Hub host. Raw API keys and tokens never enter `ProfileV1`, Vault exports, or SSH sync payloads.
- **ADR 0022 (Task retry boundary)**: Credential mutations, local CLI imports, re-syncs, and relay applies perform no silent automatic retries on failure or ambiguous state.
- **ADR 0024 (ProfileV1 & SecretBundle v1 crypto)**: Local provider-account secrets are encrypted at rest for the local Gateway process only and are never auto-uploaded into `SecretBundle v1`.
- **ADR 0028 (Honest quota/billing semantics)**: Imported or configured relay stations report only verified metadata (masked key hint, discovered models, explicit test status, adapter type). Missing or unsupported balance/quota endpoints remain unconfigured rather than fabricated.
- **ADR 0040 (Direct Model Gateway boundary)**: Provider accounts use a **distinct HKDF domain** (`sovrel:provider-accounts:salt:v1`), separate from Direct Model Gateway (`sovrel:model-gateway:salt:v1`), while reusing `modelGateway/urlPolicy.ts` (`canonicalizeModelBaseUrl` and `assertResolvedAddressesForNetworkClass`) for SSRF and network-class enforcement. Phase 2 connects Direct Model Gateway, Image Studio, Voice, and Relay Quota consumers via `resolveRelayStationCredential(...)`.

### 3. Encryption at Rest (`server/src/accounts/relayCrypto.ts`)

- **Key derivation**:
  - `HKDF_SALT = "sovrel:provider-accounts:salt:v1"`
  - `HKDF_INFO = "sovrel-provider-account-secret-v1"`
  - `AAD_DOMAIN = "sovrel/provider-accounts/secret-aad/v1\0"`
  - `ALGORITHM_ID = "HKDF-SHA256-AES-256-GCM"`
  - Master secret source: injected `opts.masterSecret` or `loadSecret()` (`CODEX_HUB_SECRET` / `data/secret.key`).
- **AAD framing**: Length-prefixed big-endian framing binding five fields: `ownerScope`, `accountId`, `keyRole` (`"api_key" | "management_token"`), `credentialRevision` (`u64BE >= 1`), and `ALGORITHM_ID`.
- **Envelope format**: `v1.<12B-nonce-b64url>.<16B-tag-b64url>.<ciphertext-b64url>`.
- **Memory hygiene**: Decryption flows through `withDecryptedRelaySecret`, which zeros both the derived key buffer and plaintext buffer inside `finally`.
- **v2 secret file format**: `{ version: 2, ownerScope, keyRole: "api_key", revision, apiKeyEnc }` written via `atomicWritePrivateFile(..., 0o600)`.
- **Transparent migration & fail-closed rule**: Legacy plaintext `<id>.json` and `agy-relay/active.json` files without `apiKeyEnc` are migrated atomically to v2 on read with raw `apiKey` stripped. Any v2 file with tampered ciphertext, tag, nonce, wrong master key, or mismatched AAD binding fails closed with HTTP `500 credential_corrupt` and never falls back to plaintext.

### 4. SSRF & Network-Class URL Guard (`server/src/accounts/relayUrlGuard.ts`)

- Reuses `canonicalizeModelBaseUrl` and `assertResolvedAddressesForNetworkClass` from `modelGateway/urlPolicy.ts`.
- Automatically classifies URLs into `networkClass`: `"loopback" | "owner-private" | "public-https"`.
- Rejects cloud metadata hosts, link-local ranges, `0.0.0.0`, multicast, reserved IPs, embedded userinfo, query strings, fragments, control chars, traversal segments, and non-HTTPS public URLs (`400 unsafe_base_url` / `network_policy_mismatch`).
- Creating or updating `loopback` / `owner-private` stations over HTTP requires `isDirectLoopbackRequest(req)` (`403 loopback_required` remotely).
- `discoverRelayModels` uses `redirect: "error"`, a 256 KiB response body cap, a 6-second timeout, and runtime DNS verification (`dns.promises.lookup(hostname, { all: true })` or injected `lookupFn`) whenever using the default `fetch`.

### 5. Local CLI Read-Only Discovery & Copy-on-Import (`server/src/accounts/localCliDiscovery.ts`)

- **Local-only, direct-loopback gated**: `GET /relays/discover-local`, `POST /relays/import-local`, and `POST /relays/:id/resync-local` reject non-loopback or proxy-forwarded requests with `403 loopback_required`.
- **Read-only & symlink-fenced**: Scans use `lstat` to reject symlinks, cap file reads at `512 KiB`, and strip UTF-8 BOMs. Discovery never modifies CLI files.
- **Sources scanned**:
  - Codex: `config.toml` (lightweight TOML parser for `model_provider`, `model`, and `[model_providers.<key>]`) + `auth.json`.
  - Claude Code: `settings.json`, `settings.local.json`, `.credentials.json`.
  - Environment allowlist: strictly `OPENAI_*`, `ANTHROPIC_*`, `GEMINI_*` / `GOOGLE_GEMINI_BASE_URL` (never iterates arbitrary `Object.keys(process.env)`).
- **Hard OAuth exclusion**: ChatGPT OAuth (`auth.json` `tokens.*` without a custom relay URL) and Claude OAuth (`.credentials.json`) are reported as `importable: false, nonImportableReason: "oauth_cli_only"` and cannot be copied or imported into relay stations.
- **Zero plaintext & zero raw OS paths to browser**: Candidate DTOs expose only deterministic `candidateId`, `configOriginLabel` (e.g., `~/.codex/config.toml`), `maskedKeyHint`, protocol/URL preview, `alreadyImportedStationId`, and `keyDriftedFromImported`.
- **Copy-on-Import & Re-sync**: Importing copies and encrypts the credential into the unified station store (`importSource` recorded with origin label and fingerprint), isolating the station from subsequent CLI edits. When the local CLI key changes, `keyDriftedFromImported` turns true and the user may explicitly invoke `resync-local` (`credentialRevision + 1`, updating `lastSyncedAt`).

### 6. Unified Metadata & Per-User Scoping

`RelayStationSummary` adds:

- `kind`: `"relay" | "official" | "local"`
- `adapter`: `"generic" | "newapi" | "sub2api" | "litellm"`
- `networkClass`: `"loopback" | "owner-private" | "public-https"`
- `scopes`: subset of `["cli", "chat", "image", "audio", "usage-read"]` (default: all five)
- `credentialRevision`: integer >= 1
- `encryptedAtRest`: boolean (`true` for v2-encrypted stations)
- `importSource`: optional `{ sourceType, originLabel, candidateId, keyFingerprint, importedAt, lastSyncedAt }`

Station reads, updates, deletes, applies, discoveries, and re-syncs enforce `ownerUserId` scoping (`404 station_not_found` across users; default `"local-owner"` for unscoped direct library callers). `resolveRelayStationCredential(stationId, { userId, requiredScope, ... })` provides the server-only credential lease for Phase 2 consumers.

## Roadmap

- **Phase 0 (Frozen here)**: ADR 0046 taxonomy, crypto domain, URL guard, and discovery contract.
- **Phase 1 (Implemented here)**: Encrypted v2 store + legacy migration, SSRF/DNS guard, read-only local CLI discovery & Copy-on-Import/Re-sync, per-user isolation, Settings UI card/badges/form controls, and targeted unit/SSR/security tests.
- **Phase 2 (Implemented)**: Linked `Image Studio` (with shared `ProviderAccountPicker`, Stage A zero-cost model discovery + protocol recommendation, Stage B explicit protocol test), `Direct Model Gateway`, `Voice STT/TTS`, `Meetings Diarization`, and `Usage Relay Quota` (including transparent migration of legacy plaintext `relay-quota-secrets/` to v2 AES-256-GCM) via `resolveRelayStationCredential(...)`.
- **Phase 3 (Implemented)**: Added NewAPI/OneAPI dual-credential management adapter (`management_token` in `<id>.management.json`, overview/fallback balance, pricing, redacted token listing & server-side bind) and safe loopback-gated local CLI config writeback (redacted diff preview, Codex OAuth overwrite warning, CAS revision check, max-5 timestamped backups, auto-rollback & explicit rollback).

## Consequences

- Zero plaintext relay API keys persist on disk once written or migrated.
- Existing `AGY` relay spawn injection (`resolveActiveAgyRelayEnv`) remains compatible without breaking callers.
- Remote or proxied clients cannot enumerate local CLI configs or register private/loopback SSRF targets.
- Existing five top-level tabs in `ProviderAccountsPanel` (`all`, `relays`, `agy`, `codex`, `claude`) are preserved.
