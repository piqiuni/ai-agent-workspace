# Sovrel Mobile native connection runtime

This document defines the boundary between the React Native connection UI and
the native security/runtime module required by #403. It is an implementation
contract, not evidence that a physical-device build has passed.

P2P acceleration is governed by
[ADR 0041](../adr/0041-relay-first-p2p-acceleration.md). It adds a separate
P2P route binding, `Noise_IK` session, and native WebRTC lifecycle; existing
Relay key, identity, authorization, and write-safety boundaries remain
unchanged.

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
- native-owned `getRelayCredentialStatus` and `applyRelayCredentialRefresh` for
  short-lived Relay credential rotation without returning seed or credential
  material to JavaScript;
- native Relay dialing (`relayOpen`, `relaySend`, `relayPoll`, `relayClose`)
  with native credential derivation, JOIN construction, and expiry/device/route
  binding;
-  route-scoped SSH approval and credential lifecycle (`sshRoutePrepare`,
  `sshRouteAuthorize`, `sshRoutesRevoke`, `sshKeyExport`, `sshKeyRotate`,
  `sshKeyRevoke`) plus fixed-forward tunnel handles (`sshOpenFixedForward`,
  `sshPoll`, `sshSend`, `sshClose`);
- `signSshAuthorizedKeyMutation` signs only the fixed, domain-separated
  `mobile-ssh-authorized-key` proof object with the device Ed25519 identity so
  post-approval rotation/removal can authenticate without exposing keys;
- device/state revocation;
- opaque Noise IK handle creation, initiator/responder messages, finish, seal,
  open, and close.

The module keeps device seeds, static keys, Noise state, Relay join credentials,
SSH private key material, and Relay sockets inside the native boundary.
JavaScript receives public bundles, fingerprints, opaque handles, route IDs,
connection limits, and the ciphertext/plaintext application frames needed by
the protocol transport. It has no credential-returning or credential-storing
bridge method. Native code derives the credential, builds and sends the JOIN
frame, and zeroes temporary byte buffers; JS receives only a Relay handle plus
application frames. For SSH it exposes only an opaque `sshkey:v1` handle and a
fixed `127.0.0.1:<mobileProtocolPort>` channel handle. Errors are translated to
stable security codes without passing native diagnostic text to the UI or logs.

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
approval replaces it with an epoch-1 mobile credential and a recovery
credential derived from that root. Mobile short-lived epochs are 15 minutes;
recovery epochs are bounded to 30 days. The Gateway-signed approval decision
carries route/epoch descriptors and `credentialExpiresAt`; the native core
validates the decision before persisting the encrypted root seed and only the
derived credential metadata and values needed for reconnects.

Immediately after protocol negotiation the connection controller reads native
credential status, refreshes when less than five minutes remain, and refreshes
immediately when only the recovery credential is still valid. Rotation uses
`relay.credential.refresh` (idempotent operation receipt) followed by
`relay.credential.get`. The refresh descriptor is signed with domain
`ai-agent-workspace/mobile-relay-credential-refresh/v1\0` and bound to gateway,
device, route, short/recovery epochs and expiry, operation ID, and the
Gateway/client clock window. Rust verifies it before Kotlin/Swift replaces the
native credential; a previous short epoch remains accepted only until its
original expiry. Failed refreshes preserve a still-valid lease and retry after
30 seconds; a missing/revoked lease fails closed. No bridge response returns
seed or credential bytes.

SSH approvals are isolated per `(gatewayId, deviceId, routeId, grantRevision,
routeDigest)` and keyed by opaque `sshroute:v1:<uuid>` route handles.
`sshRoutePrepare` creates a pending pairing route and a distinct
`sshkey:v1:<uuid>` credential before the first SSH connection; the restrictive
`authorized_keys` line must be uploaded through the configured provisioning
channel before enrollment. Native open compares every caller-supplied endpoint,
Host Key, forward port, and connection limit against the stored approval and
installs only that approved route into Rust; Rust opens only registered route
handles and exact credential/revision/epoch bindings.

Native pairing promotion is replayable. Android `SovrelPairingPromotion` and
the Swift equivalent write `pairing.v1.promotion.journal` before side effects,
store the original verification time, derive the approved route handle
deterministically from the signed approval digest/revision/epoch, recognize an
already-promoted record on retry, store approved Relay credentials before
pruning stale entries, and persist terminal enrollment last. `recoverPending`
runs whenever the secure store is reopened after process death. The Gateway
`SshAuthorizedKeyProvisioner` is the sole writer for the explicitly configured
`authorized_keys`; pending lookups are bound to the pairing bootstrap digest,
stale pending routes are superseded, and promotion deletes a lookup only when
it still points at the revoked handle so same-revision reapproval remains
usable. Mobile default provisioning uses pairing mutation proofs plus
device-signed proofs, exact lowercase `sovrel-mobile-` principals, and removes
old keys on failure, rotation, route deletion, and device or authorization
revocation. Expired pairing cleanup uses the same authenticated mutation proof.

