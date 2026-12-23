# SSH Direct policy boundary

This module is the server-side, fail-closed policy layer for a mobile-to-Windows
SSH route.

- A route is connectable only after Windows OpenSSH 9.5+ restriction evidence
  verifies a dedicated non-admin principal, key-only authentication, denied
  shell/exec/PTY/SFTP/SCP/agent/X11/remote/dynamic forwarding, a successful
  fixed `127.0.0.1:<mobileProtocolPort>` direct-tcpip probe, disconnect cleanup
  and revocation.
- Host-key fingerprints are canonicalized to OpenSSH SHA-256 form and compared
  in constant time together with an explicit algorithm pin.
- Restriction evidence is digest-bound to the normalized SSH endpoint,
  dedicated account and `mobileProtocolPort`; replaying evidence from another
  Route fails closed. The policy file is trusted local operator configuration:
  this digest is provenance/binding, not a signature or remote attestation, and
  the file's OS permissions/ACL remain part of the trust boundary.
- `createSshDirectPolicy` requires an explicit trusted `gatewayHttpPort`
  configuration; omission or an omitted port fails closed rather than falling
  back to `8060`.
- The only forward target is the Route descriptor's dedicated mobile-protocol
  loopback port. Default Gateway HTTP port `8060`, the effective HTTP/UI port
  and every other destination fail closed. The module exposes no generic
  destination or command API.
- `createSshDirectProtocolIngress()` owns the Gateway-side fixed
  `127.0.0.1:<mobileProtocolPort>` listener. The port is trusted deployment
  config; `19443` is the default and `8060`, the effective HTTP/UI port and
  wildcard bind addresses are rejected. It accepts only the SSH Noise preamble
  and `mobile-protocol-v1`, then re-authorizes gateway/device/key epochs, the
  exact approved SSH route, pairing bootstrap, grant digest and grant revision.
  Grant/device revocation and disconnects close the tunnel.
- The listener is off unless `SOVREL_MOBILE_SSH_DIRECT=1` is configured in
  `server/src/index.ts`; Relay behavior is unchanged. Enabling it also requires
  `SOVREL_MOBILE_SSH_DIRECT_POLICY_FILE`, which `loadSshDirectPolicyConfig()`
  reads from a regular non-symlink file of at most 64 KiB and verifies against
  the effective HTTP and mobile-protocol ports. Missing, invalid, or
  port-mismatched policy files fail startup with no `8060` fallback.
- `attachSshDirectRuntimePolicy()` binds the verified policy to pairing-intent
  creation and approval (SSH routes outside the policy fail with
  `ssh_direct_policy_required`; Relay routes are unchanged).
  `attachSshDirectIngress()` uses a runtime `attachSshIngress` hook when present
  and otherwise wraps `revokeDevice()` to call the ingress immediately, not only
  on the revalidation poll.
- `SshAuthorizedKeyProvisioner` (`authorizedKeys.ts`) owns the configured
  Windows `authorized_keys` file. Enabling SSH Direct requires the explicit
  `SOVREL_MOBILE_SSH_DIRECT_AUTHORIZED_KEYS_FILE`; startup refuses to fall back
  to a user or ProgramData file. The provisioner validates the exact policy
  Route, re-renders the restrictive key line, derives the OpenSSH SHA-256
  fingerprint, binds gateway/device/route/key handles in SQLite, writes
  atomically, and records append-only audit. It exposes authenticated
  pairing/device proof routes for the default mobile uploader and owner-only
  list/upsert/remove/delete routes. Pairing mutations carry an additional
  action/key/route-bound device signature; device upserts re-check active
  grants and persistent route revocations. Owner/device removal tombstones and
  closes live sessions; owner reauthorization or a fresh pairing bootstrap
  restores the route. Rotation and revocation remove the old key; failures
  leave durable pending rows that idempotent reconciliation completes.
- `SshDirectProtocolIngress` sends an encrypted `terminal` signal with reason
  `authorization_revoked` and code `4012` before tearing down an active tunnel,
  and calls the provisioner cleanup callback. Ordinary peer closes do not send
  this signal. Mobile treats only the authenticated terminal signal or an
  explicit 4012 revocation close as authorization revocation and invokes native
  route/key revocation.
- The mobile hook is `createSshRouteDialer()` /
  `createDefaultSshRouteDialer()` from `mobile/src/transport/ssh`, matching the
  `features/connect/routeDialer.ts` structural interface.
  `createDefaultMobileConnectionRuntime()` binds the `SovrelMobileSecurity`
  Expo module's fixed-forward SSH methods and protected `sshkey:v1` credential
  lifecycle when the native module is compatible; missing or incompatible
  modules keep SSH-only records unavailable while Relay selection remains
  unchanged. Test fakes must not be presented as mobile acceptance. The SSH
  channel carries the full route identity in the Noise preamble and exposes no
  shell, PTY, SFTP, SOCKS or arbitrary forwarding.
- `server/test/mobile-ssh-authorized-keys-root.test.ts` exercises the production
  runtime composition from an empty client key and empty `authorized_keys`
  through provision, enroll, approve, open, rotation, terminal revocation, and
  old-key removal, including OpenSSH `ssh-keygen` fingerprint inspection and a
  durable removal-failure reconciliation case.
- `server/test/mobile-ssh-openssh-matrix.test.ts` runs a real, isolated Windows
  OpenSSH matrix only when `SOVREL_SSH_REAL_MATRIX=1` is set in an elevated
  Windows session; ordinary CI skips it. It uses a temporary account, temporary
  `sshd_config`, test-only known_hosts and requires all cleanup flags to be
  true, including temporary `sshd` PID exit and listener closure. Its v2
  evidence records the commit/dirty state, OpenSSH >=9.5 version, Noise
  package/sidecar SHA/build target, dynamically completed checks, mandatory
  password subcase, configured ports and cleanup result; `exactCommit` is true
  only for a clean worktree. See
  `docs/mobile/ssh-direct-setup.md` for exact command, environment, privilege
  and sanitized evidence details.
  Physical iOS/Android Development Build and device tests remain acceptance
  gates.
- Pre-release v1 SSH routes without `mobileProtocolPort` return
  `legacy_ssh_route_upgrade_required`; they are not silently migrated to the
  HTTP/UI port.
