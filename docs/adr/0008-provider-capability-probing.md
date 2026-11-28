# ADR 0008: Explicit Provider Capability Probing

## Status

Accepted

## Context

Provider descriptors need to distinguish a configured adapter from evidence that
the corresponding CLI is installed on a Host. A passive `GET /api/providers`
must remain safe for page loads and mobile refreshes: it must not create an SSH
connection, spawn a CLI, or start an app-server. At the same time, operators
need an explicit way to verify a Provider on a local or SSH Host.

## Decision

- Keep `GET /api/providers` and `GET /api/providers/:provider` passive. They
  return the static descriptor plus the most recent in-memory `probe` snapshot.
- Add `POST /api/hosts/:id/providers/:provider/probe` as the explicit diagnostic
  operation. It runs one fixed `<cli> --version` command with bounded local/SSH
  timeouts and no user-supplied command arguments.
- Use `available`, `missing`, `unsupported`, and `unknown` for probe evidence.
  `missing` means the configured executable was not found. `unsupported` means
  the Host/Provider combination has no probe contract or no configured binary.
  Timeout, unreachable SSH, and unclassified failures remain `unknown`.
- Cache results by user, Host, and Provider for 60 seconds. Concurrent probes
  share one in-flight operation. Host update/delete invalidates that cache.
- Keep probe evidence separate from adapter capability declarations and Host
  connection state. A missing CLI must not silently mark the entire Host
  offline, and a successful `--version` check must not claim send, approval,
  slash, or mention support.
- Exclude the diagnostic route from `Idempotency-Key` replay. Repeating a
  diagnostic is observational, not a state-changing write.
- Never return raw CLI stderr, absolute paths, SSH key paths, or transcript
  contents in the response.

## Consequences

The UI can show explicit probe freshness and failure states without turning
ordinary descriptor reads into remote execution. Provider-specific runtime and
capability work remains separate: Codex app-server handshakes, Agent
announcements, and Claude metadata discovery provide stronger evidence than a
version string and are handled by their existing adapters.