When authorization is lost, the Gateway sends an authenticated encrypted
`mobile-protocol-v1` `terminal` frame (`reason: "authorization_revoked"`,
`closeCode: 4012`) before teardown. Only that terminal signal or an explicit
4012 close maps to `authorization_revoked` and native route/key revocation;
ordinary `peer_closed` remains retryable transport loss.

Private seeds are stored only as raw encrypted bytes in the iOS
data-protection Keychain or AndroidKeystore AES-GCM record. They never pass
through JSON, Kotlin/Swift strings, or JavaScript: dedicated JNI/C FFI calls
transfer zeroizing byte buffers directly into Rust. Public keys and fingerprints
are re-derived by Rust before export. Rotation quiesces/revokes the old
credential, issues a new key handle, and persists the new encrypted seed before
updating the route record. Revocation writes a durable tombstone and journal
entry before core revocation or deletion; startup retries incomplete cleanup
and permanently blocks revoked handles. Device revocation shares the SSH
lifecycle lock and advances a monotonic revocation epoch, which Rust checks
atomically before registration and again after connect.

The framed SSH channel retries unsuccessful stream/tunnel cleanup; only a
successful close is cached, while the channel remains send-blocked after a
failure. A failed rotation uses the non-revoking staged-key cleanup path so the
working route and grants survive a transient upload failure.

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

## Gateway runtime and Relay control plane

`createMobileGatewayRuntime()` is the production composition root used by
`server/src/index.ts`. It owns the encrypted persistent Gateway Ed25519/X25519
identity, Relay route/credential tables, SQLite operation ledger, pairing and
credential protocol adapters, signer, Noise transport, and Relay ingress.
`MobileRelayCredentialService` stores route and device seeds as AES-256-GCM
envelopes under the Gateway master secret; plaintext seeds are zeroed after
derivation.

Relay route ownership is persistent. A route stays desired across Relay socket
close, protocol failure, credential refresh, and Gateway restart; the manager
reconnects with bounded exponential backoff and restores every active approved
or pending route from SQLite at startup. A new mobile Noise preamble arriving
on an existing Relay route resets the stale Gateway-side Noise/protocol session
and starts a fresh authenticated handshake. Each route tracks a candidate
device and auth generation before awaiting responder/initiator work; revocation
can cancel those awaits even before `state.auth` is installed. Every await
re-queries device, grant, and revocation state before installing auth or
serving a protocol method, so a pending handshake cannot resurrect a revoked
grant. Device revocation detaches the active session and cycles the Gateway
route so Relay closes the mobile counterpart; subsequent JOIN attempts fail
through the control plane.

The independent Relay process does not read the Gateway database. Production
authorization uses an authenticated control-plane call from Relay to
`POST /internal/mobile-relay/authorize` on the Gateway. Relay signs
`sovrel-relay-join-auth/v1` over timestamp, nonce, and canonical request JSON
with a shared secret; the request contains only the signed Relay `keyId`,
SHA-256 credential digest, role, route, connection ID, and remote address.
The Gateway verifies the HMAC,
timestamp window, and nonce replay cache, then checks live pending/approved
credentials, key epoch, route expiry, device status, and grant revocation.
Any transport, signature, timeout, or Gateway error fails closed. This makes
rotation and revocation effective on every new JOIN without exposing raw
credentials to the Relay control plane. See `docs/relay/self-hosting.md` for
the `gatewayControl` configuration. The endpoint is mounted before the global
8 MiB JSON/authentication pipeline with its own 1 KiB JSON parser, authenticated
per-`keyId` quota, separate unauthenticated abuse budget, and error handler.
Relay authorization is tri-state: deterministic credential denial stays
`4001 join_rejected`; timeout/network/`429`/`503`/control failures become
`unavailable`, Relay closes `4011 control_unavailable`, and mobile treats that
as retryable backoff rather than terminal rejection. The nonce cache is
process-local and resets on Gateway restart, so one Relay key identity must
stick to one Gateway control writer (or use a shared durable nonce store)
until a multi-replica control plane is introduced. iOS URLSession cannot expose
the custom pre-accept close code directly; it reports `transport_offline`,
which is likewise retryable and is never collapsed into `join_rejected`. Both
sides require the shared-secret file to be a regular non-symlink
owner-controlled `0600` file on Unix; Windows requires a protected SDDL ACL
containing only the current user, SYSTEM, and Administrators. Unsafe
permissions or inability to prove the Windows ACL fail closed.

