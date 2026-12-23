# Windows Gateway P2P Adapter Evidence

- Issue: `#467` (M14 / P2P-07)
- Parent: `#460`
- Architecture: [ADR 0041](../adr/0041-relay-first-p2p-acceleration.md)
- Contract package: `@sovrel/p2p-transport` (`#465`)
- Implementation branch: `feat/issue-467-gateway-p2p`
- Implementation boundary: `server/src/mobile/p2p/**`, opt-in
  `server/src/mobile/gateway/runtime.ts` hook, package metadata, tests, and this
  evidence document

This work implements the Windows Gateway side of the P2P transport boundary. It
does not change Relay signaling/data, `mobile/**`, SSH ingress, path selection,
production policy, DNS, deployment, or release publishing.

## Runtime Lock

| Component | Pinned value | License | Evidence |
| --- | --- | --- | --- |
| `node-datachannel` | `0.33.7` | MPL-2.0 | Root `package.json`/`package-lock.json`, CycloneDX SBOM, third-party notice |
| Native `libdatachannel` | `0.24.6` | MPL-2.0 | Checked at runtime by `getLibraryVersion()`; pinned by `node-datachannel@0.33.7` |
| Windows x64 addon | `@node-datachannel/win32-x64-msvc@0.33.7` | MPL-2.0 | Lockfile integrity and SBOM hash |
| Transitive helper | `detect-libc@2.1.2` | Apache-2.0 | Lockfile integrity and SBOM hash |
| Supported Node | `>=18.20.0` for the addon; repository root requires `>=22.2` | n/a | Package manifests |

The dependency is exact-pinned. The loader is lazy and fails closed with
`p2p_runtime_unavailable` if the native module is absent, unsupported, or does
not report `libdatachannel 0.24.6`. `werift@0.29.4` is not silently substituted.

Evidence files:

- `server/src/mobile/p2p/compliance/node-datachannel.sbom.cdx.json`
- `server/src/mobile/p2p/compliance/THIRD_PARTY_NOTICES.md`
- `server/src/mobile/p2p/compliance/MPL-2.0.txt`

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
- **Live authorization:** the runtime hook resolves the current device, active
  grants, capability digest, grant revision, approved Relay route/bootstrap
  binding, device key epoch, route generation, policy revision, kill generation,
  Relay health, and optional lease on every stage. Every asynchronous boundary
  and protocol frame re-queries this state; revocation closes only the affected
  device.
- **Signed binding:** Offer, Answer, candidate batches, end-of-candidates, and
  confirm envelopes use the shared `@sovrel/p2p-transport` parsers, canonical
  digest encoders, stage rules, quotas, and replay checks. The final
  `p2pBindingDigest` binds the ticket, Offer, Answer, and primary transport
  profile.
- **ICE policy:** default RTC configuration uses `iceServers: []`,
  `enableIceTcp: false`, and no proxy/VPN/firewall/router changes. Public STUN
  and TURN are rejected. An explicit deployment may provide self-hosted `stun:`
  URLs only when the signed ticket allows the matching `stunServiceId`.
- **DataChannel:** Gateway is the Answerer and accepts exactly one
  `sovrel-p2p-v1` channel with empty protocol. It requires the negotiated
  `maxMessageSize` to support the 262,144-byte primary profile. The mobile
  Offerer is the sole channel creator and must open it reliable/ordered; the
  `node-datachannel` Answerer API does not expose the peer's DCEP reliability
  flags, so the Gateway enforces channel count, label, protocol, SDP limits, and
  profile, and the loopback test opens it with `ordered: true`.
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
- **Write safety:** staged P2P rejects write `operation` requests. Confirm
  requires an authenticated Noise session and zero in-flight plus zero
  `outcome_unknown` writes. Transport closure never replays a write and
  invalidates authorization on revocation.
- **Limits and lifecycle:** one unfinished attempt per `(gatewayId, deviceId)`,
  four concurrent attempts, eight active direct sessions, expiry eviction before
  limits, bounded tickets/candidates/signaling, five-second Noise handshake
  timeout, and 15-second Offer-to-ICE timeout. Per-attempt cleanup closes Noise,
  protocol, DataChannel, and PeerConnection in order.
  `node-datachannel.cleanup()` runs only when the adapter closes, never per
  attempt. A cleanup failure blocks new attempts until runtime restart.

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
  loopback between an initiator peer and the Gateway adapter through shared
  ticket/Offer/Answer/candidate contracts, real host candidates, a real reliable
  ordered DataChannel, a deterministic test Noise framing transform, the existing
  `mobile-protocol-v1` `hello/welcome` and read request path, and a 200,000-byte
  opaque logical message. This is loopback adapter evidence only; it is not
  mobile Noise_IK or cellular/NAT evidence.
- `server/test/mobile-p2p-runtime-hook.test.ts`: default-disabled Gateway
  runtime wiring and explicit opt-in adapter construction/close.

Local verification on 2026-12-23:

- New Gateway P2P suite: **20/20 passed** across adapter, lifecycle, loopback,
  and runtime-hook tests.
- Shared `@sovrel/p2p-transport` suite and package typecheck: **89/89 passed**.
- Existing Gateway Runtime/Relay/protocol regression selection: **18/18 passed**.
- `check-source-lines.mjs`: passed (800-line ceiling, highest changed source is
  `attempt.ts` at 798 lines).
- `i18n-audit.mjs --strict`: 0 unmigrated strings.
- `git diff --check`, package-lock JSON, and CycloneDX SBOM JSON: passed.
- Server TypeScript check: no errors in `server/src/mobile/p2p/**`,
  `runtime.ts`, or the new tests. The whole-repository invocation remains red
  only because this disk-constrained workspace intentionally skipped installing
  unrelated `jsonc-parser` and `node-pty` dependencies.

The test Noise transform is intentionally non-cryptographic; the repository's
`snow`-based Gateway sidecar did not yet expose the ADR 0041 P2P domain when
this adapter slice was built. The adapter passes a complete
`GatewayP2pNoiseBinding` (including the final `p2pBindingDigest`) to the
injected Noise engine and requires the engine to return that digest. This keeps
the transport boundary testable without claiming real P2P Noise
interoperability.

## Remaining External Evidence

The following remain unavailable on this branch and keep `#467` open:

- real iPhone/Android custom build with `react-native-webrtc@155.0.2` talking to
  this Gateway adapter with real `Noise_IK_25519_ChaChaPoly_BLAKE2s` domain
  `SovrelMobileE2EE/p2p/v1\0`;
- cross-end DataChannel + Noise throughput/RTT/CPU/memory measurements;
- NAT, CGNAT, IPv6-only, UDP-blocked, proxy/VPN, background/resume, and real
  permission-denial behavior;
- final signed Windows packaging, AV/signing checks, and real upgrade/uninstall
  cleanup evidence.

No loopback or deterministic result here is evidence of user-visible direct
acceleration, and Relay remains the default usable path.

