# SSH Direct to Windows Gateway

Status: the server policy, Gateway loopback ingress, isolated Windows OpenSSH
matrix, native Rust SSH client, server authorized-key provisioner, and
iOS/Android `sshkey:v1` credential lifecycle are implemented. A compatible
Development Build with the SovrelMobileSecurity module binds the fixed-forward
SSH bridge and the default authenticated `sshAuthorizedKeyUploader` into the
production provider; missing or incompatible native modules still fail closed
for SSH routes. Full `#409` remains open until cross-compiled iOS/Android builds
and physical-device acceptance evidence are available.

## Target topology

```text
Phone
  └─ pinned Host Key + dedicated hardware/protected SSH key
       └─ direct-tcpip only: 127.0.0.1:<mobileProtocolPort>
            └─ dedicated Windows Gateway mobile-protocol listener
                 └─ mobile-protocol-v1 + mutual E2EE + device Grant
```

The phone does not SSH to ordinary development machines. Development hosts
remain behind the Windows Gateway. SSH protects only the phone-to-Windows
transport; the loopback listener must still authenticate the mobile device,
check its active Grant and run the E2EE/protocol handshake.

## Non-negotiable boundaries

- Use a newly created, temporary, non-admin local account whose name starts
  with `sovrel-mobile-`. Never use the desktop owner, Administrator, admin,
  root, SYSTEM, Guest or a domain administrator account.
- Use public-key authentication only. The mobile private key stays in the
  platform Keychain/Keystore or native signer and is never placed in JavaScript,
  QR data, logs, this repository or Gateway responses.
- Pin both the SSH Host Key algorithm and full SHA-256 fingerprint obtained
  from pairing. Unknown, changed or missing Host Keys fail before forwarding.
- The native adapter may only expose `connectFixedForward`. It must not expose
  generic exec, PTY, SFTP, SCP, local/remote/dynamic forwarding APIs, SOCKS,
  agent forwarding or X11.
- The Route descriptor carries the deployment-fixed `mobileProtocolPort`. The
  only destination allowed by Windows OpenSSH and checked by the Gateway policy
  is `127.0.0.1:<mobileProtocolPort>`. It must be a dedicated loopback listener,
  distinct from the effective HTTP/UI port; default HTTP port `8060` is always
  denied.
- Do not edit `%ProgramData%\ssh\sshd_config`, the current user's
  `authorized_keys` or any existing production `sshd` service for S1.

## Production mobile boundary

The server listener is safe to test and deploy behind explicit
`SOVREL_MOBILE_SSH_DIRECT=1`, but configuration alone is not end-to-end mobile
acceptance. The token `SshDirectNativeBridge` is generic boundary vocabulary;
the production implementation is the `SovrelMobileSecurity` Expo bridge.
Presenting a PEM key or a JavaScript/test tunnel is forbidden. Relay routes
remain selected when present and an SSH-only route uses the native bridge only
when the module exports the complete SSH method set; otherwise it reports
`ssh_transport_unavailable`.

The native bridge keeps the fixed-forward-only surface. It pins the exact Host
Key algorithm and full SHA-256 fingerprint from an approved route record,
opens only a `direct-tcpip` channel to literal
`127.0.0.1:<mobileProtocolPort>`, exposes no exec/PTY/SFTP/SOCKS/remote-forward
method, and propagates `sshClose` failure so the controller enters an offline
`ssh_tunnel_close_failed` state and retries cleanup before dialing again.

There is no silent Ed25519 production fallback. Set
`SOVREL_MOBILE_SSH_HOST_KEY_ALGORITHM` at build time to one of the policy
allowlist values (`ssh-ed25519`, `ecdsa-sha2-nistp256`,
`ecdsa-sha2-nistp384`, `rsa-sha2-512`, `rsa-sha2-256`). The same explicit
algorithm is stored in the native approval record, exposed to policy
construction, and checked against the negotiated Host Key.

The native route/credential lifecycle is isolated by
`(gatewayId, deviceId, routeId, grantRevision, routeDigest)`:

- `sshRoutePrepare({gatewayId, deviceId, bootstrapDigest, route,
  hostKeyAlgorithm})` creates a pending pairing route and a per-route
  `sshkey:v1:<uuid>` credential before the first SSH connection, returning
  public metadata plus the exact restricted `authorized_keys` line.
