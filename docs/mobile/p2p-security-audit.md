# M14 / P2P-10 独立安全、隐私与撤销复验报告

- Issue: `#470` (M14 · P2P-10: 独立安全、隐私与撤销复验)
- Branch: `test/issue-470-p2p-security-audit`
- Base SHA (`origin/main`): `94288411952802b385e553fb2811f279bba60899`
- Audit Date: `2026-12-24`
- Governing ADRs: [ADR 0041](../adr/0041-relay-first-p2p-acceleration.md) (§9.1, §9.2, §10, §12, §13), ADR 0038, ADR 0039
- Production Code Changes: **None** (zero files modified outside the 3 audit deliverables)
- P0 / P1 Vulnerabilities Found: **0** (all verified V1–V4 controls failed closed; 3 P2 hardening notes and 6 Informational / release-gate items logged below)

## 1. Environment & Test Harness

| Item | Value |
| --- | --- |
| OS | `Windows_NT 10.0.26300 x64` |
| Node.js | `v24.13.0` |
| npm | `11.6.2` |
| rustc / cargo | `1.100.1` (`2026-11-25`) / `1.100.1` (`2026-11-05`) |
| Real modules exercised | `RelayServer`, `RelayP2PSignalingBridge`, `P2PSignalingExchange`, `createControlPlaneP2PSignalingAuthorizer`, `P2pRolloutPolicyStore`, `evaluateP2pRolloutPolicy`, `verifyP2pRolloutPolicy`, `P2pAggregatedDiagnosticsStore`, `deploy/p2p/stun/{config,protocol,rateLimiter}.mjs`, `@sovrel/p2p-transport` framing/digests/fragmentation, `P2pRolloutClient`, `P2pPathController`, `P2pSafeHandoffCoordinator`, `createOperationRecoveryJournal`, `P2pDiagnosticsBuffer`, `P2pDiagnosticsSender`, `P2pNoiseChannel`, `createNativeP2pNoiseAuthAdapter`, `resolveP2pNativeBinding`, `validateNativeCapabilities`, `withSovrelP2p.js` |
| Test doubles / fakes | Loopback WebSocket clients (`ws`), deterministic `FakeTimers`, in-memory `MemorySecureStore`, mocked `P2pProtocolSessionHandle`, mocked native Noise bridge/handshake (for negative binding-mismatch and `invalid_binding` tests), stubbed control-plane authorizer hook |
| Synthetic canaries | RFC 5737/3849 documentation IPs (`203.0.113.77`, `2001:db8::dead:beef`), synthetic ICE pwd, Bearer token, Prompt text, base64 secret, synthetic `dev:v1:`/`gw:v1:`/`route_` IDs — zero real secrets, keys, tokens, or PII |

## 2. Deliverables Owned by `#470`

| File | Purpose |
| --- | --- |
| `relay/test/p2p-security-adversarial.test.ts` | Cross-layer adversarial tests for live `RelayServer` opacity/spoofing, `RelayP2PSignalingBridge` isolation, `P2PSignalingExchange` replay/role/revocation, `rolloutPolicy.ts` non-bypass & TOCTOU, `aggregatedDiagnostics.ts` PII/skew/Prometheus, and `deploy/p2p/stun/*` + `deploy/relay/*` defaults |
| `mobile/tests/p2p-security-adversarial.test.ts` | Cross-layer adversarial tests for `65,539`/`65,536` framing & `p2p-payload-v1` fragmentation, STUN/candidate poisoning, Noise domain separation & binding sensitivity, urgent revocation preemption over stalled `#applyQueue` + `#453` `outcome_unknown`, equal-`(K,rev)` conflict, privacy/TOCTOU/clock-skew, API 36/37 `withSovrelP2p.js`, Expo Go, `ConnectionProvider` & `nodeRuntime` defaults, and SBOM pinning |
| `docs/mobile/p2p-security-audit.md` | This redacted, reproducible report and ADR 0041 §9.1 / §9.2 traceability matrix |

## 3. ADR 0041 §9.1 Threat Model Traceability Matrix (8 Rows)

