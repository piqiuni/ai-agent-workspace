# M13.34 移动、Relay 与 Direct Models 独立安全审查和故障演练报告

- Issue: `#420` (M13.34: 移动、Relay 与 Direct Models 安全审查和故障演练)
- Branch: `test/issue-420-m13-security-audit`
- Base SHA (`origin/main`): `980bb4f1416943c02399009361cbdd3b533ce00b`
- Audit Date: `2026-12-24`
- Governing ADRs: [ADR 0038](../adr/0038-mobile-remote-protocol-and-write-safety.md), [ADR 0039](../adr/0039-mobile-device-trust-ssh-e2ee-relay-and-push.md), [ADR 0040](../adr/0040-direct-model-gateway-and-agent-tool-boundary.md)
- Reference Audit Structure: [p2p-security-audit.md](p2p-security-audit.md) (`#470` / P2P)
- Production Code Changes: **None** (strictly 4 added files; zero production files modified)
- P0 / P1 Vulnerabilities Found: **0** (all verified V1–V4 controls failed closed; 2 P2 hardening notes and 5 Informational / open-gate items logged below)

## 1. Environment & Test Harness

| Item | Value |
| --- | --- |
| OS | `Microsoft Windows NT 10.0.26300.0` |
| Node.js | `v24.13.0` |
| npm | `11.6.2` |
| rustc / cargo | `rustc 1.100.1 (20ddd0171 2026-11-25)` / `cargo 1.100.1 (3acc79c0c 2026-11-05)` |
| Real modules exercised (Server) | `MobileIdentityService`, `SqliteMobileIdentityRepository`, `MobileProtocolRegistry`, `MobileProtocolConnection`, `SqliteMobileOperationLedger`, `opaqueMobileUserScope`, `ComposeAuthorizer`, `ComposerAuthorization`, `MobileAttachmentUploadStore`, `registerMobileSessionReadModel`, `registerMobileInboxProtocol`, `registerMobileUsageProtocol`, `registerMobileTemplatesProtocol`, `registerMobileComposeProtocol`, `registerMobileModelGateway`, `ModelEndpointService`, `SqliteModelEndpointRepository`, `ModelChatService`, `SqliteModelChatStore`, `encryptModelCredential`, `decryptModelCredential`, `normalizeModelCredential`, `canonicalizeModelBaseUrl`, `classifyIpAddress`, `assertResolvedAddressesForNetworkClass`, `ModelAgentRuntime`, `InMemoryAgentRunRepository`, `resolveAgentRunPolicy`, `validateRelativeWorkspacePath`, `sanitizeToolOutput`, `decodeGatewayNoisePreamble`, `createSshDirectPolicy`, `assertFixedSshForwardTarget`, `verifyPinnedSshHostKey`, `startSshDirectProtocolIngress`, `SshAuthorizedKeyRouteRevocationStore`, `sanitizeProjectionText`, `cleanRunsText`, `projectMobileTemplates`, `projectMobileUsageOverview` |
| Real modules exercised (Relay) | `RelayServer`, `StaticJoinTokenAuthorizer`, `PublicRelayControlPlane`, `GatewayControlJoinAuthorizer`, `gatewayControlSignature`, `TokenBucketRateLimiter`, `PushTokenRegistry`, `PushDispatcher`, `buildOpaquePushEnvelope`, `PublicRelayLogger`, `redactPublicLogFields` |
| Real modules exercised (Mobile) | `minimalReadOnlyGrants`, `minimalPairingGrants`, `MOBILE_PRODUCTION_ENTRY_MATRIX`, `productionDemoRuntime`, `resolveDemoPreviewEnabled`, `createMobileGatewaySource`, `createRunsGatewaySource`, `resolveInboxGatewayClient`, `createDirectAssistantClient`, `resolveComposeGatewayEntry`, `resolveUsageGatewayEntry`, `resolveTemplatesGatewayEntry`, `ComposerPendingJournal`, `InboxController`, `MemoryInboxRecoveryStore`, `MobileComposeController`, `createComposePendingJournal`, `DirectAssistantSession`, `createOperationRecoveryJournal`, `deriveGatewaySource`, `offlinePartitionForGatewaySource`, `reduceConnectionState`, `clearsRecoveryCacheOnInvalidation`, `SshDirectClient`, `buildSshDirectNativeRequest`, `normalizeLocalSshGatewayUrl`, `formatSshAuthorizedKeysLine` |
| Test doubles / fakes | In-memory SQLite (`:memory:`), temporary OS directories for staged upload tests, loopback TCP/WebSocket peers (`ws`), scripted `DirectModelAdapter` / `AgentModelPort` / `AgentToolExecutor`, mock `GatewayNoiseEngine` (for SSH ingress framing test), stubbed `fetchImpl` on `GatewayControlJoinAuthorizer`, `MemorySecureStore`-style `SecureKeyValueStore`, mocked `SshDirectNativeAdapter` & `PushProviderAdapter`, fake `FakeClock` / `FakeNativeSecurityAdapter` |
| Synthetic canaries | RFC 5737/3849 documentation IPs (`203.0.113.42`, `2001:db8::cafe`), fake API keys (`sk-audit-canary-...`), fake Bearer tokens, fake `Cookie:` / `Set-Cookie:` headers, fake `OPENSSH PRIVATE KEY` PEM blocks, fake absolute paths (`C:\AuditCanary\secrets\id_ed25519`, `/Users/audit-canary/.ssh/id_ed25519`), fake push token (`fcm_audit_canary_push_token_420_...`), fake prompt strings (`AUDIT_CANARY_PROMPT_...`), synthetic `gw:v1:` / `dev:v1:` / `route_` IDs — zero real secrets, keys, tokens, or personal paths |