- The pairing flow must upload that line to the dedicated Windows account
  before `pairing.enroll` is submitted. A missing uploader fails closed with
  `ssh_key_provisioning_required`.
- `sshRouteAuthorize({gatewayId, deviceId, route, hostKeyAlgorithm,
  grantRevision})` resolves only a matching approved route.
- `sshOpenFixedForward` accepts an opaque `sshroute:v1:<uuid>` handle; native
  code derives endpoint, Host Key, destination port, and limits from the stored
  approval and rejects any caller mismatch. Rust opens only a route installed
  from that approval state.
- `sshKeyExport({routeHandle})`, `sshKeyRotate({routeHandle})`, and
  `sshKeyRevoke({routeHandle})` operate on that route's isolated credential.
  Gateway removal, approval revision changes, `authorization_revoked`, and
  device revocation call the revoke/rotate path; the UI also exposes SSH key
  rotation.

Private seeds never appear in JSON, Kotlin/Swift strings, or JavaScript. They
move only through dedicated raw-byte FFI/JNI buffers into ephemeral zeroizing
Rust arrays and encrypted raw Keychain/Keystore blobs. Revocation writes a
durable tombstone and journal entry before core revocation or deletion; startup
retries incomplete cleanup, and a tombstone makes the handle permanently
unusable even if deletion failed. Device revocation advances a monotonic
revocation epoch under the same lock as every SSH lifecycle operation, and
Rust fences stale install/open operations before registration and after
connect.

## Generate an isolated verification bundle

The verifier is a **dry-run by default**. It never creates an account or key,
starts a process, changes firewall rules or writes Windows SSH configuration.

```powershell
# Print the plan and config preview only.
node scripts/mobile-ssh-isolated-verifier.mjs

# Explicitly write a new bundle below the OS temp directory. The destination
# is generated with mkdtemp and cannot be pointed at ProgramData by the caller.
node scripts/mobile-ssh-isolated-verifier.mjs `
  --account sovrel-mobile-verify `
  --port 22222 `
  --mobile-protocol-port 19443 `
  --gateway-http-port 8060 `
  --write-temp-config
```

`19443` is the documented Gateway default. The trusted deployment configuration
may select another dedicated loopback port, but it must not be `8060`, the
effective HTTP/UI port or the SSH port. Never fall back to `8060`.

The generated bundle contains:

- `sshd_config`: loopback-only temporary `sshd`, key-only authentication,
  local forwarding restricted to `PermitOpen 127.0.0.1:<mobileProtocolPort>`,
  no PTY/tunnel/agent/X11/stream-local forwarding, and a deny-only
  `ForceCommand`.
- `authorized_keys`: an intentionally commented template. Replace the
  placeholder with exactly one mobile public key line:

  ```text
  restrict,port-forwarding,permitopen="127.0.0.1:<mobileProtocolPort>" <MOBILE_PUBLIC_KEY>
  ```

- `deny-command.cmd`: exits with failure and is the only session command that
  a temporary `sshd` may try to execute.
- `PLAN.md`: the operator checklist and negative test matrix.

The bundle directory is printed by the command. Copy it into the commands
below as `$Bundle`; never substitute `%ProgramData%\ssh`.

## Prepare the isolated account and temporary keys

Run the following steps manually in an elevated PowerShell 7 terminal. The
first command asks for a random password interactively; do not put a password
in scripts, shell history or this document.

```powershell
$Account = "sovrel-mobile-verify"
net.exe user $Account * /add

# This must return no membership rows. Do not run net localgroup /add.
Get-LocalGroupMember -SID S-1-5-32-544 |
  Where-Object { $_.Name -match "\\$Account$" }

