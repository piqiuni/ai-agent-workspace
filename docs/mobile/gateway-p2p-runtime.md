# Windows Gateway P2P Adapter Evidence

- Issue: `#467` (M14 / P2P-07)
- Parent: `#460`
- Architecture: [ADR 0041](../adr/0041-relay-first-p2p-acceleration.md)
- Contract package: `@sovrel/p2p-transport` (`#465`)
- Implementation branch: `fix/issue-467-gateway-p2p-production-wiring`
- Implementation boundary: `server/src/mobile/p2p/**`, opt-in
  `server/src/mobile/gateway/runtime.ts` hook, package metadata, tests, and this
  evidence document

This work implements the Windows Gateway side of the P2P transport boundary. It
does not change Relay signaling/data, `mobile/**`, SSH ingress, path selection,
DNS, deployment, or release publishing. It uses the existing Relay opaque
`p2p_signaling` subchannel and Relay Noise session. Production activation is
explicit and default-disabled through `SOVREL_MOBILE_P2P=1` plus a bounded
policy file; enabling P2P while the mobile protocol is disabled fails startup.

## Runtime Lock

| Component | Pinned value | License | Evidence |
| --- | --- | --- | --- |
| `node-datachannel` | `0.33.7` | MPL-2.0 | Root `package.json`/`package-lock.json`, CycloneDX SBOM, third-party notice |
| Native `libdatachannel` | `0.24.6` | MPL-2.0 | Checked at runtime by `getLibraryVersion()`; pinned by `node-datachannel@0.33.7` |
| Embedded OpenSSL (Windows x64) | `3.6.5` | Apache-2.0 | Windows addon version string, source disclosure, notices, and SBOM |
| Windows x64 addon | `@node-datachannel/win32-x64-msvc@0.33.7` | MPL-2.0 | Lockfile integrity and SBOM hash |
| Transitive helper | `detect-libc@2.1.2` | Apache-2.0 | Lockfile integrity and SBOM hash |
| Supported Node | `>=18.20.0` for the addon; repository root requires `>=22.2` | n/a | Package manifests |

The dependency is exact-pinned. The loader is lazy and fails closed with
`p2p_runtime_unavailable` if the native module is absent, unsupported, or does
not report `libdatachannel 0.24.6`. `werift@0.29.4` is not silently substituted.
Source identity is recorded explicitly: npm publish `gitHead`
`ebaa2ac6d42ac6054022902ce07b3e6323fd808c`, `v0.33.7` tag commit
`e572f9232c3b7d9525eff9a981192efd25690a7f`, and `libdatachannel v0.24.6`
commit `6b1e2e620f1e37f0eafeee702eaea0043cb305fd` (tag object
`d9617a53201615ef729e99dc39ad6736982d0346`). The embedded Windows addon
reports `OpenSSL 3.6.5 29 Sep 2026`; its source is tag `openssl-3.6.5`
(tag object `f93be98fe7c796e92fc999dd1a21a5212d4e4f8e`, commit
`c8bd5a57108599ac650bbae77fcabe3109dab2e8`). The SBOM and notices are scoped
strictly to the shipped Windows x64 addon; other optional platform addons are
outside this attestation and are not covered.

Evidence files:

- `server/src/mobile/p2p/compliance/node-datachannel.sbom.cdx.json`
- `server/src/mobile/p2p/compliance/THIRD_PARTY_NOTICES.md`
- `server/src/mobile/p2p/compliance/MPL-2.0.txt`
- `server/src/mobile/p2p/compliance/SOURCE-DISCLOSURE.md`
- `server/src/mobile/p2p/compliance/Apache-2.0.txt`, `MIT.txt`,
  `BSD-3-Clause.txt`

The `#461` evaluation recorded zero direct advisories for
`node-datachannel@0.33.7` on 2026-12-23. Distribution must re-run `npm
audit`/OSV and confirm native package signing and MPL source availability before
release.

## Implemented Boundary

- **Authenticated input:** `GatewayP2pAdapter.openAttempt()` accepts a
  Gateway-side ticket projection produced after Relay/Noise authentication. It
  reparses the signed ticket, validates the Gateway Ed25519 signature, recomputes
  `candidateTicketDigest`/`sessionScopeDigest`, and compares the projection
  before allocating native resources.
