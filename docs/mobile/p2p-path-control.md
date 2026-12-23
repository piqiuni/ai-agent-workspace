# M14 / P2P-08 自动路径控制与只读状态

- Issue: `#468` (M14 · P2P-08 自动路径控制与只读状态)
- Baseline: `origin/main` @ `45337908`
- Governing ADR: [ADR 0041: Relay 优先与后台自动 P2P 直连加速](../adr/0041-relay-first-p2p-acceleration.md)

## Scope & Explicit Exclusions

This deliverable implements Relay-first background P2P path control, bounded backoff, SRP1 opaque signaling framing and session tracking, fail-closed quality policy evaluation, redacted diagnostics, the P2P-09 handoff contract interface (defaulted to disabled), and strictly read-only EN/ZH UI status.

Explicitly out of scope and **not** claimed complete by `#468`:

- **#466** (`react-native-webrtc@155.0.2` custom dev-build native integration and device permissions)
- **#467** (`node-datachannel@0.33.7` Windows Gateway runtime; fail-closed `getReliability() => null` is unchanged)
- **#469** (production four-step safe switching, write barrier, warm Relay standby, new `connectionEpoch`/snapshot recovery, unknown-write isolation, automatic fallback; production defaults to `DisabledP2pHandoffCoordinator`)
- **#471** (signed remote policy delivery and rollout control; `ConnectionProvider` supplies `policy: null` until `#471` lands)
- **#472 / V5** (real iPhone/Android + Windows Gateway + self-hosted STUN + cellular/CGNAT/VPN/proxy/background physical-device calibration and validation)

## Architecture & Module Map

All new production modules live under `mobile/src/transport/routes/` and `mobile/src/features/connect/` with zero Node-only built-ins (`Buffer`, `node:*`) and zero fixture/demo imports:

| File | Responsibility |
| --- | --- |
| `mobile/src/transport/routes/p2pPathTypes.ts` | Orthogonal 6-axis states, `P2pStayOnRelayReason`, immutable `P2pPathStatusSnapshot`, policy/authority/controller contracts |
| `mobile/src/transport/routes/p2pPathGuards.ts` | Pure orthogonal transition guards, SHA-256 hex digest validator, authority merge/diff helpers, backoff and start-bar checks |
| `mobile/src/transport/routes/p2pDiagnostics.ts` | Strictly allowlisted, redacted, bounded ring buffer (default 64, clamped 10..200) |
| `mobile/src/transport/routes/p2pRelaySignaling.ts` | Hermes/RN-safe `Uint8Array` + `DataView` 12-byte `SRP1` codec (byte-exact parity with `relay/src/p2p/channelFrame.ts` and `server/src/mobile/p2p/relaySignalingFrame.ts`) + bounded `P2pRelaySignalingSessionTracker` |
| `mobile/src/transport/routes/p2pQualityEvaluator.ts` | Fail-closed policy parsing and hysteresis quality evaluator over `@sovrel/p2p-transport` (`MIN_PASS_WINDOWS = 3`, `MIN_DEGRADE_WINDOWS = 3`, `MIN_RETRY_COOLDOWN_MS = 30_000`) |
| `mobile/src/transport/routes/p2pHandoffContract.ts` | `P2pHandoffCoordinator` interface for `#469` + default `DisabledP2pHandoffCoordinator` |
| `mobile/src/transport/routes/p2pPathController.ts` | Relay-first background controller, monotonic `killGeneration`, authority invalidation, bounded timeouts, exponential backoff + ±20% jitter, stale `attemptId` fencing, lifecycle cleanup poisoning |
| `mobile/src/features/connect/p2pStatusPresentation.ts` | Pure projection from 6-axis snapshot into non-technical read-only EN/ZH status |
| `mobile/src/features/connect/P2pPathStatusRow.tsx` | Read-only UI row (zero switches, toggles, buttons, mode selectors, addresses, or ports) |
| `mobile/src/i18n/locales/connectSourceCopy.ts` | Matching EN/ZH path labels and non-technical stay-on-Relay reason copy |

## 6-Axis State Machine & Direct Preconditions

The controller keeps all 6 ADR 0041 axes separate in frozen snapshots:

```text
candidateState : not_requested | gathering | complete | failed
iceState       : not_started | checking | connected | failed | closed
authState      : not_started | handshaking | authenticated | failed
qualityState   : not_started | sampling | passed | degraded | stale | failed
switchState    : blocked | preparing | barrier | committing | committed | rolled_back | fallback_only
effectivePath  : none | relay | direct
```

Hard invariants enforced both inside `P2pPathController` and `presentP2pPathStatus`:

1. `iceState` cannot advance past `not_started` before `candidateState === 'complete'`.
2. `authState` cannot advance past `not_started` before `iceState === 'connected'`.
3. `qualityState` cannot advance past `not_started` before `authState === 'authenticated'`.
4. `effectivePath === 'direct'` (and UI `"Direct acceleration active"` / `"已直连加速"`) is permitted **only** when `switchState === 'committed' && authState === 'authenticated' && qualityState === 'passed'`.
5. `onRelayReady()` sets `effectivePath: 'relay'` and `switchState: 'blocked'` synchronously and schedules background checks asynchronously; P2P errors or timeouts never close or degrade Relay.

## Fail-Closed Policy, Backoff, Limits & Kill Generation

