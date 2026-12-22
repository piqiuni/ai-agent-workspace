# @sovrel/p2p-transport

Pure-data, immutable contracts for ADR 0041 (`p2p-binding-v1`,
`p2p-signaling-v1`, `p2p-transport-v1`, `p2p-payload-v1` and
`p2p-quality-policy-v1`). The package has no runtime dependencies, opens no
sockets, imports no WebRTC/native code and does not contain a hash
implementation.

Digest preimages are canonicalized here. Adapters pass their platform SHA-256
primitive to the `derive*`/`create*BindingMaterial` helpers, or hash the
exported `encode*DigestInput` bytes independently. This keeps one wire contract
for mobile, Gateway and independent implementations without adding unaudited
cryptographic code.

## Contract Map

- `ticket.ts`: candidate tickets, signed ticket limits, ICE profiles, route
  generation inputs, offer/answer descriptions and candidate descriptors.
- `digests.ts`: staged `candidateTicketDigest`, `sessionScopeDigest`,
  `offerDigest`, `signalingBindingDigest`, `answerDigest`,
  `transportProfileDigest` and final `p2pBindingDigest`.
- `candidate.ts` and `signaling.ts`: candidate envelopes, authenticated
  signaling envelopes, stage-specific digest references, replay
  classification, sequence/quota guards and diagnostic redaction.
- `reports.ts`: route generation, capability negotiation, identity proof,
  quality policy/report evaluation, lease validation and separate transport
  stage flags.
- `fragmentation.ts`: exact Noise outer-frame boundaries, the fixed 68-byte
  `p2p-payload-v1` header, planning and fail-closed reassembly.
- `strict-json.ts` and `validation-core.ts`: strict JSON, exact-key parsing,
  bounded extensions, version rejection and sensitive-field rejection.

All parser outputs and exported constant/profile objects are recursively
frozen. Wire types use `readonly` fields.

## Canonical Encoding

`encodeDomainFields` writes the exact UTF-8 domain string (including its NUL),
then every field in its frozen schema order as:

```text
u32be(valueByteLength) || valueBytes
```

Value encoding:

- string: UTF-8 bytes
- non-negative safe integer: 8-byte unsigned big-endian (`u64be`)
- digest: raw 32-byte SHA-256 value
- boolean: one byte, `0x00` or `0x01`
- array: `u32be(itemCount) || each item as u32be(length) || value`

Field order is the declaration order in `digests.ts`; objects are never
key-sorted for preimages. Changing an order, width or representation requires a
new version.

Session scope follows the ADR 0041 table exactly:

1. `bindingVersion`, `protocolVersion`, `transportVersion`
2. `gatewayId`, `deviceId`
3. `gatewayKeyEpoch`, `deviceKeyEpoch`, `grantRevision`
4. `capabilitySetDigest`
5. `p2pPolicyRevision`, `killGeneration`, `routeGeneration`
6. `p2pSessionId`
7. `candidateTicketDigest`, `bootstrapDigest`, `connectionNonce`

`candidateTicketDigest` covers the canonical signed ticket body fields
(including ICE profiles, limits and validity times) and excludes
`authContext`/signature and non-authoritative `extensions`. The exact
`authContext` signature is verified by the transport adapter.

The two binding formulas concatenate raw 32-byte digests, without per-digest
length prefixes:

```text
signalingBindingDigest =
  SHA-256("sovrel-p2p-signaling-binding-v1\0" ||
          sessionScopeDigest || offerDigest)

p2pBindingDigest =
  SHA-256("sovrel-p2p-final-binding-v1\0" ||
          sessionScopeDigest || offerDigest ||
          answerDigest || transportProfileDigest)
```

The fixed golden preimages and SHA-256 values are in
`test/golden/p2p-transport-v1.json`.

## Signaling And Replay

The mobile role is always Offerer/Noise Initiator; Gateway is
Answerer/Responder. Envelope permissions by phase:

| Type | Sender | Required binding references |
| --- | --- | --- |
| `offer` | mobile, `seq=1` | `offerDigest` + `signalingBindingDigest`; final digest forbidden |
| pre-answer `candidate-batch` / `end-of-candidates` / `close` | either | `signalingBindingDigest` only |
| `answer` | gateway | `signalingBindingDigest` + `answerDigest` + `transportProfileDigest` + final `p2pBindingDigest` |
| post-answer `candidate-batch` / `end-of-candidates` / `close` | either | both signaling and final binding digests |
| `confirm` | either | both signaling and final binding digests + commit token digest |

Each sender role starts at `seq=1` and advances without reuse. A fully
identical `(p2pSessionId, senderRole, seq, nonce, canonical bytes)` retransmit
classifies as `idempotent`; changed content, role swap or nonce reuse fails
closed. `assertSignalingQuota` enforces 32 envelopes, 64 KiB per envelope,
256 KiB cumulative ciphertext and 32 candidates per end.