| # | Threat (ADR 0041 §9.1) | Primary Evidence (File + Verbatim Test Name) | Status |
| --- | --- | --- | --- |
| 1 | 被攻陷或恶意 Relay/信令服务 | `relay/test/p2p-security-adversarial.test.ts` — `"adversarial relay: opaque canary bytes pass unchanged, spoofed rejects and malformed frames fail closed"`; `relay/test/p2p-signaling-relay.test.ts` — `"relay signaling subchannel forwards opaque bytes unchanged and remains separate from data accounting"`, `"relay rejects malformed, role-swapped, oversize, and over-quota signaling without closing data fallback"` | **PASS** (V1–V4; live network residual risk unchanged) |
| 2 | 恶意或伪造 STUN 响应 | `relay/test/p2p-security-adversarial.test.ts` — `"static + behavioral audit: deploy/p2p/stun and deploy/relay defaults enforce STUN-only, privacy, and rate limits"`; `mobile/tests/p2p-security-adversarial.test.ts` — `"adversarial crypto & candidate poisoning: STUN-only, domain separation, full binding sensitivity, and DTLS!=auth"`; `deploy/p2p/stun/tests/protocol.test.mjs` — `"TURN and non-Binding messages are classified as unsupported"`, `"malformed framing and attribute lengths fail closed"`; `deploy/p2p/stun/tests/rate-limiter.test.mjs` — `"global and per-source buckets are independent and aggregate by source"` | **PASS** (V1–V4) / **BLOCKED(V5)** live STUN & cross-NAT |
| 3 | 网络 MITM 或参数降级 | `mobile/tests/p2p-security-adversarial.test.ts` — `"adversarial crypto & candidate poisoning: STUN-only, domain separation, full binding sensitivity, and DTLS!=auth"`, `"adversarial framing & fragmentation: 65,539/65,536 boundaries, concatenation, and allocate-after-check"`; static check verifies `packages/mobile-e2ee/src/binding.rs` uses `SovrelMobileE2EE/p2p/v1\0` (route tag `3`, distinct from `SovrelMobileE2EE/v1\0`) | **PASS** (V1–V4) / **BLOCKED(V5)** `snow` independent crypto audit |
| 4 | 重放旧 Ticket/Offer/候选/帧 | `relay/test/p2p-security-adversarial.test.ts` — `"adversarial exchange: cross-session replay, premature final binding, gateway-only confirm, and live revocation"`; `relay/test/p2p-signaling-exchange.test.ts` — `"exchange rejects role swaps, tampering, replay, and out-of-order confirmations"`; `relay/test/p2p-signaling-limits.test.ts` — `"session-wide nonce set rejects cross-role nonce reuse"`, `"exchange enforces fixed ticket lease, expiry, retry backoff/limit, and reset"` | **PASS** (V1–V4) |
| 5 | 跨设备、角色互换、候选混用 | `relay/test/p2p-security-adversarial.test.ts` — `"adversarial exchange: cross-session replay, premature final binding, gateway-only confirm, and live revocation"`; `relay/test/p2p-signaling-exchange.test.ts` — `"exchange rejects cross-device access, stale binding, and live revocation"`; `mobile/tests/p2p-security-adversarial.test.ts` — `"adversarial crypto & candidate poisoning: STUN-only, domain separation, full binding sensitivity, and DTLS!=auth"` | **PASS** (V1–V4) |
| 6 | 已撤销设备或旧 grant | `relay/test/p2p-security-adversarial.test.ts` — `"adversarial relay: opaque canary bytes pass unchanged, spoofed rejects and malformed frames fail closed"`, `"adversarial rollout policy: non-bypass, signature tamper, duplicate keys, TOCTOU getters, and store monotonicity"`; `mobile/tests/p2p-security-adversarial.test.ts` — `"adversarial cross-layer: urgent revocation preempts slow rollout queue and preserves #453 outcome_unknown"`; `mobile/tests/p2p-safe-handoff.test.ts` — `"18. [P1 #4] revoked during openFreshRelaySession revokes instead of installing freshRelay; Relay revoke fences synchronously and blocks writes"` | **PASS** (V1–V4) |
| 7 | 恶意/畸形信令和分片 | `relay/test/p2p-security-adversarial.test.ts` — `"adversarial relay bridge: throwing audit sink cannot break forwarding and reject burst is capped"`; `relay/test/p2p-signaling-limits.test.ts` — `"exchange enforces envelope, byte, candidate, rate, and concurrency limits"`; `mobile/tests/p2p-security-adversarial.test.ts` — `"adversarial framing & fragmentation: 65,539/65,536 boundaries, concatenation, and allocate-after-check"` | **PASS** (V1–V4) |
| 8 | 日志、诊断和真机证据泄漏 | `relay/test/p2p-security-adversarial.test.ts` — `"adversarial diagnostics: canary PII, TOCTOU/throwing getters, clock skew, expiry cap, and Prometheus labels"`; `relay/test/p2p-signaling-relay.test.ts` — `"public Relay log allowlist drops signaling identifiers, addresses, tokens, and payloads"`; `mobile/tests/p2p-security-adversarial.test.ts` — `"adversarial privacy: canary PII, throwing/mutating getters, and clock skew across mobile diagnostics + Relay"` | **PASS** (V1–V4) / **BLOCKED(V5)** real-device logs |