$Bundle = "<the freshly created temporary bundle directory>"
ssh-keygen.exe -t ed25519 -f "$Bundle\ssh_host_ed25519_key"
ssh-keygen.exe -lf "$Bundle\ssh_host_ed25519_key.pub"
```

Generate the temporary Host Key interactively, keep it only inside the
temporary bundle, and record only its public fingerprint for the paired test
route. On the test phone or isolated client, generate a separate temporary
P-256 hardware/protected SSH key. Put only its public part into the generated
`authorized_keys`; do not copy the private key anywhere.

The generated `sshd_config` has a quoted `ForceCommand` pointing at
`deny-command.cmd`. Whether Windows OpenSSH 9.5 accepts that path and denies
shell/exec/legacy SCP is an S1 test item, not an assumption. If it cannot,
SSH Direct stays disabled.

## Start only the temporary instance

After checking every path is inside `$Bundle`, run a temporary foreground
`sshd` explicitly with the generated config:

```powershell
& "$env:SystemRoot\System32\OpenSSH\sshd.exe" `
  -D `
  -f "$Bundle\sshd_config" `
  -E "$Bundle\sshd.log"
```

Do not install, restart or replace the normal Windows `sshd` service. Confirm
with `Get-NetTCPConnection -LocalPort 22222` that only `127.0.0.1` is
listening. If sshd refuses permissions on `authorized_keys`, repair ACLs only
on the temporary bundle; never relax ACLs on `%ProgramData%\ssh`.

## Mandatory S1 matrix

Record `OpenSSH_for_Windows` version, account SID/group evidence, temporary
bundle digest and each result. All positive and negative items must pass.

| Check | Expected |
| --- | --- |
| `ssh.exe -F NUL ... -N -L 127.0.0.1:18080:127.0.0.1:<mobileProtocolPort>` | Allowed while the dedicated mobile-protocol listener is on that exact loopback port |
| Any command targeting `127.0.0.1:8060`, the effective HTTP/UI port, another port or hostname | Rejected by `PermitOpen` |
| IPv6, wildcard, remote `-R` or other-system target | Rejected |
| Shell, non-PTY exec, PTY, interactive session | No shell/command execution |
| SFTP, SCP, stream-local sockets | Rejected |
| Agent forwarding, X11, gateway ports | Rejected |
| Dynamic `-D` request to any non-Gateway target | Rejected by server policy |
| Password or keyboard-interactive login | Rejected |
| Wrong, changed or missing Host Key | Client blocks before forwarding |
| The same mobile key used by a generic SSH client | Server restrictions still apply |
| Disconnect, key removal, account disable and mobile Grant revocation | No usable forward or lingering listener |

One protocol fact must remain explicit: static `-L` and dynamic `-D` both use
`direct-tcpip` on the server. Windows OpenSSH can restrict every destination
to `127.0.0.1:<mobileProtocolPort>`; it cannot distinguish a SOCKS request for
that same target from a static forward. The mobile product adapter therefore
exposes only the static fixed method, while S1 proves a dynamic client cannot
reach the HTTP/UI port or any other target.

When the positive forward is live, use an isolated `mobile-protocol-v1` fixture
on Windows `127.0.0.1:<mobileProtocolPort>` to verify that traffic flows through
the local phone listener and closes when the tunnel stops. It must not serve the
HTTP UI/API. Gateway mobile auth and E2EE remain mandatory on that connection.

## Producing policy evidence

`server/src/mobile/ssh/policy.ts` enables a route only when:

1. the route username is explicitly restricted and not a built-in privileged
   name;
2. the OpenSSH evidence says Windows OpenSSH 9.5 or newer and
   `dedicated-non-admin`;
3. all 14 restriction checks in the evidence are true;
4. a real evidence digest and verification time are present;
5. Host Key algorithm is in the explicit SHA-2/Ed25519 whitelist and its
   fingerprint canonicalizes to a full SHA-256 value;
6. forwarding is exactly `127.0.0.1:<mobileProtocolPort>` from the Route
   descriptor, with at most four channels; `8060` and the effective HTTP/UI port
   fail closed.
7. the evidence digest binds the normalized SSH endpoint host/port, restricted
   account and `mobileProtocolPort`; evidence recorded for another Route or
   listener port is rejected.

Changing any source, Host Key, account or policy revision invalidates the
evidence. Do not edit a checked-in fixture to make S1 appear passed.

When `SOVREL_MOBILE_SSH_DIRECT=1`, Gateway startup requires
`SOVREL_MOBILE_SSH_DIRECT_POLICY_FILE` and fails closed if it is missing,
unreadable, a symlink/non-regular file, larger than 64 KiB, invalid, or bound
to a different `mobileProtocolPort`. There is no fallback to `8060`. The file
is a regular JSON `SshDirectPolicyInput`; the `evidenceDigest` is the SHA-256
tuple digest computed by `sshDirectRestrictionEvidenceDigest`, and `checks`
must contain all 14 keys from `SSH_DIRECT_REQUIRED_RESTRICTION_CHECKS` set to
`true`:

