# ADR 0009: Host-Scoped Path Mapping

## Status

Proposed

## Context

`Workspace.cwd` is a path on a specific Host, but several current paths are
interpreted by string shape on the Gateway. That is unsafe for Windows-to-Linux
workflows, remote home directories, case-sensitive filesystems, media access,
and cross-machine `@` references.

## Decision

- Every path is scoped to a `hostId`. A bare path has no authority and is
  rejected by APIs that access files or workspaces.
- Host semantics are reported by the Host adapter, not inferred from the
  Gateway OS or from a string prefix:
  `platform: win32 | posix | unknown`,
  `caseSensitivity: sensitive | insensitive | unknown`,
  and a host-reported home path.
- Clients should use `workspace:<workspaceId>/<relative>` references. The
  Gateway resolves them against the target Workspace using Host semantics.
  Host-canonical absolute paths remain response metadata and legacy `cwd`
  values, not strings that the browser rewrites.
- Explicit Gateway-to-Host `PathMapping` records are the only way to bind a
  Gateway-local root to a remote root. A mapping is `unverified` until a
  bounded, read-only Host check confirms its root; unverified mappings cannot
  be used for reads or writes.
- Reject NUL bytes, `..` escapes, wrong platform formats, device paths, and
  paths outside the selected Workspace or verified mapping. Do not resolve
  remote paths with Gateway `fs.*`, `os.homedir()`, `process.platform`, or
  implicit separator/case conversion.
- Cross-machine `@` produces a bounded read-only reference. It never grants
  send, interrupt, approval, PTY, or file-write authority. Writes require an
  explicit delegation with a target Host, Provider, Workspace, branch, and
  scoped write permission.
- Use stable errors: `invalid_path`, `path_mapping_missing`,
  `path_unverified`, `path_outside_scope`, `platform_unknown`,
  `host_offline`, and `platform_unsupported`.

### WP4.2e-12 amendment

`PathMapping.localRoot` records the adapter-canonical root for a verified
mapping on a `local` Host. It is read-only metadata about the Gateway's own
Host: session, fork, exec, PTY, and media authorization continue to derive from
`hostRoot` plus realpath containment, never from `localRoot`. SSH, Agent, and WS
mappings keep `localRoot: null`. Mapping a remote root to a Gateway-local path
still requires a separate contract.

## Consequences

Path interpretation becomes explicit and testable across Windows, Linux, and
macOS. Existing workspaces may temporarily report `unknown` semantics until
the Host adapter verifies them. The first implementation slice should deliver
workspace-relative resolution and read-only verification; settings UI and
write-capable delegation remain separate slices.

## Required verification

- Unit tests cover POSIX, drive, UNC, case-sensitive, and unknown semantics.
- API fixtures reject bare paths, `..` escapes, wrong-platform paths, and
  unverified mappings.
- WSL is the deterministic Tier-1 fixture; `zgca_pro6000` is Tier-2 only with
  an isolated user, `CODEX_HOME`, SSH key, workspace, and branch.