## 2. Deliverables Owned by `#420`

| File | Lines | Purpose |
| --- | ---: | --- |
| `server/test/m13-security-audit-adversarial.test.ts` | 625 | Adversarial server tests covering pairing privilege escalation, missing-grant fail-closed across all mobile protocol domains, Direct Model Gateway vault AAD/SSRF/cross-tenant/abort-without-replay, Agent Runtime boundaries, SSH fixed tunnel + tombstone, durable ledger crash-reconcile + attachment upload security, and canary redaction |
| `relay/test/m13-security-audit-adversarial.test.ts` | 431 | Adversarial Relay tests covering cross-tenant control isolation, expired/wrong-role/revoked credentials, HMAC-only `GatewayControlJoinAuthorizer` opacity, E2EE ciphertext opacity & cross-route isolation, Push registry/dispatcher envelope opacity, log allowlist redaction, frame/offline/rate limits, and live `disconnectRoutes` revocation |
| `mobile/tests/m13-security-audit-adversarial.test.ts` | 599 | Adversarial mobile tests covering `minimalReadOnlyGrants` / `minimalPairingGrants` exclusions, `SOVREL_MOBILE_DEMO_PREVIEW` default off and all 12 Gateway entry fail-closed rules, `#453` `outcome_unknown` persistence/hydration without auto-replay across Composer/Inbox/Compose/Direct Assistant, invalid `userScope` forcing `do-not-persist`, terminal `revoked`/`auth-rejected` scope clearing, SSH fixed-forward client rejections + close quarantine, and static zero-`Buffer`/zero-`node:` check across `mobile/src/**` |
| `docs/mobile/m13-security-audit.md` | this file | Redacted, reproducible M13.34 audit report and ADR 0038 / 0039 / 0040 compliance traceability matrix |

## 3. ADR 0038 Compliance Traceability Matrix (Remote Protocol & Write Safety)