```json
{
  "route": {
    "kind": "ssh",
    "host": "gateway.example.test",
    "port": 22222,
    "username": "sovrel-mobile-prod",
    "hostKeyFingerprint": "SHA256:<43-character-base64>",
    "mobileProtocolPort": 19443
  },
  "hostKeyAlgorithm": "ssh-ed25519",
  "maxConnections": 4,
  "evidence": {
    "version": "windows-openssh-restrictions-v1",
    "status": "verified",
    "opensshVersion": "OpenSSH_for_Windows_9.5p2, LibreSSL 3.8.2",
    "accountKind": "dedicated-non-admin",
    "binding": {
      "version": "ssh-direct-restriction-binding-v1",
      "sshEndpointHost": "gateway.example.test",
      "sshEndpointPort": 22222,
      "sshUsername": "sovrel-mobile-prod",
      "mobileProtocolPort": 19443
    },
    "checks": {
      "publicKeyOnly": true,
      "shellDenied": true,
      "execDenied": true,
      "ptyDenied": true,
      "sftpDenied": true,
      "scpDenied": true,
      "agentForwardingDenied": true,
      "x11ForwardingDenied": true,
      "remoteForwardingDenied": true,
      "dynamicForwardingNonGatewayTargetsDenied": true,
      "nonGatewayTargetsDenied": true,
      "fixedGatewayTargetAllowed": true,
      "disconnectCleansUp": true,
      "revocationBlocksReconnect": true
    },
    "verifiedAt": 1700000000000,
    "evidenceDigest": "<64 lowercase hex characters>"
  }
}
```

Produce this file from your real Windows OpenSSH verification evidence and the
trusted verifier/helper; never hand-edit it to turn a failed check into
`true`. The policy file is trusted local operator configuration, not a signed
remote attestation. Its `evidenceDigest` provides local provenance binding over
the evidence tuple and Route fields, detects accidental edits or evidence
replay, and does not prove who created the file or replace OS file protection;
no additional policy signature is required by the current contract. Protect
the file with OS permissions/ACL and keep its host and account values equal to
the approved mobile Route.

## Runtime wiring

Gateway startup keeps the existing Relay path unchanged and starts the SSH
loopback ingress only when explicitly configured:

```powershell
$env:SOVREL_MOBILE_PROTOCOL = "1"
$env:SOVREL_MOBILE_SSH_DIRECT = "1"
$env:SOVREL_MOBILE_SSH_DIRECT_POLICY_FILE = "C:\sovrel\ssh-direct-policy.json"
$env:SOVREL_MOBILE_SSH_DIRECT_AUTHORIZED_KEYS_FILE = "C:\Users\sovrel-mobile-prod\.ssh\authorized_keys"
# Optional trusted overrides; default 19443 and 4.
# $env:SOVREL_MOBILE_SSH_DIRECT_PORT = "19443"
# $env:SOVREL_MOBILE_SSH_DIRECT_MAX_CONNECTIONS = "4"
npm run build:server
npm start
```

The listener is always literal `127.0.0.1`, rejects wildcard addresses,
`0.0.0.0`, `::`, `8060`, the effective HTTP/UI port and invalid ports, and is
off when `SOVREL_MOBILE_SSH_DIRECT` is unset. Startup logs the Noise sidecar as
`redacted` or `unavailable`, never as an absolute path.

At startup `attachSshDirectRuntimePolicy()` binds the verified policy to
`MobileIdentityService`: SSH pairing intents and approvals whose routes do not
match the policy fail with `ssh_direct_policy_required`, while Relay routes
remain unchanged. `attachSshDirectIngress()` uses the runtime's
`attachSshIngress` hook when present and otherwise wraps `revokeDevice()` so
device revocation calls `SshDirectProtocolIngress.revokeDevice()` immediately
instead of waiting for the revalidation interval.