## 4. ADR 0041 §9.2 Fail-Closed Matrix Traceability (9 Rows)

| # | Condition (ADR 0041 §9.2) | Primary Evidence (File + Verbatim Test Name) | Status |
| --- | --- | --- | --- |
| 1 | 策略缺失、损坏、过期或版本未知 | `relay/test/p2p-security-adversarial.test.ts` — `"adversarial rollout policy: non-bypass, signature tamper, duplicate keys, TOCTOU getters, and store monotonicity"`; `mobile/tests/p2p-security-adversarial.test.ts` — `"adversarial rollout & path control: conflict at equal (K,rev) and cleanup poison"`, `"platform, API 36/37, Expo Go, fail-closed nodeRuntime, ConnectionProvider defaults, and SBOM pinning"` (`policy: null`) | **PASS** (V1–V4) |
| 2 | Android target API 37 拒绝 `ACCESS_LOCAL_NETWORK` (vs API 36) | `mobile/tests/p2p-security-adversarial.test.ts` — `"platform, API 36/37, Expo Go, fail-closed nodeRuntime, ConnectionProvider defaults, and SBOM pinning"`; `mobile/scripts/check-p2p-native-module.mjs` (introspection & manifest checks) | **PASS** (V1–V4 config/plugin) / **BLOCKED(V5)** physical API 36/37 device |
| 3 | 候选已收但 ICE/DTLS 未连通 | `mobile/tests/p2p-path-controller.test.ts` — `"6-axis state separation blocks out-of-order transitions and stale attemptId callbacks"`; `mobile/tests/p2p-security-adversarial.test.ts` — `"adversarial crypto & candidate poisoning: STUN-only, domain separation, full binding sensitivity, and DTLS!=auth"` | **PASS** (V1–V4) |
| 4 | NAT/CGNAT、UDP 封禁、系统代理/VPN 拒绝 | `mobile/tests/p2p-path-controller.test.ts` — `"exponential backoff, ±20% jitter, 6-failure cap, reset triggers, and non-retryable failures"`; `mobile/tests/p2p-safe-handoff.test.ts` — `"10. hard fallback persists outcome_unknown without replay; revoked closes both without re-authenticating Relay"` | **PASS** (V1–V4) / **BLOCKED(V5)** carrier/NAT/VPN matrix |
| 5 | Noise_IK 绑定/身份/key epoch/grant 任一不符 | `mobile/tests/p2p-security-adversarial.test.ts` — `"adversarial crypto & candidate poisoning: STUN-only, domain separation, full binding sensitivity, and DTLS!=auth"` (12 ticket field mutations + transport profile mutation + `finish()` digest mismatch + `invalid_binding`) | **PASS** (V1–V4) |
| 6 | 存在 in-flight 或 `outcome_unknown` 写 | `mobile/tests/p2p-security-adversarial.test.ts` — `"adversarial cross-layer: urgent revocation preempts slow rollout queue and preserves #453 outcome_unknown"`; `mobile/tests/p2p-safe-handoff.test.ts` — `"15. [P1 #1] late sendBusinessWrite resolve, recordWriteDispatch unwind, and settleWrite guard never erase durable outcome_unknown"`, `"16. [P1 #2] fresh coordinator hydrates durable outcome_unknown before first dispatchWrite and fails closed if unreadable"` | **PASS** (V1–V4) |
| 7 | 直连质量退化或切换失败 | `mobile/tests/p2p-safe-handoff.test.ts` — `"9 & 14. planned fallback drains settled write cleanly; unsettled timeout marks durable outcome_unknown and enters read_only_reconciliation"`, `"13. end-to-end integration: P2pPathController + P2pSafeHandoffCoordinator handle pass->direct->degrade->fallback and network_changed with outcome_unknown"` | **PASS** (V1–V4) |
| 8 | Ticket/租约过期、撤销、远程关闭 | `relay/test/p2p-security-adversarial.test.ts` — `"adversarial exchange: cross-session replay, premature final binding, gateway-only confirm, and live revocation"`, `"adversarial relay: opaque canary bytes pass unchanged, spoofed rejects and malformed frames fail closed"`; `mobile/tests/p2p-security-adversarial.test.ts` — `"adversarial cross-layer: urgent revocation preempts slow rollout queue and preserves #453 outcome_unknown"` | **PASS** (V1–V4) |
| 9 | 无法释放旧 PC/DC/原生 handle | `mobile/tests/p2p-security-adversarial.test.ts` — `"adversarial rollout & path control: conflict at equal (K,rev) and cleanup poison"`; `mobile/tests/p2p-safe-handoff.test.ts` — `"12. SecureFrameTransport.closeWithResult and handoffBoundary report cleanup failures without masking"` | **PASS** (V1–V4) |

