# M14 / P2P-09 安全交接、自动退回与写保护

- Issue: `#469` (M14 · P2P-09 安全交接、自动退回与写保护)
- Baseline: `origin/main` @ `8aca46bd` (post-PR-#529)
- Governing ADR: [ADR 0041: Relay 优先与后台自动 P2P 直连加速](../adr/0041-relay-first-p2p-acceleration.md) (§7, §8, §9)

## Scope & Module Boundaries

This deliverable implements the four-step safe P2P handoff coordinator, epoch-bound session multiplexer, durable `#453` write-fence ledger adapter, planned/hard automatic fallback to fresh Relay epochs, honest close-failure reporting, and a minimal `SecureFrameTransport.closeWithResult()` extension.

Explicitly out of scope and unchanged by `#469`:

- **#466** (WebRTC/ICE/SDP/native internals under `mobile/src/transport/p2p/` — only the thin `handoffBoundary.ts` close-result adapter was added)
- **#467** (Windows Gateway `node-datachannel` runtime; fail-closed `getReliability() => null` is unchanged)
- **#471** (production enablement and signed policy delivery; `ConnectionProvider.tsx` remains `policy: null` with `disabledP2pHandoffCoordinator` until `#471` lands)
- **#472 / V5** (real iPhone/Android + Windows Gateway + self-hosted STUN physical-device matrix, cellular/CGNAT/VPN/proxy/background calibration)
- `server/**`, `relay/**`, `packages/p2p-transport/**`, `mobile/modules/**`, `mobile/src/fixtures/**`, `mobile/src/i18n/**`, `routeManager.ts`, and `p2pPathController.ts` were not modified.

| File | Responsibility |
| --- | --- |
| `mobile/src/transport/routes/p2pHandoffTypes.ts` | Immutable session, multiplexer, ledger, authority, fallback, and snapshot contracts + `createJournalWriteFenceLedger()` adapter + fallback reason mapper |
| `mobile/src/transport/routes/p2pSessionMultiplexer.ts` | Single-active-writer multiplexer (1 `active` + optional `staged_quarantined` P2P + optional `standby_control` Relay), inbound frame classification, duplicate/gap handling, out-of-order close isolation |
| `mobile/src/transport/routes/p2pSafeHandoff.ts` | `P2pSafeHandoffCoordinator` implementing `P2pHandoffCoordinator` (`enabled: true`), 4-step handoff (`Prepare -> Barrier -> Commit -> Activate`), mid-handoff write cancellation, planned drain / hard fallback, revocation teardown, `read_only_reconciliation` |
| `mobile/src/transport/secureFrameTransport.ts` | Backwards-compatible `closeWithResult()` and `isClosed` getter without masking `secure.close()` or `closeUnderlying()` failures |
| `mobile/src/transport/p2p/handoffBoundary.ts` | Thin adapter translating `#466` `P2pAttemptHandle` / `P2pAttemptCloseResult` into `P2pSessionCloseResult` |
| `mobile/tests/p2p-safe-handoff.test.ts` | Deterministic V1–V4 test suite using fake timers, real `#453` `createOperationRecoveryJournal`, and `P2pPathController` end-to-end integration |

## Four-Step Safe Handoff State Machine

```text
relay_active
  --[Prepare: authority + durable ledger scan + openStagedP2pSession + shadowResync]--> preparing
  --[Barrier: fence writes + writeFenceGeneration++ + rescan in-flight & ledger + deriveCommitTokenDigest]--> barrier
  --[Commit: sendCommit(commitTokenDigest) + verify confirmed & digest + post-await authority re-check]--> committing
  --[Activate: promoteStagedToActive() atomically; Relay -> standby_control]--> direct_active
```

Key invariants:

1. **No disconnect-first:** Warm Relay keeps serving business traffic throughout `Prepare`, `Barrier`, and `Commit` until `Activate` atomically promotes Direct and moves Relay to `standby_control`.
2. **Epoch separation & `commitTokenDigest` bridge:** Each Direct session must present a strictly new opaque `connectionEpoch: string` (distinct from every previously seen epoch) and a strictly new positive safe integer `commitConnectionEpoch: number` (`>= 1`) matching `@sovrel/p2p-transport`'s `CommitTokenBinding` and `ConfirmSignalingEnvelope`. `commitTokenDigest` is derived via `deriveCommitTokenDigest({ p2pSessionId, connectionEpoch: commitConnectionEpoch, routeGeneration, p2pBindingDigest, writeFenceGeneration }, sha256)`.
3. **Write preemption:** A new user write arriving during `preparing`, `barrier`, or `committing` immediately cancels the pending handoff, rolls back the staged P2P session, unfences the multiplexer, and dispatches solely on the warm Relay (zero queueing onto P2P, zero dual-dispatch).
4. **Fail-closed authority & timeouts:** Prepare and Commit are bounded to `<= 5_000ms`. Any change in `routeGeneration`, `grantRevision`, `gatewayKeyEpoch`, `deviceKeyEpoch`, `capabilitySetDigest`, `policyRevision`, `killGeneration`, `leaseValid`, `revoked`, `strictRoutePreference` (`ssh-only` / `relay-only`), or `failureCooldownActive` rolls back staged P2P cleanly and leaves Relay uninterrupted.

## `#453` Write Fencing & `outcome_unknown` Isolation

- `createJournalWriteFenceLedger()` wraps `OperationRecoveryJournal` (and optional composer/inbox unknown-ID loaders). Unreadable storage propagates errors so handoff fails closed (`recovery_unavailable`).
- Because `#453` `journal.load()` promotes persisted `pending` entries to `outcome_unknown`, the coordinator checks in-memory `inFlight` writes before scanning the ledger.
- User-visible write statuses (`submitting`, `accepted`, `rejected`, `outcome_unknown`) are tracked per `operationId` and never collapsed into success or failure.
- Any `outcome_unknown` operation blocks normal handoff and enters `read_only_reconciliation`, where `queryOperationStatus()` (read-only `operation.status`) remains allowed while new and duplicate writes are rejected (zero replay).

## Planned & Hard Fallback

- **Planned fallback (`quality_degraded`, `kill_generation`):** Immediately stops admitting new Direct writes (`draining_to_relay`). If a Direct write is in-flight, waits up to `plannedDrainTimeoutMs` (default `5_000ms`). On clean settle, transitions to a fresh Relay session (new `connectionEpoch`, `shadowResync({ cursor: null })`, Direct cursor discarded) and closes Direct. If the write fails, times out, lease expires, or a hard fallback reason arrives during drain, it is persisted as `outcome_unknown` and Relay opens in `read_only_reconciliation`.
- **Hard fallback (`udp_blocked`, `ice_failed`, `noise_failed`, `network_changed`, `app_backgrounded`, `lease_expired`, `authority_changed`, `protocol_error`, `close_failed`):** Immediately fences Direct, persists all unsettled Direct writes to the durable journal as `outcome_unknown`, tears down Direct and standby Relay, and restores a fresh Relay session (`connectionEpoch` strictly distinct from prior epochs) with a fresh snapshot (no re-pairing or manual retry).
- **`revoked`:** Persists unsettled Direct writes as `outcome_unknown`, closes both Direct and standby Relay, and enters `revoked` (`effectivePath: 'none'`) without re-authenticating Relay.
- **Close failures:** Never masked. Recorded in `closeFailures` and set `cleanupPoisoned = true` (blocking future P2P handoffs while keeping Relay working). Out-of-order late close notifications for retired/superseded `sessionId`s are ignored.

## Session Multiplexer Rules

`P2pSessionMultiplexer` enforces:

- Closed or retired `sessionId` -> `rejected: 'closed_session'`
- Mismatched `routeGeneration` -> `rejected: 'stale_generation'`
- Business (or non-control) frame on `staged_quarantined` -> `rejected: 'quarantined_business_frame'`
- Business (or non-control) frame on `standby_control` -> `rejected: 'standby_business_frame'` (control frames allowed)
- Mismatched `connectionEpoch` -> `rejected: 'stale_epoch'`
- Non-safe-integer or `< 1` sequence -> `rejected: 'invalid_sequence'`
- `sequence <= lastAcceptedSequence` -> `duplicate` (idempotently ignored)
- `sequence > lastAcceptedSequence + 1` -> `resync_required` (gap never skipped)
- `sequence === lastAcceptedSequence + 1` -> `accepted`

## Verification Evidence (V1–V4 Only)

Deterministic local verification run on `feat/issue-469-p2p-safe-handoff`:

- V1: `mobile` `npm run typecheck`
- V2: `mobile` `npm test` (including `mobile/tests/p2p-safe-handoff.test.ts` covering all 14 acceptance cases and end-to-end `P2pPathController` + `P2pSafeHandoffCoordinator` integration)
- V3: `mobile` `npm run check:lines`, `npm run check:i18n`, root `node scripts/check-source-lines.mjs`, and `git diff --check origin/main...HEAD`
- V4: Zero `Buffer` / `node:*` imports in `mobile/src/**`, zero `demoData`/fixture imports in production files, strict owned-file scope check

No V5 physical-device, cross-NAT, cellular, VPN/proxy, or real Windows Gateway performance evidence is claimed here. Production activation remains gated on `#471` and `#472`.
