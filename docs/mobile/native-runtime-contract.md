# Sovrel Mobile native connection runtime

This document defines the boundary between the React Native connection UI and
the native security/runtime module required by #403. It is an implementation
contract, not evidence that a physical-device build has passed.

## Runtime resolution

`createDefaultMobileConnectionRuntime()` resolves the optional Expo module
`SovrelMobileSecurity` with `requireOptionalNativeModule`.

- A compatible Development Build binds that module to the native security and
  E2EE adapters.
- Expo Go or a JS-only build lacks the custom module. The UI reports that the
  native security module is missing and pairing/connection fail closed.
- A module with missing methods or the wrong `contractVersion` is reported as
  incompatible. The runtime never falls back to a software key or plaintext.
- `hardwareBacked` and `biometricRequired` come from the native module and are
  not inferred from the platform name.

The module contract is declared in
`mobile/src/security/nativeRuntimeBridge.ts`. Its methods are:

- synchronous `contractVersion: 1` plus an async capability/version probe;
- device identity creation;
- Gateway public-bundle fingerprint verification;
- pairing enrollment and approval probing;
- short-lived Relay join credential issuance;
- opaque Noise IK handle creation, initiator/responder messages, finish, seal,
  open, and close.

The module must keep device seeds, static keys, Noise state, and join secrets
inside the native boundary. JavaScript receives only public bundles,
fingerprints, opaque handles, route IDs, expiries, and ciphertext/plaintext
frames needed by the protocol transport. Errors are translated to stable
security codes without passing native diagnostic text to the UI or logs.

## Durable connection metadata

Approved Gateway metadata is stored by `SecureConnectionMetadataStore` through
`expo-secure-store` using `WHEN_UNLOCKED_THIS_DEVICE_ONLY` on iOS and the
platform-backed Android store. It contains only the already-sanitized
`ApprovedGatewayRecord` fields; pairing codes, JOIN secrets, key handles, and
private key material are rejected.

SecureStore values are split on Unicode scalar boundaries into
generation-scoped chunks of at most 1,400 UTF-8 bytes. A small manifest is
written last, so a process death exposes
either the previous complete snapshot or the next complete snapshot, never a
partial JSON document. Corrupt manifests, missing chunks, duplicate record IDs,
and records with secret-like fields fail closed with
`connection_store_corrupt`. The store supports at most 16 gateways and
serializes concurrent mutations.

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

Node tests cover metadata restart/concurrency/corruption, bridge binding and
missing-module behavior, and protocol negotiation including duplicate JSON
keys and digest drift. They do not prove Secure Enclave/StrongBox behavior, the
separately built native module, real Android/iOS networking, Relay deployment,
or physical Gateway connectivity. Those remain real-device evidence gates.