## 5. Supply Chain, Dependency Pins, SBOM, Licenses & `npm audit`

### Exact P2P Dependency Pins (Verified)

- `mobile/package.json` & `mobile/package-lock.json`: `react-native-webrtc` = `"155.0.2"` (SHA-512 verified in `sbom.cdx.json`)
- `mobile/modules/sovrel-p2p/plugin/withSovrelP2p.js`: Android `org.jitsi:webrtc` = `'155.0.1'`, iOS `JitsiWebRTC` = `'155.0.1'` (no `155.+` or `~>` ranges)
- Root `package.json` & `package-lock.json`: `node-datachannel` = `"0.33.7"` (with `@node-datachannel/win32-x64-msvc@0.33.7`, `libdatachannel v0.24.6`)
- `relay/package.json` & `relay/package-lock.json`: `ws` = `"8.23.4"`
- `deploy/p2p/stun/*`: zero third-party npm dependencies (`node:*` built-ins only; no `package.json`)

### SBOM & License Files (Read-Only Verified)

- `mobile/modules/sovrel-p2p/compliance/sbom.cdx.json` (CycloneDX 1.5, 7 components incl. vendored `event-target-shim@6.0.2`, SHA-256 of `org.jitsi:webrtc:155.0.1` AAR)
- `mobile/modules/sovrel-p2p/compliance/THIRD_PARTY_NOTICES.md` and `licenses/*` (MIT, Apache-2.0, WebRTC BSD-3-Clause, WebRTC PATENTS)
- `server/src/mobile/p2p/compliance/node-datachannel.sbom.cdx.json` (CycloneDX 1.5, MPL-2.0 + OpenSSL 3.6.5 Apache-2.0 + submodules), `SOURCE-DISCLOSURE.md`, `MPL-2.0.txt`

### Read-Only `npm audit --json` Results (No `--fix`)