- **Single-flight and replay:** Offer, candidate, end-of-candidates, confirm,
  and close processing are serialized. Exact repeated envelopes are idempotent;
  changed bytes, nonce reuse, and sequence gaps fail closed. One Offer produces
  one Answer/PeerConnection, one Confirm produces one result/fence, and closed
  `p2pSessionId` tickets remain tombstoned until their 15-second TTL expires.
  Gateway Answer and candidate nonces are reserved in the same shared set as
  inbound mobile nonces, preventing cross-role replay.
- **Live authorization:** the runtime hook resolves the current device, active
  grants, capability digest, grant revision, approved Relay route/bootstrap
  binding, device key epoch, route generation, policy revision, kill generation,
  Relay health, and a required bounded lease on every stage. Every asynchronous
  boundary and protocol frame re-queries this state; revocation closes only the
  affected device. Lease renewal replaces the active timer and cannot exceed
  the 60-second per-lease or 8-hour absolute cap.
- **Signed binding:** Offer, Answer, candidate batches, end-of-candidates, and
  confirm envelopes use the shared `@sovrel/p2p-transport` parsers, canonical
  digest encoders, stage rules, quotas, and replay checks. The final
  `p2pBindingDigest` binds the ticket, Offer, Answer, and primary transport
  profile.
- **ICE policy:** default RTC configuration uses `iceServers: []`,
  `enableIceTcp: false`, and no proxy/VPN/firewall/router changes. Public STUN
  and TURN are rejected. An explicit deployment may provide self-hosted `stun:`
  URLs only when the signed ticket allows the matching `stunServiceId`, the host
  appears in the explicit `stunAllowedHosts` allowlist, and the configured
  service maps to those URLs.
- **DataChannel:** Gateway is the Answerer and accepts exactly one
  `sovrel-p2p-v1` channel with empty protocol. It requires the negotiated
  `maxMessageSize` to support the 262,144-byte primary profile. The mobile
  Offerer is the sole channel creator and must open it reliable/ordered. The
  pinned `node-datachannel@0.33.7` wrapper does not expose remote DCEP
  reliability flags. Production `createNodeDataChannelRuntime()` therefore
  returns `getReliability() === null` and fails the channel closed; the
  loopback test's controlled-peer attestation is a test-only seam and is never
  used by production startup.
- **Noise and shared framing:** before authentication, one DataChannel binary
  message is one Noise handshake frame up to 4,096 bytes. After
  authentication, one message is exactly one complete Noise outer frame; the
  adapter validates the shared `65,507 / 65,535 / 65,539` boundaries, opens the
  Noise payload once, and feeds `p2p-payload-v1` fragments to
  `FragmentReassembler`. Outgoing logical messages are planned with
  `planFragments`, sealed per fragment, and sent without retry.
- **Protocol reuse:** authentication creates the existing
  `MobileProtocolConnection` and durable operation ledger via the Gateway
  runtime. `mobile-protocol-v1` JSON remains u32be length-prefixed inside the
  logical P2P message, matching Relay's protocol framing.
- **Production wiring:** `SOVREL_MOBILE_P2P=1` requires
  `SOVREL_MOBILE_P2P_POLICY_FILE`; invalid opt-in fails startup. The policy
  supplies bounded policy/kill/lease/session limits and optional self-hosted
  STUN allowlist data. Relay sessions allocate durable per-route generations,
  and the production policy provider derives the P2P lease from the live,
  authorized Relay session, explicitly binding `relaySessionId` to the
  authenticated Relay `connectionId`. No policy or flag keeps P2P disabled.