## Production Noise sidecar

The Rust `noise_gateway` sidecar is built by
`node scripts/build-mobile-noise.mjs` into a deterministic
`artifacts/mobile-noise/<platform>/` bundle with `manifest.json` and SHA-256.
`scripts/validate-mobile-noise-bundle.mjs` verifies schema, executable
permissions, checksum, and an actual `ping`/`pong` sidecar smoke.

Tauri's `prepare:tauri-gateway` copies the sidecar into
`resources/gateway/bin/<platform>/noise_gateway[.exe]` and validates it before
bundling. The packaged desktop launcher verifies the bundled file and passes
`SOVREL_MOBILE_E2EE_BIN` to the Gateway. When `CODEX_HUB_MANAGED=1`, runtime
resolution accepts only the explicit path, the packaged `bin/<platform>/`
location, or failure; it never falls back to
`packages/mobile-e2ee/target/`. Enabled Gateways fail startup with
`gateway_noise_engine_unavailable` when the sidecar is missing or is not a
regular executable. Explicit paths are never silently replaced by a bundled
fallback.

Builds always pass `--target <triple>` to Cargo and read the target-specific
artifact. `packages/mobile-e2ee/build.rs` embeds the Cargo target triple into
the sidecar's `ping` response; `build-mobile-noise` and bundle validation
compare that runtime response with `manifest.targetTriple`, `buildTarget`, and
the platform mapping. A manifest or renamed binary cannot lie about its
compiled target.

Before the Gateway emits `mobile_gateway_noise_sidecar_ready`, an enabled
runtime performs a bounded startup probe (3 second timeout, 8 KiB maximum
output, non-zero exit checked) and validates the reported target. Probe
failure aborts startup and logs only `mobile_gateway_noise_sidecar_failed`;
there is no lazy first-connection discovery and no fallback to an unvalidated
binary.

The sidecar is a build and integration artifact only. `snow 0.10.3` remains the
ADR 0039 unreviewed cryptographic prototype and these checks do not claim V4 or
V5 acceptance.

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
- `request()` submits only methods advertised as `supported` by the negotiated
  capability set, including `pairing.enroll`, `pairing.status`,
  `relay.credential.refresh`, and `relay.credential.get`; operation IDs are
  passed through to the Gateway's durable operation ledger.

## Verification boundary

Node tests cover metadata restart/concurrency/corruption/cleanup retry,
recursive exact schemas, bridge binding and missing-module behavior, native
Relay handle ownership, enrollment submission/decision retrieval over Relay +
Noise + mobile protocol, wrong-device errors, hardware security-level
validation, protocol negotiation, credential refresh scheduling, Relay dial
abort/late cleanup, byte-based queue limits, redirect rejection, route manager
reconnect/restart/refresh/revocation, revoke-during-hung-Noise cancellation,
late-auth re-query, dedicated 1 KiB parser/rate-limit ordering, strict control
secret file/ACL checks, target-aware sidecar packaging, startup ping bounds,
Relay control-plane signature/replay handling, tri-state `unavailable`
recovery, and signed per-`keyId` quota isolation. The scripted
Gateway + Relay + Noise sidecar fixture exercises
pending pairing, approval, refresh, Gateway restart, route restoration, and
revocation rejection over real WSS and the built Rust sidecar. `cargo test`
executes the native core's
identity derivation, cross-language Gateway fingerprint and pairing-enrollment
transcript vectors, Relay HKDF vector, Gateway-signed decision binding/scope/
one-way-transition checks, refresh-signature vectors, Noise handshake/record
test, Rust SSH fixed-forward/host-key/route-approval/revocation-epoch checks,
and revocation state. The native-module check verifies 32 matching methods,
native-only JOIN
ownership, pending-revoke journaling, secure-store primitives, config-plugin
wiring, SSH private-key-free JavaScript contracts, fixed direct-tcpip target
guards, promotion journal ordering, default authorized-key provisioning, and
Android/iOS autolinking.

This Windows workspace has no iOS toolchain, Android JDK/NDK, or
`cargo-ndk`; Swift/Kotlin compilation and physical-device execution have not
run. Android builds require the Rust Android targets, `cargo-ndk`, and
`ANDROID_NDK_HOME` (or `ANDROID_NDK_ROOT`). iOS builds require macOS/Xcode and
the three Rust Apple targets. `snow` remains an unreviewed cryptographic
prototype under ADR 0039, and `russh`/Keychain/Keystore behavior has not been
compiled for or exercised on a device in this workspace, so these checks are
not V4/V5 evidence and do not satisfy the public-Relay security-release gate.