- **`npm --prefix relay audit --json`** (exit 0): **0 vulnerabilities** (`prod: 2, dev: 4, total: 5`)
- **`npm --prefix . audit --json --omit=dev`** (exit 0): **0 vulnerabilities** (`prod: 86, dev: 200, optional: 99, peer: 6, total: 294`)
- **`npm --prefix mobile audit --json`** (exit 1; initial attempt hit transient TLS disconnect, retry succeeded): **8 vulnerabilities** (0 critical, **2 high**, **6 moderate**, 0 low, 0 info; `prod: 566, dev: 29, optional: 50, peer: 20, total: 637`):
  - **High (2, non-P2P, `fixAvailable: false`):** `css-select` (`<=6.0.0`), `domutils` (`<=4.0.2`, incl. `GHSA-42h4-gpjh-8xhf`, `GHSA-67qx-9g9r-35qr`) via `react-native-svg` -> `lucide-react-native`
  - **Moderate (6, non-P2P):** `css-what` (`2.0.0 - 8.0.0`, `GHSA-4x64-245j-54h4`, `GHSA-2xp8-p559-r942`, `GHSA-9j36-46c5-8qff`), `minimatch` (`7.0.0 - 11.0.7`, `GHSA-g3hv-75wg-m249`, `GHSA-c859-jr93-m5j4` via `@expo/fingerprint` -> `expo`; npm suggests semver-major downgrade to `expo@52.0.49`, do NOT blindly apply), `react-native-svg`, `lucide-react-native`
  - **P2P packages (`react-native-webrtc@155.0.2`, `base64-js@1.5.1`, `debug@4.3.4`, `ms@2.1.2`, `node-datachannel@0.33.7`, `ws@8.23.4`): 0 vulnerabilities.**

### Production Safety Defaults Verified

- `mobile/src/features/connect/ConnectionProvider.tsx`: `handoffCoordinator: disabledP2pHandoffCoordinator` and `policy: null`
- `server/src/mobile/p2p/nodeRuntime.ts`: `getReliability: () => verifier?.(channel) ?? null` (production fails closed when `controlledPeerReliabilityVerifier` is omitted)
- `deploy/p2p/stun/config.example.json`: `role: "stun-only"`, `turn/allocation/relay/forwarding/businessData: false`, `echoRequestAttributes: false`, `maxRatio: 2.5`, loopback-only health `127.0.0.1:9641`, `logging.mode: "aggregate-only"`
- `deploy/relay/config.example.json` & `deploy/relay/public/config.example.json`: placeholder hashes only, `allowInsecureLoopback: false`

## 6. P2 / Informational Findings & Open Gates

| ID | Severity | Location | Finding & Reproduction | Owner |
| --- | --- | --- | --- | --- |
| P2-1 | P2 | `mobile/src/transport/routes/p2pDiagnostics.ts:75-109` | **Closed in `#534`:** `sanitizeDiagnosticInput()` now wraps plain-record checking and single-read property captures in `try/catch` returning `null`, so direct `P2pDiagnosticsBuffer.record(throwingObj)` fails closed without throwing or leaking getter messages while preserving TOCTOU safety. Verified in `mobile/tests/p2p-security-adversarial.test.ts`. | `#534` (Closed) |
| P2-2 | P2 | `mobile/src/transport/routes/p2pPathGuards.ts`, `p2pPathTypes.ts`, `p2pPathController.ts`, `p2pRolloutClient.ts` | **Closed in `#534`:** Added `disableScope?: 'policy' \| 'local_scope'` on `P2pAttemptPolicyInput` (omitted defaults to `'policy'`, invalid enum rejected as `policy_invalid`), tracked `#disabledAtRevision` across `setPolicy(null)`/malformed clears so policy disables lock equal `(K, rev)` while `local_scope` denials (e.g., `cellular` → `wifi`) re-enable cleanly on the same signed `(K, rev)` envelope. Verified in `mobile/tests/p2p-rollout-diagnostics.test.ts`. | `#534` (Closed) |
| P2-3 | P2 | `mobile/src/transport/routes/p2pRolloutClient.ts` | **Closed in `#534`:** Added `captureRolloutTarget()` to snapshot all 8 `P2pRolloutClientTarget` fields once inside `try/catch` into a frozen object (failing closed to `deviceRevoked: true, leaseValid: false, protocolCompatible: false` on throws/non-objects) and passed that single snapshot to both urgent escalation and `#applyEnvelopeSerialized`. Verified in `mobile/tests/p2p-rollout-diagnostics.test.ts`. | `#534` (Closed) |
| Info-1 | Info | `relay/src/p2p/rolloutPolicy.ts:206-210` | **Closed in `#534`:** `capturePlainRecord()` now wraps `input[key]` in `try/catch` throwing `P2pRolloutPolicyError("policy_malformed", "Property getter threw")`, so direct `parseP2pRolloutPolicyEnvelope(throwingObj)` fails closed without leaking raw getter exceptions. Verified in `relay/test/p2p-security-adversarial.test.ts`. | `#534` (Closed) |
| Info-2 | Info | `mobile/src/transport/routes/p2pRolloutClient.ts` | **Closed in `#534`:** Added explicit `!hasControlChar(val)` parity inside `captureQualityPolicy` and wrapped `input[key]` in `capturePlainRecord()` in `try/catch` throwing structured `RolloutParseError('policy_malformed', 'Property getter threw')` for strict parity with Relay. Verified in `mobile/tests/p2p-security-adversarial.test.ts`. | `#534` (Closed) |
| Info-3 | Info | `mobile/package-lock.json` | 8 non-P2P `npm audit` findings (2 high `css-select`/`domutils`, 6 moderate `css-what`/`minimatch`/`@expo/fingerprint`/`expo`/`react-native-svg`/`lucide-react-native`). Track upstream upgrades separately without downgrading Expo. | Mobile deps maintenance |
| Info-4 | **Open Gate** | ADR 0039 / `packages/mobile-e2ee` | **The ADR 0039 `snow` independent cryptographic audit gate remains OPEN.** Local P2P contract tests, loopback tests, and domain-separation checks do not satisfy or bypass that release gate. | Release security gate |
| Info-5 | Info | `mobile/modules/sovrel-p2p/compliance/THIRD_PARTY_NOTICES.md`, `server/src/mobile/p2p/compliance/SOURCE-DISCLOSURE.md` | Release packaging must attach the full upstream `jitsi/webrtc@v155.0.1` third-party notice list, `Podfile.lock`, Gradle dependency resolution evidence, and MPL-2.0 source archive / written offer (section 3.2) for `node-datachannel` / `libdatachannel` / `libjuice`. | `#472` / release packaging |
| Info-6 | Info | Root `package.json`, `mobile/package.json` | All P2P runtime dependencies are exact-pinned; unrelated root/mobile packages (e.g. root `ws: "^8.18.0"`, `express: "^4.21.2"`, mobile `expo: "~58.1.4"`) still use caret/tilde ranges. | Maintenance |

