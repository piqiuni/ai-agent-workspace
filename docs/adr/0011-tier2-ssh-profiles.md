# ADR 0011: Tier-2 SSH Profiles and Isolation Boundary

- Status: Accepted
- Date: 2026-11-29

## Context

Tier-1 verification runs in WSL because it is reproducible, disposable, and
can safely prove negative cases such as transport loss, approval invalidation,
and process cleanup. A real development Host such as `zgca_pro6000` adds
network latency, real SSH permissions, a different Linux/Codex/PTY environment,
and resource pressure, but also risks touching a real user session, default
`CODEX_HOME`, credentials, version drift, and residual processes.

Tier-2 therefore needs a named, reviewable configuration entry without turning
the default user environment into a test fixture. Environment-only setup is
correct but easy to mistype or partially reuse across runs.

## Decision

1. A Tier-2 profile is a named `scripts/tier2-profiles/<alias>.env` file. The
   alias must match lowercase letters, digits, underscore, or dash. The resolved
   path must stay inside that directory, and a missing profile is a hard error,
   never a reason to fall back to `~/.ssh/config`, a default session, or a real
   project.
2. Profiles contain only the explicit isolation keys already accepted by the
   harness. They never contain key material, a token, or executable shell
   content. Unknown and duplicate keys are rejected.
3. `CODEX_SSH_TIER2_PROFILE`, `CODEX_SSH_TIER2_RUN_ID`, and
   `CODEX_SSH_TIER2_ALLOW_NETWORK` cannot be set by a profile. The profile
   selector is a CLI/environment choice, the run id is per-run input, and the
   network gate must remain a separate explicit act.
4. A profile may use `{runId}`, but only an explicit
   `CODEX_SSH_TIER2_RUN_ID` of 8-32 lowercase hex characters expands it. The
   harness does not generate a random id, because the local key, known_hosts,
   and remote workspace must be prepared before preflight.
5. Explicit `CODEX_SSH_TIER2_*` environment values override profile values.
   Every resulting value passes the same isolation validation as
   environment-only setup: dedicated non-root user, root-contained key and
   known_hosts, per-run remote root, isolated `CODEX_HOME` and workspace,
   disposable branch, and no external model endpoint.
6. Dry-run never opens a socket. Preflight still requires both `--preflight`
   and `CODEX_SSH_TIER2_ALLOW_NETWORK=1`, and remains one bounded, read-only SSH
   command. Profiles do not enable Gateway creation, sessions, approvals, or
   remote writes.
7. Local profile files are gitignored; only the `.env.example` template is
   tracked. A profile is machine-local configuration, not a checked-in target.
8. Every Tier-2 SSH invocation pins OpenSSH to an empty client config source
   with `-F NUL` on Windows and `-F /dev/null` elsewhere, and pins
   `GlobalKnownHostsFile` to that same empty source.
   `CODEX_SSH_TIER2_HOST` must therefore be a directly resolvable hostname or
   IP. SSH aliases, per-host overrides, and ProxyJump routes that depend on the
   user's or system's SSH configuration are outside the Tier-2 contract.

## Consequences

Operators can review `zgca_pro6000.env`, copy it from the example, and run a
dry-run that prints the profile source, target, run id, and isolation contract.
A profile typo fails before SSH. Reusing a profile across runs requires setting
a new run id and preparing the matching local and remote fixture, so the
"unique per run" invariant is visible rather than implicit.

An SSH alias that resolves only through `~/.ssh/config` cannot reach the Host
probe. Operators must provide the actual hostname or IP in the profile.

The harness still does not connect to a real Host during ordinary tests. Full
Gateway Host, session, approval, disconnect, and cleanup acceptance remains a
separate slice, and WSL Tier-1 remains mandatory.

## Preflight Audit Entry Point

`node scripts/tier2-preflight.mjs` (also `npm run preflight:ssh-tier2`) is the
reviewable preflight audit. It defaults to dry-run, resolves the named profile,
validates the isolation contract, and inspects the local key, known_hosts, and
artifact root. A plaintext known_hosts entry must match the target host and
port; hashed entries produce a warning because they cannot be audited locally.
The report includes the resolved target, isolation paths, artifact state,
issues, warnings, and explicit boundary flags.

Dry-run never calls an SSH runner. `--preflight` reaches the single bounded
read-only command only when `CODEX_SSH_TIER2_ALLOW_NETWORK=1` is also set. The
module does not spawn `ssh` itself; the CLI injects a runner and unit tests use
a recorded fake runner.

## Rejected Alternatives

- Reading the default `~/.ssh/config`: it introduces implicit credentials,
  user aliases, and host overrides that cannot be reviewed as a test contract.
- Letting a profile set `ALLOW_NETWORK`: a reviewed config file must not be able
  to turn a dry-run into network access.
- Generating the run id automatically: the local key, known_hosts, and remote
  fixture could not be prepared ahead of the first preflight.
- Checking in per-host profiles: machine-specific roots and aliases drift, and
  the repository should not appear to ship a ready-to-use real-host target.

## Required Verification

- Unit tests cover profile parsing, unknown/duplicate/forbidden keys, alias
  traversal, missing profiles, explicit environment precedence, and `{runId}`
  expansion with a missing or invalid run id.
- SSH argument tests assert exactly one `-F` option and the platform-specific
  empty config source before any other SSH option.
- Dry-run accepts a reviewed profile and exits nonzero for a missing profile or
  unsafe contract without opening a socket.
- Preflight remains unavailable unless the CLI flag and network gate are both
  explicit.
- Preflight orchestration tests cover dry-run isolation, missing artifacts,
  dangerous values, a known_hosts entry mismatch, a closed network gate,
  injected runner success/failure, remote path escape, and missing profiles.