`server/src/mobile/ssh/ingress.ts` accepts a self-delimiting `SGP1` Noise
preamble followed by bounded outer frames, performs the mutual Noise handshake
and `mobile-protocol-v1` protocol handshake, and re-authorizes the Gateway,
device, key epochs, exact approved SSH route, pairing bootstrap, grant set
digest and grant revision before processing frames. It limits active channels
to four, times out incomplete handshakes, rejects non-loopback peers and closes
the session on grant/device revocation, authorization changes or disconnect.

The mobile SSH module exports `createSshRouteDialer()` and
`createDefaultSshRouteDialer()` with structural types compatible with
`mobile/src/features/connect/routeDialer.ts`:

```ts
interface SshRouteDialInput {
  route: SshRouteDescriptor;
  gatewayId: string;
  deviceId: string;
  grantRevision: number;
  signal: AbortSignal;
}
interface GatewayRouteChannel {
  send(frame: Uint8Array): Promise<void>;
  onFrame(listener: (frame: Uint8Array) => void): () => void;
  onClose(listener: (event: { code: number; reason: string }) => void): () => void;
  close(code?: number, reason?: string): Promise<void>;
}
interface SshRouteDialer {
  dial(input: SshRouteDialInput): Promise<GatewayRouteChannel>;
}
```

The default factory returns no SSH dialer until an application explicitly
installs a production adapter/policy via `configureDefaultSshRouteDialer()` or
supplies `ssh` to the connection runtime; this preserves Relay selection for
records that carry both route kinds. No production `SshDirectNativeBridge`
exists in this branch, so this is an intentional fail-closed boundary rather
than a claim that mobile SSH is usable. The SSH channel rewrites the outbound Noise preamble to the full route
identity (`host`, `port`, `username`, `hostKeyFingerprint`,
`mobileProtocolPort`) and normalizes revocation close events to
`{ code: 4012, reason: "authorization_revoked" }`. It exposes no shell, exec,
PTY, SFTP, SCP, SOCKS, agent or arbitrary forward method.

## Isolated real OpenSSH matrix

`server/test/mobile-ssh-openssh-matrix.test.ts` creates a temporary
non-administrator local account and a temporary Windows `sshd` scheduled task/config,
verifies `sshd -t`, then exercises a real `ssh.exe` direct-tcpip tunnel through
the Gateway ingress and Rust Noise sidecar. It uses only test-generated
known_hosts files and never reads or rewrites the user's `~/.ssh/known_hosts`.

The real matrix is intentionally **gated and skipped by default** in
`npm test` and ordinary CI:

- `SOVREL_SSH_REAL_MATRIX=1` is required, and the test only runs on
  `process.platform === "win32"`.
- It requires elevated Windows PowerShell 7 because it creates and removes a
  temporary non-administrator local account and a temporary SYSTEM scheduled
  task to run an isolated `sshd.exe`.
- It requires Windows OpenSSH 9.5 or newer (`sshd.exe`, `ssh.exe`,
  `ssh-keygen.exe`), Node 22+, installed dependencies, and a built
  `noise_gateway.exe`. The password-failure subcase uses the local .NET
  Framework `csc.exe` to compile a temporary askpass helper. `csc.exe` is
  required for a complete matrix; if it is unavailable, the test fails rather
  than recording the password check as passed.
- `SOVREL_SSH_MATRIX_HTTP_PORT` can override the effective Gateway HTTP port
  (default `8060`) so the same matrix proves denial of both `8060` and a custom
  HTTP/UI port. `SOVREL_SSH_MATRIX_MOBILE_PORT` can likewise override the
  dedicated mobile-protocol port; default is `19443`.
- The default CI result for this file is a skip, not evidence that the matrix
  passed. Cross-platform unit coverage is in
  `server/test/mobile-ssh-runtime.test.ts` and `mobile/tests/ssh-direct-runtime.test.ts`.

Run from the repository root in an elevated Windows PowerShell 7 terminal:

```powershell
npm run build:mobile-noise
$env:SOVREL_SSH_REAL_MATRIX = "1"
$env:SOVREL_MOBILE_E2EE_BIN = (Resolve-Path "artifacts\mobile-noise\win32-x64\noise_gateway.exe").Path
$env:SOVREL_SSH_MATRIX_EVIDENCE = (Join-Path (Get-Location) "artifacts\ssh-openssh-matrix-evidence.json")
New-Item -ItemType Directory -Force artifacts | Out-Null
node --import tsx --test server/test/mobile-ssh-openssh-matrix.test.ts
Get-Content $env:SOVREL_SSH_MATRIX_EVIDENCE
```

