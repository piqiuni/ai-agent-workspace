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
- persistent pairing-enrollment preparation/probing and validated decision
  application;
- encrypted Relay join-credential storage and expiry/device/route-bound
  retrieval;
- device/state revocation;
- opaque Noise IK handle creation, initiator/responder messages, finish, seal,
  open, and close.

The module must keep device seeds, static keys, and Noise state inside the
native boundary. JavaScript receives public bundles, fingerprints, opaque
handles, route IDs, expiries, and ciphertext/plaintext frames needed by the
protocol transport. Short-lived Relay join credential bytes are the deliberate
v1 exception documented in ADR 0039 section 6.4: the JavaScript WebSocket
adapter owns them only for the JOIN write and zeroes every copy in `finally`.
Errors are translated to stable security codes without passing native
diagnostic text to the UI or logs.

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
then records the software-fallback label. Ed25519/X25519 operations remain
software keys wrapped by Keystore, so v1 still reports `hardwareBacked: false`
and `keyProtection: "os-keystore-wrapped-software"` rather than overstating
hardware immutability.

Enrollment records contain a signed preparation receipt and native transport
state. Credential retrieval returns only a previously stored, unexpired value
bound to the current device and route; it never manufactures a credential when
storage is missing. The pairing/Relay transport that submits enrollment and
delivers approval/credential records is outside this module and remains
required before a real pairing journey is complete. The native receipt
therefore reports `transportState: "prepared_not_submitted"`; the JS pairing
coordinator rejects that state as `enrollment_transport_unavailable` instead of
displaying a false "waiting for Windows approval" state.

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

## Verification boundary

Node tests cover metadata restart/concurrency/corruption/cleanup retry,
recursive exact schemas, bridge binding and missing-module behavior, credential
zeroization, and protocol negotiation. `cargo test` executes the native core's
identity derivation, cross-language Gateway fingerprint vector, Noise
handshake/record test, and revocation state. The native-module check verifies
16 matching methods, secure-store primitives, config-plugin wiring, and
Android/iOS autolinking.

This Windows workspace has no iOS toolchain, Android JDK/NDK, or
`cargo-ndk`; Swift/Kotlin compilation and physical-device execution have not
run. Android builds require the Rust Android targets, `cargo-ndk`, and
`ANDROID_NDK_HOME` (or `ANDROID_NDK_ROOT`). iOS builds require macOS/Xcode and
the three Rust Apple targets. `snow` remains an unreviewed cryptographic
prototype under ADR 0039, so these checks are not V4/V5 evidence and do not
satisfy the public-Relay security-release gate.
