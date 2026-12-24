# P2P Rollout Control & Aggregated Diagnostics

> Status: Implemented (Issue #471 / M14 · P2P-11)
> Baseline: ADR 0041 (§6, §8, §9, §12, §13)

This document defines the signed rollout control contract (`p2p-rollout-policy-v1`), monotonic `killGeneration` enforcement, emergency kill/rollback runbook, minimal aggregated diagnostics schema (`p2p-diagnostics-aggregate-v1`), and explicit production boundaries.

## 1. Non-Goals & Product Boundaries

- **Zero user-facing P2P switches, toggles, or settings.** Rollout and disable controls are operator-signed and fail-closed.
- **No Cloudflare Tunnel, DNS, or production deployment changes.** `P2pRolloutPolicyStore` and `P2pAggregatedDiagnosticsStore` are isolated building blocks with no automatic production mutation.
- **V5 (real iPhone / Android + Windows Gateway + self-hosted STUN + cross-NAT / VPN / carrier matrix) remains a separate release gate (#472).** Automated tests in this change provide V1–V4 contract, crypto, state-machine, and durability evidence only.

## 2. Signed Rollout Policy Contract (`p2p-rollout-policy-v1`)

### Envelope

```json
{
  "v": 1,
  "policyVersion": "p2p-rollout-policy-v1",
  "body": { "...": "strict exact-key allowlist" },
  "authContext": {
    "algorithm": "ed25519",
    "signerKeyEpoch": 1,
    "signature": "<128 lowercase hex chars (64 raw Ed25519 signature bytes)>"
  }
}
```

### Canonical Preimage & Signature Verification

Both `relay/src/p2p/rolloutPolicy.ts` and `mobile/src/transport/routes/p2pRolloutClient.ts` compute:

```text
preimage = UTF-8("sovrel-p2p-rollout-policy-v1\0") || canonicalJsonBytes(body)
```

- Object keys are sorted lexicographically by UTF-16 code unit order.
- Numbers must be finite safe integers (`-0` normalized to `0`).
- `undefined`, symbols, sparse arrays, lone UTF-16 surrogates, non-plain prototypes, unknown keys, duplicate JSON keys, and `__proto__`/`constructor`/`prototype` are rejected.
- Properties are captured once into a fresh null-prototype object to defeat getter TOCTOU swaps.
- Signatures use Ed25519 encoded as 128 lowercase hexadecimal characters (matching SHA-256 hex digest conventions across the repo without `Buffer`/`atob` dependencies on Hermes).

### Body Fields & Cohort Semantics

- `policyRevision`, `killGeneration`: non-negative safe integers.
- `enabled`, `remoteDisabled`: booleans (`remoteDisabled: true` always overrides `enabled`).
- `issuedAt`, `expiresAt`: safe integer UTC ms (`expiresAt > issuedAt`, max TTL 24 hours).
- `supportedProtocolVersions`: 1–8 unique version tokens (e.g. `["mobile-protocol-v1"]`).
- `rolloutPercent`: integer `0..100`.
- `cohortSalt`: 16–64 lowercase hex characters. Deterministic salted cohort hash:
  `SHA-256("sovrel-p2p-cohort-v1\0" || cohortSalt || "\0" || cohortSeed)`.
  Bucket is `uint32be(cohortHash[0..3]) % 100`.
- `allowedPlatforms`, `disabledPlatforms`: unique subsets of `["ios", "android"]`.
- `minAppVersion` (optional), `disabledAppVersions` (max 64): strict `x.y.z` semver.
- `disabledNetworkClasses`: unique subset of `["wifi", "cellular", "ethernet", "other"]`.
- `allowedCohortHashes` (optional, max 1024), `disabledCohortHashes` (max 1024): 64-char lowercase SHA-256 hex strings.
- **Cohort allow rule**: denied if in `disabledCohortHashes`; otherwise allowed if in `allowedCohortHashes` OR `bucket < rolloutPercent`.
- `qualityPolicy` (optional): embedded `p2p-quality-policy-v1` object validated strictly against `@sovrel/p2p-transport` bounds with matching `policyRevision` and `killGeneration`. If omitted on an otherwise enabled policy, the mobile client refuses to enable Direct quality checks (`quality_policy_missing`) and never invents hardcoded thresholds.

## 3. Non-Bypass Invariants & Fail-Closed Defaults

1. **Security checks always run first.** Rollout scope and `allowedCohortHashes` can **never** bypass `deviceRevoked === true`, `leaseValid === false`, or `protocolCompatible === false`.
2. **Fail-closed default.** Missing, `null`, malformed, duplicate-key, unknown-version, unknown-signer, invalid-signature, future-dated, or expired envelopes keep Relay active and never raise `highestKillGeneration`.
3. **Strict monotonic `(killGeneration, policyRevision)` tracking.** `P2pRolloutClient` rejects:
   - lower `killGeneration`,
   - lower `policyRevision` at equal `killGeneration`, and
   - conflicting canonical body payloads at equal `(killGeneration, policyRevision)` (e.g., `{ enabled: true, rev: N, kill: K }` after `{ enabled: false, rev: N, kill: K }`).
4. **Drain-first safe remote disable.** `applyEnvelope` calls are serialized, except urgent non-bypass escalations (`deviceRevoked !== false`, `leaseValid !== true`, `protocolCompatible !== true`), which fire `handoffCoordinator.triggerFallback('revoked' | 'lease_expired' | 'protocol_error')` immediately **outside** `#applyQueue` so active planned drains escalate immediately.
  - When `handoffCoordinator` is configured, `#disableSafely` invokes `triggerFallback` unconditionally (avoiding `getSnapshot`/commit races) inside `try/catch` and always executes `pathController.setPolicy(disabled)` in `finally`.
  - When **attempting** (no active Direct session): `triggerFallback` is a safe no-op and `pathController.setPolicy(disabled)` immediately suppresses gathering, retries, and switching with no reconnect storm.
  - When **active Direct**: `triggerFallback('kill_generation')` drains cleanly at the safe write boundary (or durably records `outcome_unknown` on hard failure) before `pathController.setPolicy(disabled)` runs.
  - **Why `setPolicy(disabled)` instead of `applyKillGeneration`:** `P2pPathController.applyKillGeneration(K)` permanently blocks policies at `killGeneration <= K`, which would prevent a rollback wrapped in `(killGeneration: K, policyRevision: N + 1)`. Using `setPolicy({ enabled: false, killGeneration: K, policyRevision: N, ... })` suppresses attempts while permitting signed forward rollbacks at `K` with strictly higher `policyRevision`.
  - **Clock safety:** Non-safe-integer or negative `nowMs` fails closed (`policy_malformed`) and disables Direct.

## 4. Emergency Kill Switch & Rollback Runbook

### Global or Scoped Emergency Disable

```ts
const killEnvelope = store.emergencyDisable(
  {
    nowMs: Date.now(),
    remoteDisabled: true, // set false for scoped disable (e.g. disabledPlatforms: ["android"])
  },
  signer,
);
```

- `emergencyDisable` strictly increments both `killGeneration` (`+1`) and `policyRevision` (`+1`), signs the new envelope, and stores it.
- Always pass an explicit `nowMs` from an authoritative wall clock, and pass a strictly positive `ttlMs` (`1..86_400_000`) when overriding TTL; non-positive values are rejected instead of clamped.
- Scoped disables (`remoteDisabled: false`) preserve `allowedCohortHashes` and restamp any embedded `qualityPolicy` to the new `(policyRevision, killGeneration)`.

### Rollback Procedure

```ts
const rolledBackEnvelope = store.rollbackToPrevious(signer, Date.now(), stepsBack);
```

- **Never lower `killGeneration` or `policyRevision`.** Rollback wraps the target body in a **new** strictly higher `policyRevision` and `killGeneration >= current.killGeneration`, refreshes `issuedAt`/`expiresAt`, restamps embedded `qualityPolicy` (if present), and re-signs.
- Distribute the signed envelope through the authenticated Relay control channel. Clients verify signature, freshness, and monotonicity before applying.

## 5. Minimal Aggregated Diagnostics (`p2p-diagnostics-aggregate-v1`)

### Strict Allowlist Schema

Exact top-level keys (no unknown/extra keys allowed):
- `v`: `1`
- `schema`: `"p2p-diagnostics-aggregate-v1"`
- `bucketStartUtcMs`: non-negative safe integer aligned to `bucketDurationMs`
- `bucketDurationMs`: strict allowlist `[60_000, 300_000, 900_000, 3_600_000, 86_400_000]` (mobile sender defaults to `300_000`); arbitrary durations are rejected to prevent client fingerprinting or bucket fragmentation.
- Future skew cap: `bucketStartUtcMs <= nowMs + 300_000`.
- `platform`: `"ios" | "android"`
- `appVersionBucket`: `^\d{1,3}\.\d{1,3}\.x$` or `"other"` (never full build/commit/user-agent)
- `networkClass`: `"wifi" | "cellular" | "ethernet" | "other"`
- `policyRevision`: non-negative safe integer or `null`
- `killGeneration`: non-negative safe integer
- `counters`: `{ attempts, selectedDirect, qualityPassed, fallbacks, remoteDisabledFallbacks }`
- `reasonCounts`: subset of 16 allowlisted reasons (`policy_unavailable`, `policy_disabled`, `kill_switched`, `platform_unsupported`, `permission_denied`, `strict_route_preference`, `direct_unavailable`, `quality_not_better`, `backoff_cooling`, `attempt_limit_reached`, `app_backgrounded`, `network_changed`, `auth_invalidated`, `cleanup_blocked`, `handoff_disabled`, `other`)
- `rttBuckets`: `{ lt_20ms, 20_50ms, 50_150ms, 150_500ms, gt_500ms }`
- `throughputBuckets`: `{ lt_256k, 256k_1m, 1m_5m, gt_5m }`

Explicitly excluded everywhere: prompts, business text, `sessionId`, `routeId`, `deviceId`, `userId`, IP, port, SSID, SDP, candidates, tokens, keys, URLs, and file paths.

### Sampling, Cardinality, Retention & Prometheus Labels

- Default retention: 7 days; hard maximum: 30 days. Bucket expiry is computed as `Math.min(bucketStartUtcMs, ingestedAt) + retentionMs` (never extended on merge), preventing `30d + 24h` overrun; `purgeExpired(nowMs)` runs on ingest, summary export, Prometheus render, and mobile flush.
- Sampling window counters advance only forward (`windowIndex > currentWindowIndex`) so backward clock skew cannot reset `maxReportsPerWindow`. Non-safe-integer or negative `nowMs` fails closed.
- Relay ingestor enforces `maxReportsPerWindow` sampling cap and `maxBuckets` cardinality cap (`evict_oldest` default or `reject`).
- Mobile sender enforces sampling cap, bounded queue (`maxQueuedReports`), retention expiry, and failure-isolated exponential backoff (no retry storms, never throws into or blocks Relay).
- Prometheus exposition (`renderPrometheus`) uses **only** four bounded low-cardinality labels:
  `platform`, `network_class`, `version_bucket`, `bucket`.
- Reason, RTT, and throughput breakdowns appear in metric names (zero high-cardinality or identifying labels).

## 6. Verification Evidence (V1–V4) & Remaining V5 Gate

- **V1 (Type & lint):** `relay` and `mobile` TypeScript checks, `check-source-lines.mjs`, `check:i18n`, `git diff --check`.
- **V2 (Relay contracts):** `relay/test/p2p-rollout-policy.test.ts` and `relay/test/p2p-aggregated-diagnostics.test.ts`.
- **V3 (Cross-runtime parity & safety):** `mobile/tests/p2p-rollout-diagnostics.test.ts` verifies byte-exact Relay/Mobile canonical JSON & preimage parity, fail-closed defaults, non-bypass invariants, monotonic conflict rejection, attempting remote disable, active-Direct drain-first remote disable with in-flight writes, hard-fail mid-drain preserving durable `#453` `outcome_unknown` with zero replay, diagnostics sender-to-Relay round-trip, and isolated store toggle + rollback.
- **V4 (Boundaries):** Zero Node built-ins in `mobile/src/**`, zero user-facing P2P switches, zero edits to frozen native/transport/UI/Cloudflare files.
- **V5 (Pending #472):** Real-device matrix calibration, self-hosted STUN cross-NAT testing, and independent cryptographic review remain required before production rollout.
