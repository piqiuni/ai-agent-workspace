# Mobile P2P Transport Adapter

`P2pWebRtcAdapter` owns one background P2P attempt and never selects a route
or modifies Relay state. It uses `@sovrel/p2p-transport` for ticket, policy,
binding, candidate and Noise-frame contracts.

## Flow

1. Validate the signed ticket, exact pins, network state and local-network
   permission policy.
2. Create a data-only `RTCPeerConnection` and reliable/ordered
   `sovrel-p2p-v1` DataChannel. `iceServers` defaults to `[]`; only explicitly
   configured self-hosted STUN IDs present in the signed ticket are accepted.
   Public STUN, `stuns:`, TURN and credential-bearing ICE servers fail closed.
3. Emit the canonical data-only offer and phase binding, then trickle
   policy-checked candidates.
4. Verify the data-only answer, negotiated profile/max-message-size and
   recompute the final binding digest with the platform SHA-256 provider.
5. Wait for ICE plus DataChannel open, then drive the injected
   `P2pNoiseEngine` initiator handshake and native `finish()` state transition.
   There is no caller-controlled digest acknowledgement; authentication is
   admitted only after the engine returns a matching final-binding result and
   secure session.
6. After authentication, the transport seals/opens through that Noise session.
   Each DataChannel binary message is exactly one complete Noise outer frame.
   Because the current mobile native E2EE bridge caps frames at 65,535 bytes,
   mobile P2P uses an effective 65,535-byte outer frame / 65,503-byte payload
   limit and rejects 65,539-byte frames without truncation.

`cancel`, `close`, `notifyAppBackgrounded`, `notifyNetworkChanged`, native
lifecycle events and attempt timeouts all remove listeners, clear timers,
close the DataChannel and PeerConnection, then report cleanup state. A failed
cleanup blocks new attempts instead of leaking another native graph.

Expo Go and missing/incompatible native modules resolve to explicit
capability-unavailable results without loading `react-native-webrtc`.
