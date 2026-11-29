# ADR 0010: Acceptance Execution Boundary

- Status: Accepted
- Date: 2026-11-29

## Context

Delegation plans currently store `acceptanceCommands` as user-visible
metadata. The fixture executor does not execute them. Running arbitrary
project commands from the Gateway would allow repository scripts, package
lifecycle hooks, symlinks, and build tools to access the Gateway user's
credentials, home directory, network, or source checkout. A Git worktree
isolates ordinary file edits but is not an operating-system sandbox.

The product must therefore distinguish a reviewable acceptance request from a
permission to start an arbitrary process.

## Decision

1. `acceptanceCommands` remains preview-only metadata until a separately
   approved runner exists. It is never parsed into a shell command and never
   passed to `cmd.exe`, PowerShell, `sh`, or `sh -c`.
2. A future runner will accept versioned profile IDs such as `lint` and `unit`,
   not executable paths, free-form arguments, environment variables, or
   caller-selected working directories. The server selects executable and
   argv from a platform-specific profile.
3. The runner's working directory must be the canonical worktree created for
   that execution. The source checkout is never a child-process cwd.
4. Profile execution is blocked for Hosts without a verified, supported
   platform and a separately validated sandbox. A worktree, process group, or
   Windows Job Object alone is not considered a sandbox.
5. A future sandbox must provide an explicit environment allowlist, isolated
   temporary home, low-privilege identity, network policy, output limits, and
   process-tree cleanup. Gateway restart or an uncertain process result must
   surface `outcome_unknown` and must not replay the command.
6. The current fixture executor remains deterministic and does not execute
   acceptance metadata. Its receipt must not be interpreted as acceptance
   success.

## Consequences

- The current API can display requested acceptance commands and mark them as
  "recorded, not run".
- Implementing a real lint/unit runner is a separate security-sensitive
  work package. It requires a threat model, profile registry, sandbox design,
  cancellation protocol, and cross-platform tests before code is enabled.
- Existing plans remain readable for compatibility; migration to
  `acceptanceProfiles` can be introduced later without silently changing the
  meaning of stored commands.
- Review, cleanup, queue projection, and dependency ordering can proceed
  without granting process execution authority.

## Rejected Alternatives

- Filtering shell metacharacters: not a reliable security boundary.
- Executing fixed commands in a worktree as if it were a sandbox: repository
  scripts can still read or write outside the worktree.
- Inheriting the Gateway environment: risks exposing CLI, SSH, cloud, and
  proxy credentials to project code.