| ADR 0038 Gate | Primary Evidence (File + Verbatim Test Name) | Status |
| --- | --- | --- |
| Feature gate default off & disabled connections fail closed | `server/test/mobile-protocol-core.test.ts` — `"feature gate fails closed and disabled connections cannot be created"` | **PASS** (V1–V4) |
| Strict framing, JSON parsing, size bounds, unknown methods fail closed | `server/test/mobile-protocol-core.test.ts` — `"strict raw JSON parsing, message size and unknown methods fail closed without leaking input"`, `"handshake negotiates v1, exposes filtered capabilities and rejects pre-ready requests"` | **PASS** (V1–V4) |
| Capability filtering & missing grants fail closed across all domains | `server/test/m13-security-audit-adversarial.test.ts` — `"missing grants fail closed across Work, Session, Composer, Inbox, Runs, Models, Usage, Templates, and Compose"`; `mobile/tests/m13-security-audit-adversarial.test.ts` — `"production entry matrix keeps SOVREL_MOBILE_DEMO_PREVIEW default off and zero fixture fallback on all 12 Gateway entries"`; `mobile/tests/production-entry-matrix.test.ts` — `"Work accepts a work-only sessions.read capability set while Session and unknown capabilities fail closed"` | **PASS** (V1–V4) |
| Operation ledger single-dispatch, fingerprint mismatch, crash recovery (`in_progress` -> `outcome_unknown`) | `server/test/m13-security-audit-adversarial.test.ts` — `"durable operation ledger crash-reconciles in_progress to outcome_unknown and rejects fingerprint mismatch"`; `server/test/mobile-operation-ledger.test.ts` — `"sqlite ledger keeps live in_progress visible and reconciles crash-interrupted rows to outcome_unknown"`; `server/test/mobile-protocol-core.test.ts` — `"operationId ledger dispatches once, rejects fingerprint reuse and keeps unknown outcomes private"` | **PASS** (V1–V4) |
| Client write-fence & `#453` `outcome_unknown` recovery without auto-replay | `mobile/tests/m13-security-audit-adversarial.test.ts` — `"write-fence and #453 outcome_unknown persist and hydrate without auto-replay across Composer, Inbox, Compose, and Direct Assistant"`; `mobile/tests/recovery-scope-journal.test.ts` — `"durable operation journal persists strict metadata only, promotes pending to unknown on restart, and never replays"`; `mobile/tests/recovery-model-restart.test.ts` — `"model journal is written before dispatch, survives app restart and recovers only through operations.status"` | **PASS** (V1–V4) |
| Subscription continuity, ack window, bounded replay & resync | `server/test/mobile-protocol-core.test.ts` — `"snapshot, ack window, replay, resync and subscription cancellation preserve continuity"`, `"bounded replay evicts old deltas and emits resync instead of pretending continuity"` | **PASS** (V1–V4) |
| Read cancel never cancels dispatched operations; deadlines sanitized | `server/test/mobile-protocol-core.test.ts` — `"read cancellation, in-flight limits and protocol.cancel never cancel operations"`, `"read deadlines abort the handler with deadline_exceeded and sanitized diagnostics"` | **PASS** (V1–V4) |
| Staged attachment upload cross-user/epoch binding & SHA-256 verification | `server/test/m13-security-audit-adversarial.test.ts` — `"durable operation ledger crash-reconciles in_progress to outcome_unknown and rejects fingerprint mismatch"` | **PASS** (V1–V4) |
| Opaque `userScope` & `do-not-persist` fail-closed partition isolation | `server/test/mobile-user-scope.test.ts` — `"Welcome exposes a stable opaque authenticated user scope for trusted cache partitions"`, `"reassigned devices and cross-user/cross-gateway pairing get distinct user scopes"`; `mobile/tests/m13-security-audit-adversarial.test.ts` — `"missing/invalid userScope forces do-not-persist and revoked/auth-rejected states clear sensitive scope"` | **PASS** (V1–V4) |
| Projection redaction & zero canary leakage | `server/test/m13-security-audit-adversarial.test.ts` — `"canary redaction audit strips API keys, Bearer tokens, cookies, PEM markers, and absolute paths"` | **PASS** (V1–V4; see **P2-1** for `sanitizeToolOutput` Cookie gap) |

## 4. ADR 0039 Compliance Traceability Matrix (Device Trust, SSH, E2EE Relay & Push)