- **Authenticated signaling path:** once Relay Noise is established, `SRP1`
  `p2p_signaling` frames carry one Relay Noise outer frame each. The decrypted
  plaintext is strict UTF-8 JSON: either a `p2p-signaling-v1` envelope or one
  of the Gateway control messages `p2p.ticket.request`, `p2p.ticket.issued`,
  `p2p.lease.renew`, `p2p.confirmed`, and `p2p.error`. Lease updates are flat
  shared `LeaseReport` objects parsed and verified with `parseLeaseReport()` and
  `verifyLeaseReport()`; their `sessionStartedAt` is derived from the attempt's
  ticket epoch so it never predates ticket issuance. The Gateway issues
  short-lived signed `CandidateTicket` values, computes the ticket/session
  digests, calls `GatewayP2pAdapter.openAttempt()`, and routes
  Offer/Answer/candidates/close/confirm envelopes to the active handle. It
  renews leases on authenticated sessions and on mobile request. Terminal
  errors remain ordered in the outbound queue even if session cleanup marks the
  entry closed first. The signaling plaintext limit is 65,504 bytes so one
  Relay Noise outer frame fits the Relay's 65,536-byte ciphertext cap.
- **Staged quarantine:** before Confirm, only `hello`/`welcome`, requests
  explicitly admitted by `allowStagedRequest` for shadow resync, and their
  response/stream/ack traffic are allowed. Business reads, streams, and
  operations are rejected before `MobileProtocolConnection.receive()`.
- **Write safety:** confirm requires an authenticated Noise session and a real
  global fence over Relay and P2P `MobileProtocolConnection.inFlightCount()` plus
  durable `outcome_unknown` ledger rows. Confirmation re-authorizes after the
  asynchronous check and performs a final synchronous fence; unreadable write
  state has no zero fallback. Transport closure never replays a write and
  invalidates authorization on revocation. Durable `in_progress` rows left by a
  restart are reconciled to `outcome_unknown` at ledger startup. The Gateway
  accepts a confirm token only when a trusted write-fence provider supplies the
  generation; the default #467 runtime has no such provider and fails confirm
  closed until the #469 switch fence is wired.
- **Limits and lifecycle:** one unfinished attempt per `(gatewayId, deviceId)`,
  four concurrent attempts, eight active direct sessions, expiry eviction before
  limits, bounded tickets/candidates/signaling, five-second Noise handshake
  timeout, and 15-second Offer-to-ICE timeout. Per-attempt cleanup closes Noise,
  protocol, DataChannel, and PeerConnection in order.
  `node-datachannel.cleanup()` runs only when the adapter closes, never per
  attempt. `GatewayP2pNoiseChannel.close()` cancels and awaits an in-progress
  responder. If abort races an accepted `begin`, the engine returns the late
  handle to the owning channel, which closes and retains it for retry if close
  fails. A cleanup failure propagates, blocks new attempts, and stays
  quarantined until process restart.

## Deterministic and Loopback Evidence

- `server/test/mobile-p2p-adapter.test.ts`: signed ticket/projection rejection,
  authority re-queries, stale grants/generations, STUN/TURN policy, one attempt
  per device, 4/8 limits, expiry eviction, and multi-device revocation isolation.
- `server/test/mobile-p2p-lifecycle.test.ts`: DataChannel validation, handshake
  and outer-frame strictness, exact 65,539-byte frame, 65,540-byte two-fragment
  message, 200,000-byte opaque logical reassembly, gap/duplicate failures,
  cancellation/revocation races, cleanup failure blocking, write fences,
  staged-operation rejection, ticket expiry, and lease expiry.
- `server/test/mobile-p2p-loopback.test.ts`: real `node-datachannel@0.33.7`
  production-runtime no-options channel check proving `getReliability()`
  returns `null`, plus controlled-peer loopback between an initiator peer and
  the Gateway adapter through shared ticket/Offer/Answer/candidate contracts,
  real host candidates, a test-opened `ordered: true` DataChannel, the test-only
  reliability attestation, a deterministic test Noise framing transform, the
  existing `mobile-protocol-v1` `hello/welcome` and read request path, and a
  200,000-byte opaque logical message. This is loopback adapter evidence only;
  it is not mobile Noise_IK or cellular/NAT evidence.
- `server/test/mobile-p2p-noise-sidecar.test.ts`: host V2/V3 Rust Noise sidecar
  probe, production-startup sidecar validation, close-failure handle retention,
  and complete P2P IK domain handshake with encrypted records using #519's
  `SovrelMobileE2EE/p2p/v1\0` domain and 65,539-byte outer-frame bound.
