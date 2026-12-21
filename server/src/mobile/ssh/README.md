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
- The only forward target is the Route descriptor's dedicated mobile-protocol
  loopback port. Default Gateway HTTP port `8060`, the effective HTTP/UI port
  and every other destination fail closed. The module exposes no generic
  destination or command API.
- This is policy, not a native SSH implementation. Real Windows OpenSSH,
  iOS/Android Development Build and device tests remain acceptance gates.