| ADR 0039 Gate | Primary Evidence (File + Verbatim Test Name) | Status |
| --- | --- | --- |
| Single-use pairing, Gateway-signed decision, no privilege escalation | `server/test/m13-security-audit-adversarial.test.ts` — `"pairing rejects unrequested sessions.create, wildcards, expired intents, and revoked devices"`; `server/test/mobile-pairing-protocol.test.ts` — `"pairing protocol submits over mobile-protocol-v1 and returns a Gateway-signed scoped decision"`; `mobile/tests/m13-security-audit-adversarial.test.ts` — `"minimal pairing grants exclude sessions.create and all high-risk capabilities"` | **PASS** (V1–V4) |
| Revocation invalidates devices, grants, sessions, and caches | `server/test/m13-security-audit-adversarial.test.ts` — `"pairing rejects unrequested sessions.create, wildcards, expired intents, and revoked devices"`; `relay/test/m13-security-audit-adversarial.test.ts` — `"Relay enforces frame/queue/connection limits, rate limits, offline close, and live revocation"`; `mobile/tests/m13-security-audit-adversarial.test.ts` — `"missing/invalid userScope forces do-not-persist and revoked/auth-rejected states clear sensitive scope"` | **PASS** (V1–V4) |
| E2EE Noise_IK library gate (`snow 0.10.3`) | Rust core tests (`sovrel-mobile-security-core`, 21/21 pass) verify interop vectors & domain separation; **independent external crypto audit remains OPEN** | **BLOCKED(V5)** — Open Release Gate (**Info-4**) |
| SSH fixed tunnel policy, SGP1 preamble, host-key pinning, port `8060` rejection, tombstone | `server/test/m13-security-audit-adversarial.test.ts` — `"SSH fixed tunnel enforces SGP1 preamble, host-key pinning, port 8060 rejection, and live revocation + tombstone"`; `server/test/mobile-ssh-direct.test.ts` — `"creates a ready policy only with complete verified restrictions and fixed target"`, `"requires a dedicated mobile listener port distinct from HTTP and SSH ports"`, `"only the exact canonical loopback Gateway target is authorized"` | **PASS** (V1–V4; see **P2-2**) / **BLOCKED(V5)** live OpenSSH host matrix |
| Mobile SSH fixed-forward client opaque handles, algorithm checks & failed-close quarantine | `mobile/tests/m13-security-audit-adversarial.test.ts` — `"SSH fixed-forward client rejects PEM handles, bad algorithms, port 8060, and quarantines failed closes"`; `mobile/tests/ssh-direct-client.test.ts` — `"rejects PEM/raw secret-looking credential handles before native access"`, `"connect cleanup failures degrade the client and retain the native handle for every rejection path"`, `"failed late-tunnel cleanup after revocation keeps the handle and blocks retry"` | **PASS** (V1–V4) / **BLOCKED(V5)** native mobile build & Keychain/Keystore |
| Relay cross-tenant isolation, wrong/expired/revoked credentials & HMAC control authorizer | `relay/test/m13-security-audit-adversarial.test.ts` — `"cross-tenant control isolation and revoked/expired credentials fail closed"`; `relay/test/control-isolation.test.ts` — `"tenant A cannot read, mutate, revoke, or authorize with tenant B resources"`, `"account token lookup is exact and never cross-authenticates another tenant"` | **PASS** (V1–V4) |
| Relay E2EE ciphertext opacity, limits, offline close & rate limiting | `relay/test/m13-security-audit-adversarial.test.ts` — `"E2EE ciphertext canary opacity across Relay routes and zero leakage in Push or logs"`, `"Relay enforces frame/queue/connection limits, rate limits, offline close, and live revocation"`; `relay/test/control-limits.test.ts` — `"IP join rate limiting applies backpressure without starving other addresses"`, `"per-account join budgets are isolated and return retry-after"` | **PASS** (V1–V4) / **BLOCKED(V5)** live public TLS Relay |
| Push token registry & dispatcher opacity (3-field opaque envelope only) | `relay/test/m13-security-audit-adversarial.test.ts` — `"E2EE ciphertext canary opacity across Relay routes and zero leakage in Push or logs"`; `relay/test/push-dispatcher.test.ts` — `"provider receives only the three-field opaque envelope"`, `"ambiguous provider acceptance is never retried"`, `"invalid provider token invalidates the binding and blocks later sends"`; `relay/test/control-isolation.test.ts` — `"a push token already bound in one tenant cannot be claimed by another tenant"` | **PASS** (V1–V4) / **BLOCKED(V5)** live APNs/FCM |
| Static mobile JS/TS runtime hygiene (`Buffer` / `node:`) | `mobile/tests/m13-security-audit-adversarial.test.ts` — `"static assertion: zero Node Buffer usage or node: imports in production mobile/src runtime code"` | **PASS** (V1–V4; see **Info-5**) |

## 5. ADR 0040 Compliance Traceability Matrix (Direct Model Gateway & Agent Tool Boundary)

