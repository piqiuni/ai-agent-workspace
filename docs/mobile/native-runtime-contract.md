# Sovrel Mobile native connection runtime

This document defines the boundary between the React Native connection UI and
the native security/runtime module required by #403. It is an implementation
contract, not evidence that a physical-device build has passed.

## Runtime resolution

`createDefaultMobileConnectionRuntime()` resolves the local Expo module in
`mobile/modules/sovrel-mobile-security` and its native registration
`SovrelMobileSecurity`.

- A compatible Development Build binds that module to the native security and
  E2EE adapters.
- Expo Go or a JS-only build lacks the custom module. The UI reports that the
  native security module is missing and pairing/connection fail closed.
- A module with missing methods or the wrong `contractVersion` is reported as
  incompatible. The runtime never falls back to a software key or plaintext.
- `hardwareBacked`, `biometricRequired`, and the software-fallback label come
  from the native module and are persisted in public connection metadata and
  shown in the connection UI; they are not inferred from the platform name.

The module contract is declared in
`mobile/src/security/nativeRuntimeBridge.ts`. Its methods are:

- synchronous `contractVersion: 1` plus an async capability/version probe;
- device identity creation;
- Gateway public-bundle fingerprint verification;
- persistent pairing-enrollment preparation/probing, submission state, and
  Gateway-signed decision verification/application;
- native Relay dialing (`relayOpen`, `relaySend`, `relayPoll`, `relayClose`)
  with native credential derivation, JOIN construction, and expiry/device/route
  binding;
- device/state revocation;
- opaque Noise IK handle creation, initiator/responder messages, finish, seal,
  open, and close.

The module keeps device seeds, static keys, Noise state, Relay join credentials,
and Relay sockets inside the native boundary. JavaScript receives public
bundles, fingerprints, opaque handles, route IDs, connection limits, and the
ciphertext/plaintext application frames needed by the protocol transport. It
has no credential-returning or credential-storing bridge method. Native code
derives the credential, builds and sends the JOIN frame, and zeroes temporary
byte buffers; JS receives only a relay handle plus application frames. Errors
are translated to stable security codes without passing native diagnostic text
to the UI or logs.

## Native package and secure state

The local module is registered for Apple and Android through
`expo-module.config.json`, and `app.plugin.js` adds the v1 contract marker to
the generated native configuration. `expo-modules-autolinking resolve` must
discover package `sovrel-mobile-security` on both platforms.

iOS uses a data-protection Keychain generic-password item with
`WhenUnlockedThisDeviceOnly` for the root seed, enrollment records, and
short-lived Relay credentials. The v1 Ed25519/X25519 identity is a software
identity protected by Keychain, so it reports `hardwareBacked: false`,
`biometricRequired: false`, and `keyProtection: "os-keychain-software"`.
`SecureEnclave.isAvailable` is reported separately because a hardware-backed
P-256 identity requires a new key epoch/protocol version under ADR 0039.

Android encrypts the same data with an AES-256-GCM AndroidKeyStore wrapping
key. Creation requests StrongBox where available, then TEE/Keystore, and only
then records the software-fallback label. `wrappingKeySecurityLevel` is one of
`strongbox`, `trusted-environment`, `software`, or `unknown`;
`wrappingKeyHardwareBacked` is true only for the first two explicit hardware
levels. Ed25519/X25519 operations remain software keys wrapped by Keystore, so
v1 still reports `hardwareBacked: false` and
`keyProtection: "os-keystore-wrapped-software"` rather than overstating
hardware immutability.

Enrollment records contain the signed redeem transcript inputs, a nonce, a
device Ed25519 signature, and native transport state. The receipt starts as
`prepared_not_submitted`; `markPairingSubmitted` advances it only after the
relay enrollment submission is acknowledged. `pairing.enroll` and
`pairing.status` are registered on the Gateway's `mobile-protocol-v1`
connection. Before approval, the enrollment Noise binding carries the
canonical empty grant-set digest rather than copying the bootstrap digest into
the capability-set field; the bootstrap digest remains its own binding field.
A terminal decision is signed with domain
`ai-agent-workspace/mobile-pairing-decision/v1\0` over its canonical JSON and
is bound to the expected gateway, request, bootstrap digest, device, key epoch,
grant set digest, routes, and expiry. The Rust core verifies the Ed25519
signature and one-way transitions before Kotlin/Swift mutates native state.
Approval derives native Relay credentials and removes the pairing code;
denied, expired, burned, and revoked states remove cached credentials.

