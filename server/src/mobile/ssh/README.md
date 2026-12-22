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
  Route fails closed.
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
  `server/src/index.ts`; Relay behavior is unchanged. The mobile hook is
  `createSshRouteDialer()` / `createDefaultSshRouteDialer()` from
  `mobile/src/transport/ssh`, matching the `features/connect/routeDialer.ts`
  structural interface. The default returns no SSH dialer until configured, so
  Relay selection is preserved; an injected/configured dialer is required for
  SSH routes. The SSH channel carries the full route identity in the
  Noise preamble and exposes no shell, PTY, SFTP, SOCKS or arbitrary forwarding.
- `server/test/mobile-ssh-openssh-matrix.test.ts` runs a real, isolated Windows
  OpenSSH matrix only when `SOVREL_SSH_REAL_MATRIX=1` is set in an elevated
  Windows session; ordinary CI skips it. It uses a temporary account, temporary
  `sshd_config`, test-only known_hosts and cleans up all artifacts. See
  `docs/mobile/ssh-direct-setup.md` for exact command, environment, privilege
  and sanitized evidence details.
  Physical iOS/Android Development Build and device tests remain acceptance
  gates.
- Pre-release v1 SSH routes without `mobileProtocolPort` return
  `legacy_ssh_route_upgrade_required`; they are not silently migrated to the
  HTTP/UI port.