Candidate envelopes bind session, role, staged digests, candidate index and
candidate fields through `candidateDigest`. WebRTC TURN `relay` candidates,
public STUN and TURN profiles are rejected in v1.

## Noise And Fragment Boundaries

```text
DataChannel binary message (reliable, ordered, label "sovrel-p2p-v1")
  = one complete Noise outer frame
  = u32be Noise message length || Noise message
```

| Constant | Bytes |
| --- | ---: |
| `MAX_APPLICATION_PAYLOAD_BYTES` | 65,507 |
| `MAX_NOISE_MESSAGE_BYTES` | 65,535 |
| `MAX_NOISE_OUTER_FRAME_BYTES` | 65,539 |
| `MAX_HANDSHAKE_FRAME_BYTES` | 4,096 |
| `P2P_PAYLOAD_HEADER_BYTES` | 68 |
| `MAX_FRAGMENT_PAYLOAD_BYTES` | 65,439 |
| `MAX_LOGICAL_MESSAGE_BYTES` | 524,288 |
| `MAX_FRAGMENTS` | 16 |

The `werift-fallback-v1` profile is only valid through explicit negotiation and
uses 65,504 application bytes / 65,536 outer bytes. It must never accept
65,539 bytes by truncation.

`p2p-payload-v1` header layout (all integers big-endian; unknown versions,
kinds and nonzero reserved bits are rejected):

| Offset | Size | Field |
| ---: | ---: | --- |
| 0 | 4 | ASCII `SOVP` |
| 4 | 1 | `version=1` |
| 5 | 1 | `kind` (`1=json`, `2=binary`, `3=p2p-control`) |
| 6 | 2 | reserved flags, must be zero |
| 8 | 1 | `fragmentIndex` |
| 9 | 1 | `fragmentCount` |
| 10 | 2 | reserved, must be zero |
| 12 | 8 | `messageSeq` (`u64be`) |
| 20 | 8 | `logicalLength` (`u64be`) |
| 28 | 8 | `fragmentOffset` (`u64be`) |
| 36 | 32 | logical message SHA-256 |
| 68 | n | fragment bytes |

`logicalLength` is validated before any reassembly allocation. Fragments must
arrive contiguously from index 0 with exact cumulative offsets; gaps,
duplicates, reordering, metadata drift, digest mismatch and cross-message
interleaving permanently close the reassembler.

## State And Quality Separation

`deriveP2pStages` keeps six independent stages:

1. `candidateAvailable`: candidate gathering completed.
2. `iceConnected`: candidate completed and ICE/DataChannel connected.
3. `authenticated`: ICE connected, Noise IK authenticated, final binding
   verified and final digest present.
4. `qualityAccepted`: authenticated, quality state passed and the signed policy
   evaluation accepted.
5. `switchAllowed`: quality accepted and route generation, lease, policy,
   Relay health, write fence, unknown-write check and new connection epoch all
   current.
6. `directEffective`: only after `switchState=committed` and
   `effectivePath=direct`.

Quality thresholds come only from a validated `p2p-quality-policy-v1` object;
the contract does not hardcode a RTT or throughput percentage. Missing,
expired, stale, unknown-version or mismatched policies never produce
`qualityAccepted` or `switchAllowed`.

## Parsing, Extensions And Privacy

- Strict JSON rejects BOM, duplicate/escaped-equivalent keys, lone surrogates,
  raw control characters, non-finite numbers, trailing data and size/nesting
  limits.
- Unknown keys are rejected. Backward-compatible non-semantic metadata belongs
  only in bounded, namespaced `extensions` entries.
- Unknown top-level versions, protocol version strings, states and kinds fail
  closed; capability negotiation may report no common v1 and stays Relay-only.
- Parser inputs are scanned for secret/business fields such as passwords,
  tokens, private keys, credentials, prompts and file/message bodies. The only
  allowed ICE credential field is `webrtcDescription.icePassword`, bounded to
  the explicit WebRTC description schema.
- Offer/answer and candidate redactors remove SDP, ICE credentials, addresses,
  ports, priorities, nonces and candidate details.
- This package contains no UI wording, network configuration or mode switches.

## Verification

```powershell
npm run typecheck --workspace @sovrel/p2p-transport
npm test --workspace @sovrel/p2p-transport
npm run build --workspace @sovrel/p2p-transport
```

The suite covers golden digest/header vectors, every session-scope binding
field, role swap, candidate tampering, stale generations, expired tickets,
duplicate/replay conflicts, secret rejection, quality-policy denials, staged
state separation, exact 65,507/65,535/65,539 boundaries, 512 KiB reassembly and
all failure-closed fragmentation paths.