| ADR 0040 Gate | Primary Evidence (File + Verbatim Test Name) | Status |
| --- | --- | --- |
| Vault HKDF-SHA256 / AES-256-GCM encryption, AAD binding, tampering, masking & redaction | `server/test/m13-security-audit-adversarial.test.ts` — `"Direct Model Gateway enforces vault AAD crypto, masking, SSRF/DNS rejection, and cross-tenant 404 isolation"`; `server/test/model-gateway-vault-crypto.test.ts` — `"normalizes credentials and exposes only a short mask"`, `"derives a model-gateway-specific key and length-prefixed AAD"`, `"AES-256-GCM round-trips without embedding plaintext and zeroes callback buffers"`, `"ciphertext, nonce, tag, key, and binding mismatches fail closed as corrupt"` | **PASS** (V1–V4) |
| Base URL classification, SSRF, metadata/loopback/reserved IP, DNS verification & redirect posture | `server/test/m13-security-audit-adversarial.test.ts` — `"Direct Model Gateway enforces vault AAD crypto, masking, SSRF/DNS rejection, and cross-tenant 404 isolation"`; `server/test/model-gateway-vault-url.test.ts` — `"blocks public endpoints that use HTTP, loopback, private, or special addresses"`, `"rejects credentials, query/fragment, traversal, encoded separators, and unsupported ports"`, `"classifies literal addresses and validates every DNS answer at connect time"` | **PASS** (V1–V4) |
| Cross-tenant 404 isolation & sanitized public projection (no URL/Key/prompt) | `server/test/m13-security-audit-adversarial.test.ts` — `"Direct Model Gateway enforces vault AAD crypto, masking, SSRF/DNS rejection, and cross-tenant 404 isolation"`; `server/test/mobile-model-gateway.test.ts` — `"mobile model Gateway route uses real Windows chat service with a deterministic substitute"` | **PASS** (V1–V4) |
| Mid-stream abort/disconnect without secret leak or auto-replay; `operation_payload_conflict` | `server/test/m13-security-audit-adversarial.test.ts` — `"Direct Model Gateway enforces vault AAD crypto, masking, SSRF/DNS rejection, and cross-tenant 404 isolation"`; `mobile/tests/recovery-model-restart.test.ts` — `"model journal isolation follows server-derived user and grant scope without replaying across re-pair"`, `"stale dispatch cannot overwrite a journal record promoted to outcome_unknown"` | **PASS** (V1–V4) |
| Agent Runtime tool-call, approval, read-only, traversal, budget & crash-fence boundaries | `server/test/m13-security-audit-adversarial.test.ts` — `"Model Agent Runtime rejects traversal, unapproved writes, unknown tools, and exhausted budgets"`; `server/test/model-gateway-agent-runtime.test.ts` — `"prompt injection cannot bypass approval and tool output is redacted before model context"`, `"absolute, traversal, device and cross-workspace paths fail before adapter dispatch"`, `"model, tool, token and wall budgets stop before the next unsafe dispatch"`, `"a crash after the dispatch fence recovers as outcome_unknown without re-dispatch"`, `"token budget with unavailable usage becomes outcome_unknown instead of a guessed success"` | **PASS** (V1–V4; see **P2-1**) |

## 6. Read-Only `npm audit --json` Results (No `--fix` Applied)

| Workspace | Exit Code | Critical | High | Moderate | Low | Info | Total | Notes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Root (`npm --prefix . audit --json --omit=dev`) | `0` | 0 | 0 | 0 | 0 | 0 | **0** | Clean production dependency tree |
| Relay (`npm --prefix relay audit --json`) | `0` | 0 | 0 | 0 | 0 | 0 | **0** | Clean (`ws@8.23.4`) |
| Mobile (`npm --prefix mobile audit --json`) | `1` | 0 | **2** | **6** | 0 | 0 | **8** | All non-M13-transport/crypto transitive packages: **High (2, `fixAvailable: false`)**: `css-select` (`<=6.0.0`), `domutils` (`<=4.0.2`, e.g. `GHSA-42h4-gpjh-8xhf`, `GHSA-67qx-9g9r-35qr`) via `react-native-svg` -> `lucide-react-native`; **Moderate (6)**: `css-what` (`2.0.0 - 8.0.0`, `GHSA-4x64-245j-54h4`, `GHSA-2xp8-p559-r942`, `GHSA-9j36-46c5-8qff`), `minimatch` (`7.0.0 - 11.0.7`, `GHSA-g3hv-75wg-m249`, `GHSA-c859-jr93-m5j4`), `@expo/fingerprint` (`>=0.11.12-canary-20250303-4dba60e`), `expo` (`>=53.0.0-canary-20241211-61c49bd`; npm suggests semver-major downgrade to `expo@52.0.49` — do **not** apply blindly), `react-native-svg` (`>=10.1.0`), `lucide-react-native` (`*`). |