`SOVREL_SSH_MATRIX_EVIDENCE` is optional. When set, a passing run writes a
sanitized v2 JSON record containing:

- gate/platform, effective SSH/mobile/HTTP ports and `customGatewayHttpPort`;
- OpenSSH product, full version, parsed major/minor/patch, build, and
  `minimumVersion: "9.5"` / `supported: true`;
- Noise package version, sidecar SHA-256, and the sidecar's reported
  `buildTarget`;
- the dynamically recorded `checks[]` (only added after assertions pass),
  `missingChecks[]`, mandatory `passwordSubcase`, and overall `passed`;
- cleanup flags (`temporaryAccountRemoved`, `temporaryScheduledTaskRemoved`,
  `temporaryBundleRemoved`, `temporarySshdProcessExited`,
  `temporarySshdListenerClosed`) plus `cleanupPassed`, all of which must be
  true for a passing run; and
- commit SHA plus `workingTreeDirty`, `trackedFilesDirty`,
  `untrackedFilesPresent`, and `exactCommit` (true only when Git reports a
  clean worktree).

The record contains no account name, absolute filesystem path, private key or
host fingerprint. Supply a writable path outside the temporary bundle; the
generated evidence stays outside Git, and the exact command above is the
reproducible source. A gated skip produces no evidence file.

The matrix covers allowed `127.0.0.1:<mobileProtocolPort>` forwarding plus
Noise/protocol authentication, changed Host Key, password and wrong-key
rejection without tunnel bytes, denied `8060`, effective HTTP/UI port, other
port and hostname direct-tcpip requests (`ssh -W`), remote forwarding,
shell/PTY/SFTP denial, key revocation and disconnect cleanup. The automated
matrix does not perform a SOCKS `-D` client exchange; the server-side
`direct-tcpip` restriction is the same boundary described in the manual S1
table. It is an isolated local verification; real target host, native mobile
SSH and physical-device acceptance remain separate gates. If a host key
changes, stop and verify the fingerprint out of band; never disable host-key
checking or rewrite the user's known_hosts entry.

Cleanup is bounded to the temporary artifacts created by the test: the
temporary account and SYSTEM scheduled task are removed, the isolated process
is stopped, the test waits for the recorded temporary `sshd` PID to exit and
its TCP listener to close, and the OS-temp bundle (including its test-only
`known_hosts` and keys) is deleted. The test never writes
`%ProgramData%\ssh\sshd_config`, never installs/replaces the system `sshd`
service, and never reads or modifies `~/.ssh/known_hosts`. All five cleanup
checks must be true; the test fails otherwise.

## Revocation and cleanup

Revoke in both places; either action alone is incomplete:

1. Gateway: revoke the mobile device and its SSH/mobile Grant.
2. Windows: remove the public key from the temporary `authorized_keys`,
   disable or delete the dedicated temporary account and stop the temporary
   `sshd`.
3. Delete the temporary Host Key, bundle, test keys on the client and any test
   tunnel profile. Record the revoke result without copying secret key bytes.

## Stable mobile errors

- `ssh_credential_handle_invalid`: the adapter received PEM or anything other
  than an opaque `sshkey:v1:<uuid>` handle.
- `ssh_policy_invalid`: policy version, algorithm, fingerprint, evidence,
  Host Key or fixed destination failed validation.
- `ssh_authorization_rejected` / `ssh_authorization_revoked`: the mobile Grant
  was absent or was revoked before/after attach; the tunnel is closed.
- `ssh_native_connect_failed`: native connect failed once; there is no
  automatic retry or fallback to public Gateway HTTP.
- `ssh_tunnel_url_invalid`: native result was not a plain ephemeral
  `http://127.0.0.1:<port>` listener; it is closed immediately.
- `ssh_tunnel_close_failed`: cleanup could not be proven; the session and its
  retained native handle are marked `degraded` and quarantined by the dialer,
  so new dials cannot open another native tunnel until `dialer.close()` or the
  next dial retries cleanup successfully.

## Pre-release route compatibility

