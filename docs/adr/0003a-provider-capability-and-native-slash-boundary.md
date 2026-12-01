# ADR 0003a: Provider Capability Descriptors and Native Slash Boundary

- Status: Accepted
- Date: 2026-11-28
- Work package: WP3

## Context

The shared contracts already name Provider capabilities, but the runtime had no
single source of truth. UI code therefore inferred support from Provider names,
which risks showing controls that a transport cannot execute. Codex app-server
also accepts prompt input through `turn/start`; that is not the interactive TUI
slash parser.

## Decision

1. Expose read-only capability descriptors through `GET /api/providers` and
   `GET /api/providers/:provider?hostId=...`.
2. Descriptors are scoped to a Host and report `available`,
   `unsupported`, or `unknown` explicitly. They are advisory capability
   metadata, not permission grants.
3. Codex app-server currently reports structured session control, streaming,
   approvals and fork as supported, while native `slash` and native `mention`
   remain unsupported until a dedicated command API or interactive PTY adapter
   is verified.
4. Claude Code discovery is read-only. AGY capabilities that are not covered by
   the current stream/agent contract remain `unknown`, rather than being
   advertised as supported.
5. The Composer may use capability metadata to hide or explain controls, but it
   must not rewrite Provider command syntax or silently turn a native command
   into an ordinary prompt.

## Consequences

- New UI surfaces can consume one stable capability contract instead of
  duplicating Provider checks.
- A capability marked `unknown` requires an explicit verification step before
  enabling a write path.
- Capability claims remain conservative even when the endpoint reports an
  observed Codex app-server version. A structured command catalog remains
  follow-up work in WP3.
- Native slash support still requires either a Provider command API or an
  interactive PTY/TUI channel with single-writer ownership.

## Validation

The isolated Windows PTY smoke verified native slash completion, `/status`,
and the native file picker in Codex CLI `0.172.0` both with `--no-daemon` and with
`--remote` to a loopback app-server. This proves the native TUI input path can
operate with either test transport. It does not grant the Hub Composer a
native command channel, expose a structured catalog, or establish safe
same-session input, approval routing, or reconnect behavior.