## 7. Findings Table (P0 / P1 / P2 / Info)

Summary: **0 P0**, **0 P1**, **2 P2**, **5 Info** (incl. 1 open release gate).

| ID | Severity | Location | Finding & Impact | Recommended Follow-Up |
| --- | --- | --- | --- | --- |
| P2-1 | P2 | `server/src/modelGateway/agent/security.ts:36-57` | `sanitizeToolOutput()` (redaction chain lines 36–57; truncation ends at line 60) strips PEM blocks, `Bearer`, `authorization`, `api_key`, `x-api-key`, `access_token`, `refresh_token`, `password`, `secret`, `sk-`/`ghp_`/`gho`/`github_pat`/`xox[baprs]`/`AIza`, Windows/UNC/`file:///`/`~/` paths, and `/Users|/home|/root|/mnt|/var|/etc`, but omits `Cookie:` / `Set-Cookie:` header patterns and `/tmp/`, `/opt/`, `/usr/`, `/private/` POSIX prefixes (covered in `projectionSanitizer.ts` and `agySwarm/firewall.ts`). Observed directly in `server/test/m13-security-audit-adversarial.test.ts`. Not P0/P1 because tool output is never an authorization boundary and mobile projections apply `projectionSanitizer`. | Extend `sanitizeToolOutput()` regex coverage to align with `projectionSanitizer.ts`. |
| P2-2 | P2 | `server/src/mobile/ssh/ingress.ts:501-509` | In `SshDirectProtocolIngress.#handleSessionFrame`, `#assertStillAuthorized(state)` runs before and after `session.open()` (lines 487, 489), inside `acceptBinary` (line 495), inside `#sendProtocol`, and on the 1s `#revalidateTimer`, but not inside `acceptJson` (lines 501–509) before each individual JSON message when multiple length-prefixed JSON messages arrive in one decrypted Noise frame (compare `server/src/mobile/gateway/relayConnectionManager.ts:501-506`, which re-checks inside `acceptJson`). | Add `this.#assertStillAuthorized(state)` inside `acceptJson` for exact parity with Relay ingress. |
| Info-1 | Info | `server/src/mobile/protocol/connection.ts:783, 785` | `opaqueMobileUserScope()` passes `"\\u0000"` (literal 6 ASCII chars `\u0000`) instead of a NUL byte `"\u0000"` in both the prefix and separator updates. Still deterministic and collision-safe for UUID/ObjectId IDs and matches `server/test/mobile-user-scope.test.ts`. | Keep as-is or migrate with a version bump (`v2`) if delimiter format is ever revised. |
| Info-2 | Info | `server/src/mobile/models/authorization.ts:129-141, 143-152`, `server/src/mobile/inbox/authority.ts:303-331` | `MobileModelAuthorizer` and `GatewayMobileInboxAuthority` evaluate connection-time `auth.grantScopes` when populated; live mid-session revocation enforcement relies on the transport boundaries (`GatewayRelayConnectionManager` and `SshDirectProtocolIngress`). | Document that any future non-Relay/non-SSH caller must re-check `identityRepository` live on each request. |
| Info-3 | Info | `mobile/package-lock.json` | 8 non-M13-transport `npm audit` findings (2 high, 6 moderate). Zero vulnerabilities in root `--omit=dev` or `relay`. | Track upstream Expo / `react-native-svg` upgrades without downgrading Expo. |
| Info-4 | **Open Gate** | `packages/mobile-e2ee` / ADR 0039 §4.2 | **The ADR 0039 `snow 0.10.3` Noise_IK independent cryptographic audit gate remains OPEN.** Local adversarial suites and Rust interop vectors do not satisfy or bypass that gate. | Complete independent external cryptographic review before public Relay launch. |
| Info-5 | Info | `mobile/src/notifications/notifications.test.ts`, `mobile/src/features/artifacts/fixtureGateway.ts:49` | Production `mobile/src/**` runtime code contains zero Node `Buffer` usage and zero `node:` imports. Only `notifications.test.ts` imports `node:test`/`node:assert` and `fixtureGateway.ts:49` holds a mock diff string literal. | Optional cleanup: move `notifications.test.ts` under `mobile/tests/`. |