- `server/test/mobile-p2p-production-signaling.test.ts`: authenticated Relay
  `SRP1` dispatch, ticket issuance and Ed25519 verification, production
  `openAttempt`, Offer/Answer routing, Noise authentication, shared
  `LeaseReport` parsing/verification and renewal, terminal DataChannel error
  delivery, unknown-session rejection, malformed-message isolation, and
  Relay-close cleanup.
- `server/test/mobile-p2p-relay-frame.test.ts`: Relay `SRP1` header validation,
  role separation, malformed-frame rejection, and the 65,536-byte ciphertext
  boundary.
- `server/test/mobile-p2p-production-startup.test.ts`: opt-in policy loading,
  invalid opt-in rejection, production adapter/policy/shared-sidecar wiring,
  mobile-disabled P2P rejection, connection-bound Relay lease boundaries, and
  durable route-generation persistence.
- `server/test/mobile-p2p-runtime-hook.test.ts`: default-disabled Gateway
  runtime wiring, policy-inspect revocation race, durable unknown-write state,
  and begin-only `in_progress` crash recovery.
- `server/test/mobile-gateway-revoke-race.test.ts`: Relay retired-write state
  remains visible while the socket close await is pending.
- `server/test/mobile-p2p-review-regressions.test.ts`: close/revoke races after
  every await, single-flight Offer/Confirm, replay/nonce/sequence and consumed
  ticket tombstones, two-way nonce reservation, required/renewed and
  non-future-dated leases, Offer-embedded candidate quota, global Relay+P2P
  write gate, staged quarantine/shadow path, unverifiable DataChannel
  reliability, and OpenSSL/native-addon SBOM attribution.
- `server/test/mobile-noise-transport.test.ts`: Rust Noise sidecar protocol and
  frame limits, including an abort racing an accepted `begin` with a failed
  first close and successful retained-handle retry.

Local verification on 2026-12-23:

- Gateway P2P and production-wiring suite: **58/58 passed** across adapter,
  lifecycle, loopback, runtime-hook, review-regression, production-signaling,
  relay-frame, production-startup, and host Rust Noise sidecar tests.
- Existing Gateway Runtime/Relay/protocol/noise regression selection:
  **36/36 passed**.
- Shared `@sovrel/p2p-transport` suite: **89/89 passed**.
- Exact CI `npm run test:mobile-p2p-gateway` command with the real Windows
  sidecar and `SOVREL_REQUIRE_MOBILE_E2EE_TESTS=1`: **10/10 passed**.
- `check-source-lines.mjs`: passed (800-line ceiling).
- `i18n-audit.mjs --strict`: 0 unmigrated strings.
- `git diff --check` passed.
- Focused server TypeScript check for all changed mobile Gateway/P2P files and
  tests passed. Whole-repository typecheck remains red only because this
  workspace intentionally skipped installing unrelated `jsonc-parser` and
  `node-pty` dependencies.

The loopback test supplies a controlled-peer reliability attestation and is
explicitly not production evidence. Because `node-datachannel@0.33.7` exposes
no remote DCEP flags, production `getReliability()` remains `null` and fails
closed. The host V2/V3 sidecar tests use the shared Rust Noise implementation
and prove the P2P IK domain handshake and close behavior; they are not real
mobile device evidence. CI builds the host sidecar and runs
`mobile-p2p-noise-sidecar.test.ts` on both Ubuntu and Windows with
`SOVREL_REQUIRE_MOBILE_E2EE_TESTS=1`; this does not substitute for mobile/V5
evidence.

## Remaining External Evidence

The following remain unavailable on this branch and keep `#467` open:

- real iPhone/Android custom build with `react-native-webrtc@155.0.2` talking to
  this Gateway adapter over the documented Relay signaling control path with
  real `Noise_IK_25519_ChaChaPoly_BLAKE2s` domain
  `SovrelMobileE2EE/p2p/v1\0`;
- a pinned native API or upstream change that exposes remote DCEP
  ordered/reliable flags for independent verification;
- cross-end DataChannel + Noise throughput/RTT/CPU/memory measurements;
- NAT, CGNAT, IPv6-only, UDP-blocked, proxy/VPN, background/resume, and real
  permission-denial behavior;
- final signed Windows packaging, AV/signing checks, and real upgrade/uninstall
  cleanup evidence.

No loopback or deterministic result here is evidence of user-visible direct
acceleration, and Relay remains the default usable path.

