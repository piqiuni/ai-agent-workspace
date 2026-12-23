# Gateway P2P Adapter

This directory is the Windows Gateway boundary for ADR 0041. It is deliberately
separate from Relay signaling, SSH ingress, and the mobile client.

## Module Map

- `adapter.ts`: attempt registry, one-attempt-per-device isolation, four
  concurrent attempts, eight active direct sessions, consumed-ticket tombstones,
  revocation, and shutdown.
- `attempt.ts` / `attemptPeer.ts`: Offer/Answer handling, candidate exchange,
  single-flight signaling, replay/sequence state, lease enforcement,
  DataChannel lifecycle, authority re-checks, and local resource cleanup.
- `attemptProtocol.ts`: reuse of the existing `mobile-protocol-v1` connection
  and operation ledger, staged quarantine (hello/welcome and explicitly allowed
  shadow resync only), and global write fencing.
- `lease.ts` / `replay.ts` / `writeGate.ts`: bounded lease renewal, inbound
  Offer/candidate/confirm replay tracking, a shared two-role nonce set, and
  Relay+P2P+ledger write state.
- `config.ts` / `productionPolicy.ts` / `routeState.ts`: explicit startup
  opt-in, bounded deployment policy, live Relay-session lease derivation, and
  durable per-route generation persistence.
- `attemptSignaling.ts` / `signaling.ts`: authenticated ticket projections,
  digest-bound Offer/Answer/candidate envelopes, quotas, and replay-safe output.
- `frameBridge.ts`: one DataChannel binary message per Noise frame, Noise_IK
  handshake timeout, `p2p-payload-v1` fragmentation/reassembly, and the exact
  65,507 / 65,535 / 65,539-byte boundaries.
- `nodeRuntime.ts`: lazy `node-datachannel@0.33.7` loading with a strict
  `libdatachannel 0.24.6` native-version check. Production returns unverified
  reliability (`null`) because the pinned wrapper exposes no remote DCEP flags;
  only a controlled test peer may inject an explicit test attestation.
- `productionSignaling.ts` / `ticketIssuer.ts` / `relaySignalingFrame.ts`:
  authenticated Relay `SRP1` dispatch, signed ticket issuance, `openAttempt`
  wiring, signaling routing, and bounded flat `LeaseReport` renewal parsed and
  verified with the shared contract.
- `rustNoiseEngine.ts`: adapter from `GatewayP2pNoiseEngine` to the shared Rust
  `noise_gateway` sidecar using the ADR 0041 P2P domain and RouteBinding digest.
- `sdp.ts` / `ice.ts`: SDP and candidate validation, UDP-only policy, and
  explicit self-hosted STUN configuration. Default configuration uses
  `iceServers: []`, disables ICE/TCP, and never enables TURN or public STUN.
- `runtimeAuthority.ts`: live Gateway device/grant/route checks used by the
  opt-in `MobileGatewayRuntime` hook.

## Lifecycle Rules

- `GatewayP2pAdapter.openAttempt()` only accepts a projection marked
  authenticated by the upstream Relay signaling exchange. The ticket signature,
  canonical digests, current device key epoch, grant revision, capability
  digest, route generation, policy revision, kill generation, and bootstrap
  digest are still recomputed and re-queried before any native resource is used.
- Every asynchronous boundary re-queries authority. Revocation and stale
  generations close the affected session without affecting Relay or other
  devices. Active sessions require a lease bounded to 60 seconds per renewal and
  8 hours absolute; `sessionStartedAt` derives from the ticket/attempt epoch so
  it never predates ticket issuance, future-dated lease timestamps are
  rejected, and renewal reschedules the timer. Lease updates use the shared
  flat `LeaseReport` contract rather than an operation wrapper.
- A new ticket supersedes only an unfinished attempt for the same device. An
  active direct session requires an explicit close or revocation before another
  attempt is allowed.
- `DataChannel` must be the single `sovrel-p2p-v1`, reliable/ordered binary
  channel with an empty protocol. The negotiated `maxMessageSize` must support
  the 262,144-byte primary profile. The pinned native API does not expose
  remote DCEP flags, so production `getReliability()` returns `null` and the
  attempt fails closed. Loopback tests use a controlled-peer test attestation
  only.
- Local peer connections, channels, Noise handles, and protocol connections are
  closed per attempt. `node-datachannel.cleanup()` is called only when the
  Gateway adapter itself closes. A failed native cleanup blocks later attempts.
- `GatewayP2pNoiseChannel.close()` aborts and awaits an in-progress responder;
  if abort races an accepted `begin`, the engine returns that late handle to
  the owning channel. Failed sidecar close/abort calls propagate and retain the
  handle for retry/quarantine instead of reporting cleanup complete.
- Terminal P2P errors are queued with closed-session delivery permitted so
  `onClosed` cleanup cannot race ahead and drop the last `p2p.error`.
- Before Confirm, staged P2P permits only `hello`/`welcome` and requests
  explicitly admitted as shadow resync, including their stream acknowledgements.
  Business reads, streams, operations, and opaque logical messages are blocked.
  Confirmation requires an authenticated Noise session and a global Relay+P2P
  `inFlightCount` plus durable `outcome_unknown` fence; the adapter never
  replays a write when changing transport. Durable rows left `in_progress` by a
  restart are recovered as `outcome_unknown` and keep blocking writes.
- Default STUN/TURN, VPN, firewall, proxy, and router configuration is absent.
  Deployments may explicitly pass self-hosted `stun:` URLs only when the signed
  ticket allows the matching `stunServiceId`, the host is present in the
  explicit `stunAllowedHosts` allowlist, and the service maps to those URLs.

## Verification

See `docs/mobile/gateway-p2p-runtime.md` for dependency, SBOM, test, and
cross-end evidence boundaries.