## 7. Explicit V5 Exclusions (Not Claimed Verified by `#470`)

- No physical iPhone or Android device testing (no real iOS Local Network prompt, no Android target API 36/37 runtime grant/revoke verification, no real OS background suspension).
- No JDK, Android SDK/NDK, Gradle build, Xcode, CocoaPods, or signed APK/IPA build verification.
- No `node-datachannel@0.33.7` remote DCEP `ordered`/`reliable` flag exposure (production `nodeRuntime.ts` intentionally fails closed with `getReliability() => null`).
- No live cross-end mobile ↔ Windows Gateway WebRTC DataChannel + Noise_IK interop.
- No live self-hosted STUN deployment, cross-NAT/CGNAT/carrier matrix, corporate proxy/VPN UDP-block matrix, Cloudflare Tunnel, or provider traffic.
- No independent external cryptographic audit of the `snow` Rust Noise prototype (ADR 0039 gate remains open).

## 8. Reproducible Verification Commands & Results

```powershell
# Base SHA check
git rev-parse HEAD  # 94288411952802b385e553fb2811f279bba60899 (before audit commit)

# Relay typecheck & full test suite (includes relay/test/p2p-security-adversarial.test.ts)
npm --prefix relay run typecheck && npm --prefix relay test
# Result: exit 0 | 151 tests, 151 pass, 0 fail (57.6 s)

# Mobile typecheck, full test suite (includes mobile/tests/p2p-security-adversarial.test.ts), line & i18n checks
npm --prefix mobile run typecheck && npm --prefix mobile test && npm --prefix mobile run check:lines && npm --prefix mobile run check:i18n
# Result: exit 0 | 715 tests, 715 pass, 0 fail (8.5 s) | check:lines OK (305 files, max 800) | check:i18n OK (0 unmigrated)

# Read-only supply-chain audits
npm --prefix relay audit --json             # exit 0 | 0 vulnerabilities
npm --prefix . audit --json --omit=dev      # exit 0 | 0 vulnerabilities
npm --prefix mobile audit --json            # exit 1 | 8 non-P2P vulnerabilities (0 crit, 2 high, 6 mod)
```