## 8. Residual Risk Register

| Risk | Likelihood | Impact | Mitigation / Tracking |
| --- | --- | --- | --- |
| `snow 0.10.3` Noise_IK prototype lacks formal third-party audit | Low–Med | High | Hard release gate (**Info-4** / ADR 0039 §4.2) blocks public Relay launch until reviewed. |
| Process-in-memory nonce replay cache in Gateway `/internal/mobile-relay/authorize` | Low | Med | ADR 0039 §6.4 documents single-writer requirement; horizontal scale-out requires shared persistent nonce storage. |
| Compromised Relay operator metadata correlation (IP, timing, frame sizes, route IDs) | Med | Low–Med | E2EE hides all business payloads; Relay logs restrict fields to strict allowlist (`PublicRelayLogger`). |
| Unlocked/compromised physical mobile device or compromised Windows owner account | Low | High | Device/owner OS security boundary; rapid revocation kills live Relay/SSH routes, tombstones `authorized_keys`, and invalidates push bindings. |
| Non-M13 transitive npm advisories in `mobile/package-lock.json` | Low | Low–Med | Tracked in **Info-3**; zero advisories in server prod or relay dependencies. |

## 9. Explicit V5 Exclusions (Not Claimed Verified by `#420`)

- Physical iOS / Android hardware testing, Secure Enclave / Keychain / Keystore / StrongBox attestation, biometric prompts, and real OS background suspension.
- Real APNs / FCM push delivery, device tokens, lock-screen rendering, and platform notification permission flows.
- Real paid external Model Providers (`api.openai.com`, Anthropic, Gemini) and live billing/cost accuracy verification.
- Live public Relay TLS/WSS deployment, reverse proxy, certificate rotation, DDoS/WAF posture, and multi-replica nonce store.
- Live Windows OpenSSH multi-version matrix verification across target Windows Server / Windows 11 builds.
- Independent external cryptographic audit of the `snow` Rust Noise_IK prototype (**ADR 0039 §4.2 gate remains OPEN**).

## 10. Reproducible Verification Commands & Results

```powershell
# Base SHA check
git rev-parse HEAD  # 980bb4f1416943c02399009361cbdd3b533ce00b (before audit commit)

# Root checks & new server adversarial suite
npm run typecheck
# exit 0 (contracts, p2p-transport, server, web)
npm run check:lines
# exit 0 | [check-source-lines] OK: scanned 1505 file(s) (max: 800 lines in server/src/agents/registry.ts, limit: 800)
npm run check:i18n
# exit 0 | [i18n-audit] 0 unmigrated user-facing string(s)
node --import tsx --test server/test/m13-security-audit-adversarial.test.ts
# exit 0 | 7 tests, 7 pass, 0 fail (2.8 s)

# Relay typecheck & full suite (includes relay/test/m13-security-audit-adversarial.test.ts)
npm --prefix relay run typecheck && npm --prefix relay test
# exit 0 | 154 tests, 154 pass, 0 fail (52.4 s)

# Mobile typecheck, full suite, release scripts, line/i18n & native security (incl. Rust core)
npm --prefix mobile run typecheck && npm --prefix mobile test && npm --prefix mobile run test:release && npm --prefix mobile run check:lines && npm --prefix mobile run check:i18n && npm --prefix mobile run check:native-security
# exit 0 | test: 745 tests, 745 pass, 0 fail (18.3 s)
#        | test:release: 21 tests, 21 pass, 0 fail (1.2 s)
#        | check:lines: OK: scanned 320 file(s) (max: 800 lines in mobile/src/features/connect/connectionController.ts, limit: 800)
#        | check:i18n: [mobile-i18n-audit] 0 unmigrated user-facing string(s)
#        | check:native-security: cargo test --locked (sovrel-mobile-security-core): 21 passed; 0 failed

# Read-only supply-chain audits (no --fix)
npm --prefix . audit --json --omit=dev  # exit 0 | 0 vulnerabilities
npm --prefix relay audit --json         # exit 0 | 0 vulnerabilities
npm --prefix mobile audit --json        # exit 1 | 8 non-M13-transport vulnerabilities (0 crit, 2 high, 6 mod)
```