Relay JOIN credentials are derived in Rust with HKDF-SHA256 using the decoded
pairing code as IKM, `sovrel-relay-join-v1\0` as salt, and
`sovrel-relay-join-token-v1\0<gatewayId>\0<routeId>` as info. Pending
enrollment can derive a bootstrap credential for the enrollment connection;
approval replaces it with the signed `credentialExpiresAt` value. No bridge
response returns credential bytes.

Revocation writes `revocation.v1.pending` before clearing core identity and
secure storage. If core revocation fails, the module clears secrets, restores
the pending journal, and reports the failure so the next native operation
retries completion. A requested device ID that differs from the active identity
returns the structured `device_identity_mismatch` error.

The Rust core in `mobile/modules/sovrel-mobile-security/core` derives separate
Ed25519, X25519, and Noise keys with HKDF domains, verifies canonical Gateway
fingerprints, runs the repository's `snow 0.10.3` Noise IK state machine, and
keeps live handshake/session state behind native handles. Revocation drops the
identity and every associated handshake/session handle. Noise sessions are
deliberately process-local and never resume across a restart.

## Durable connection metadata

Approved Gateway metadata is stored by `SecureConnectionMetadataStore` through
`expo-secure-store` using `WHEN_UNLOCKED_THIS_DEVICE_ONLY` on iOS and the
platform-backed Android store. It contains only the already-sanitized
`ApprovedGatewayRecord` fields. Every object layer uses exact key allowlists;
undeclared fields such as `token`, `joinToken`, `cookie`, `passphrase`,
`bearer`, `session`, `authorization`, `apiKey`, `privateKey`, and `secret` are
rejected recursively rather than filtered by a name blacklist.

SecureStore values are split on Unicode scalar boundaries into
generation-scoped chunks of at most 1,400 UTF-8 bytes. A small manifest is
written last, so a process death exposes
either the previous complete snapshot or the next complete snapshot, never a
partial JSON document. Corrupt manifests, missing chunks, duplicate record IDs,
and schema-invalid records fail closed with `connection_store_corrupt`. A new
manifest records replaced generations as pending cleanup and is written before
deletion. Cleanup failures surface `connection_store_cleanup_pending` on reads
and writes; neither save nor final-record removal reports success while any old
chunk remains. The retry action re-attempts deletion, confirms an empty manifest
update, and reloads the authoritative snapshot. The store supports at most 16
gateways and serializes concurrent mutations.

## Protocol client

`createMobileProtocolClientFactory()` implements the concrete
`mobile-protocol-v1` client over the encrypted frame transport:

- sends one UUID `hello` with protocol version 1;
- validates a bounded, duplicate-key-free UTF-8 JSON Welcome;
- rejects version, connection, digest, and limit mismatches;
- requests `capability.list` pages, enforces a stable digest across pages, and
  maps method descriptors to the capability projection consumed by the
  connection controller;
- settles pending work with explicit connection-lost/incompatible errors on
  transport loss.
- `request()` submits bounded named methods such as `pairing.enroll` and
  `pairing.status` only after handshake completion; operation IDs are passed
  through to the Gateway's operation ledger.

## Verification boundary

Node tests cover metadata restart/concurrency/corruption/cleanup retry,
recursive exact schemas, bridge binding and missing-module behavior, native
Relay handle ownership, enrollment submission/decision retrieval over Relay +
Noise + mobile protocol, wrong-device errors, hardware security-level
validation, and protocol negotiation. `cargo test` executes the native core's
identity derivation, cross-language Gateway fingerprint and pairing-enrollment
transcript vectors, Relay HKDF vector, Gateway-signed decision binding/scope/
one-way-transition checks, Noise handshake/record test, and revocation state.
The native-module check verifies 19 matching methods, native-only JOIN
ownership, pending-revoke journaling, secure-store primitives, config-plugin
wiring, and Android/iOS autolinking.

This Windows workspace has no iOS toolchain, Android JDK/NDK, or
`cargo-ndk`; Swift/Kotlin compilation and physical-device execution have not
run. Android builds require the Rust Android targets, `cargo-ndk`, and
`ANDROID_NDK_HOME` (or `ANDROID_NDK_ROOT`). iOS builds require macOS/Xcode and
the three Rust Apple targets. `snow` remains an unreviewed cryptographic
prototype under ADR 0039, so these checks are not V4/V5 evidence and do not
satisfy the public-Relay security-release gate.