- Zero `requestTicket` / `startAttempt` calls occur when Relay is not ready, route kind is `ssh`, strict route preference is `ssh-only` or `relay-only`, failure cooldown is active, policy is missing/expired/corrupted/disabled/incompatible, capability check fails (Expo Go, missing/incompatible module, UDP unavailable, local network permission denied), app is backgrounded, authority is revoked, or cleanup is poisoned.
- `killGeneration` is strictly monotonic: higher values cancel any active attempt or trigger `fallbackToRelay` if currently direct, and block policies with `killGeneration <= blockedGeneration`. Lower cached values are ignored.
- Any change to `revoked`, `gatewayKeyEpoch`, `deviceKeyEpoch`, `grantRevision`, `routeGeneration`, or `capabilitySetDigest` aborts the active attempt and resets quality windows immediately.
- Timeouts are bounded to ADR 0041 maximums: signaling `15_000ms`, ICE `15_000ms`, Noise handshake `5_000ms`, handoff prepare `5_000ms`, handoff commit `5_000ms`.
- Retryable failures back off exponentially (`10s -> 20s -> 40s -> 80s -> 160s -> 300s cap`, with ±20% jitter using injectable `random()`) and stop automatically after `6` consecutive failures until `onAppForegrounded()`, `onNetworkChanged()`, `onRelayReauthenticated()`, or a strictly newer `policyRevision`.
- Non-retryable failures (`revoked`, `policy_disabled`, `protocol_incompatible`, `platform_unsupported`, `permission_denied`, `udp_unavailable`, `cleanup_failed`, `kill_switched`) never retry.
- `onAppBackgrounded()` and `onNetworkChanged()` cancel timers, abort active attempts, and discard candidate/quality state. Any thrown error or `{ cleanupFailed: true }` during cleanup poisons future attempts (`cleanup_blocked`) while keeping Relay healthy.

## SRP1 Framing & Signaling Session Limits

`p2pRelaySignaling.ts` implements the 12-byte big-endian `SRP1` frame header using only `Uint8Array` and `DataView`:

- Bytes `0..3`: `0x53 0x52 0x50 0x31` (`SRP1`)
- Byte `4`: version `1`
- Byte `5`: type `1` (`envelope`) or `2` (`reject`)
- Byte `6`: role `1` (`gateway`) or `2` (`mobile`)
- Byte `7`: flags `0`
- Bytes `8..11`: big-endian uint32 payload length (`1..65_536` for envelope, `1` with code `1..6` for reject)
- Non-`SRP1` frames return `{ kind: 'data' }`; truncated, wrong version/type/role/flags, or trailing-byte frames fail closed.

`P2pRelaySignalingSessionTracker` enforces `MAX_SIGNALING_ENVELOPES = 32`, `MAX_SIGNALING_ENVELOPE_BYTES = 65_536`, `MAX_SIGNALING_TOTAL_CIPHERTEXT_BYTES = 262_144`, strict role separation (`outbound = mobile`, `inbound = gateway`), monotonic `seq` starting at `1`, cross-role nonce uniqueness, idempotent duplicate handling without double-counting quota, and optional binding digest verification via `@sovrel/p2p-transport`.

## Quality Evaluation & Diagnostics Redaction

- No hardcoded global RTT or throughput improvement percentage exists; all thresholds come solely from parsed `QualityPolicy`.
- Requires `>= 3` consecutive passing windows (`>= policy.consecutivePassWindows`) to emit `passed`, `>= 3` consecutive degraded windows (`>= policy.consecutiveDegradeWindows`) to emit `degraded` after `passed`/`direct`, and `>= 30_000ms` cooldown (`>= policy.retryCooldownMs`).
- Missing/invalid/expired/mismatched policies, stale/future windows, window index gaps, or network digest changes reset counters immediately.
- `P2pDiagnosticsBuffer` stores only 14 allowlisted enum/integer/boolean keys; unknown keys and arbitrary strings (IP, port, SSID, token, SDP, candidate, ICE password, key, prompt, URL, path) are dropped unconditionally.

## P2P-09 Handoff Contract

Production `ConnectionProvider` injects `disabledP2pHandoffCoordinator` (`enabled: false`) and `policy: null`. Even when a unit test supplies a valid policy and completes auth + 3 passing quality windows, the default coordinator keeps `switchState: 'blocked'`, `effectivePath: 'relay'`, and `stayOnRelayReason: 'handoff_disabled'`.

An injectable `P2pHandoffCoordinator` allows `#469` (and unit tests) to exercise `prepare -> barrier -> committing -> committed -> effectivePath: 'direct'`, rollback on prepare/commit failure or timeout, and `fallbackToRelay` on quality degradation, revocation, kill switch, backgrounding, or network change.

## Verification Scope (V1–V4 Only)

Deterministic local verification run on `feat/issue-468-p2p-path-control`:

- V1: TypeScript typecheck (`npm run typecheck`)
- V2: Deterministic unit & parity tests (`mobile/tests/p2p-path-controller.test.ts`, `mobile/tests/p2p-path-status-ui.test.ts`, plus full `npm test`)
- V3: Source line limit checks (`npm run check:lines`, `<= 800` lines per file) and i18n check (`npm run check:i18n`)
- V4: Negative redaction, SRP1 byte-parity (`relay/src/p2p/channelFrame.ts` imported directly; `server/src/mobile/p2p/relaySignalingFrame.ts` parity asserted via raw 12-byte header vectors), read-only UI static invariants, and `Buffer`/`node:*` absence check

No V5 physical-device, cross-NAT, cellular, VPN/proxy, or real Windows Gateway performance claims are made here.