The unreleased `mobile-pairing-v1` SSH route now requires
`mobileProtocolPort`. There is intentionally no migration to `8060`: a stored
or QR-carried SSH route without that field is rejected with
`legacy_ssh_route_upgrade_required`, and the owner must create a new route and
pair again. A route whose `mobileProtocolPort` equals `8060` or the effective
Gateway HTTP/UI port is rejected with `mobile_protocol_port_conflict`.

Relay routes are unchanged. This fail-closed cutover prevents old fixed-port
routes from silently reopening the HTTP/UI boundary while the mobile contract
has not yet shipped.

Pairing-intent creation and redeem validation use the Gateway's trusted
effective HTTP/UI port rather than a request field. Mobile code that parses a
bootstrap must pass the same deployment port explicitly. The mobile build
reads it only from `Constants.expoConfig.extra.gatewayHttpPort`, populated by
`SOVREL_MOBILE_GATEWAY_HTTP_PORT` in `app.config.js`; there is no local `8060`
fallback. When that trusted value is absent, the app records “server
authoritative” (`gatewayHttpPort: undefined`) and still rejects literal `8060`
locally, while the Gateway enforces the effective custom port.

## Production authorized_key uploader

The production provider creates `createGatewaySshAuthorizedKeyUploader()` by
default. Pairing uploads use the signed enrollment proof over
`/api/mobile/ssh/authorized-keys/pairing/upsert` and `/pairing/remove`;
every pairing mutation also carries a device-signed, domain-separated
`mobile-ssh-authorized-key` proof bound to the action, route, key handles and
public key. Post-approval rotation/removal uses the same device-key payload at
`/device/upsert` and `/device/remove`; failed rotation cleanup uses the
non-revoking `/device/cleanup` path.
The trusted Gateway HTTP origin comes from
`SOVREL_MOBILE_GATEWAY_HTTP_ORIGIN` or is derived as HTTPS from the paired Route
host and trusted Gateway port. Remote proof requests must use HTTPS; loopback
HTTP is accepted only for local development and tests.

The Gateway requires `SOVREL_MOBILE_SSH_DIRECT_AUTHORIZED_KEYS_FILE` whenever
`SOVREL_MOBILE_SSH_DIRECT=1`. The path must be an absolute regular
`authorized_keys` file (or missing beneath an existing directory, where it is
created `0600`). The production provisioner re-renders the restrictive
`restrict,port-forwarding,permitopen="127.0.0.1:<mobileProtocolPort>"` line,
computes the OpenSSH SHA-256 key fingerprint itself, binds
gateway/device/route/route-handle/key-handle/fingerprint in the line and
SQLite ledger, writes atomically, and appends audit rows. Owner-only list and
delete/upsert/remove routes require the authenticated owner session and CSRF;
device/pairing proof routes are owner-scoped by the approved device or owner
intent. Old keys are removed on rotation, route deletion, pairing failure,
device revocation, authorization revocation, and failed cleanup is left
durably pending for idempotent reconciliation. Owner/device removal writes a
persistent route tombstone and closes active SSH sessions; device upserts also
re-check current active grants. A fresh owner-issued pairing bootstrap can
reauthorize the same device/route, and re-pairing atomically replaces its Relay
credential. A persistent ingress authorization check consults the active
authorized-key ledger.

When an active SSH session loses authorization, the Gateway sends the encrypted
`mobile-protocol-v1` terminal frame
`{"type":"terminal","reason":"authorization_revoked","closeCode":4012}` inside
the Noise session, then closes the tunnel. The client maps that signal to
native route/key revocation and never reconnects with the old credential;
ordinary `peer_closed` remains a retryable transport loss.

## Remaining release gates

The isolated matrix establishes local Windows account/OpenSSH configuration
behavior for the tested build. It does not establish iOS Secure Enclave or
Android Keystore hardware behavior, cross-compiled native module stability,
App Store/Google Play packaging, real background behavior or target-host
firewall/ACL acceptance. This Windows workspace also lacks the iOS toolchain,
Android JDK/NDK, `cargo-ndk`, and a physical device for the module's Kotlin,
Swift, and cross-target Rust compile. Those remain `#391` S1-S6 and the
platform Acceptance Issues; do not treat static checks as device evidence.
