# Sovrel Mobile E2EE Prototype

Bounded Rust prototype for Issue #396. It implements the ADR 0039 candidate
Noise IK channel over `snow 0.10.3` and is intentionally **not** approved for
public Relay production use.

## Fixed protocol

- Noise protocol name: `Noise_IK_25519_ChaChaPoly_BLAKE2s`.
- Mobile is initiator; Windows Gateway is responder.
- Handshake prelude: `SME1 || version(1) || suite(1) || reserved(0) || nonce(32)`.
- The Noise prologue binds protocol domain, prelude, Gateway/device IDs,
both key epochs, capability-set digest, Route binding and bootstrap digest.
- Relay and SSH keep `SovrelMobileE2EE/v1\0`. P2P uses
  `SovrelMobileE2EE/p2p/v1\0` and canonical route tag `3` followed by the raw
  32-byte final `p2pBindingDigest`; all-zero P2P digests fail closed.
- Static X25519 keys are dedicated transport keys. They must be supplied by a
native key provider and must not be copied from SecretBundle or exposed to JS.
- Every encrypted record authenticates version, direction and a per-direction
sequence number inside the Noise ciphertext. Any malformed, reordered, replayed
or tampered record permanently closes that local session.

## Wire limits

`snow` accepts at most 65,535 bytes per Noise message. Each inner record has a
12-byte header and a 16-byte AEAD tag, so one record carries at most 65,507
application bytes. Larger ADR 0038 frames must be split by the upper transport
adapter across ordered records. The outer record is `u32be(ciphertext_len) ||
ciphertext`; the outer length is not trusted before validation.

Sequence numbers start at zero independently in each direction. A new
connection, Route switch, key rotation or revoked session requires a fresh
Noise handshake; this prototype deliberately provides no silent rekey or
session-resume path.

## Prototype API

1. Verify a `HandshakePrelude` and build the same `ChannelBinding` on both ends.
2. Start `InitiatorHandshake` on mobile with the approved Gateway static public
key and `ResponderHandshake` on Gateway with its static private key.
3. Exchange one framed Noise message in each direction.
4. Check the remote static public key against pairing/Grant state when
finishing the handshake.
5. Use `SecureSession::seal` and `open`; call `close` on every disconnect,
revocation or key-epoch change.

`StaticKeypair` redacts debug output and zeroizes its own private-byte buffer.
The `snow` state does not claim complete `ZeroizeOnDrop` coverage; that remains
part of the independent security review.

## Verification

Run from this directory:

```powershell
cargo test --locked
cargo fmt --check
```

The unit tests cover a frozen deterministic handshake/record vector, real P2P
domain/prologue and final-digest binding, random handshakes, identity/prologue
mismatch, tamper, replay, reorder, cross-session ciphertext, exact
65,507/65,535/65,539 boundaries and session closure. The JSON
vector is also checked by `server/test/mobile-e2ee-contract.test.ts` using an
independent TypeScript encoder for the prelude/prologue boundary.

## Release gates not satisfied here

- `snow 0.10.3` has not received the independent security audit required by
S4/S6.
- No fuzzing campaign, cross-iOS/Android Rust build, performance/memory trace
or complete zeroization review has run.
- No Windows Gateway N-API/Nitro binding or Relay integration exists yet.
- The 65,507-byte record limit does not yet have a streaming fragmentation
adapter for the 512 KiB attachment block described by ADR 0038.
- Real-device, Relay-network and key-store acceptance remain external gates.
