# Task workspace worktree binding

Refs #275.

TaskWorkspace metadata reuses the existing project root, branch and worktree fields.
Creating an isolated checkout continues to use the existing Git creation API.
The task workspace POST validates that its checkout is an available linked worktree
in the same repository. The primary checkout cannot become an isolated binding.
Canonical local paths, including Windows case aliases and symlinks, share one
binding across users and local Host aliases.

`GET /api/task-workspaces/:id/worktree` returns a read-only Git context:
`clean`, `dirty`, `unbound`, `unknown` or `unsupported`, with current branch/path.
Ignored files count as dirty to protect assets that Git itself may remove.
Unverifiable state never becomes clean. No projection writes metadata.

`POST /api/task-workspaces/:id/worktree` accepts `action: bind | unbind | cleanup`,
an exact `expectedPath`, and `confirmed: true`. Bind additionally needs
`worktreePath`. Rebinding, unbinding and cleanup require a verified clean checkout
and no attached native sessions. Unbind preserves files; cleanup removes the Git
worktree without force, then clears the binding. Cleanup rechecks repository,
primary/locked/prunable state and exclusive ownership. Branches are retained.
Native session identity and the underlying immutable Workspace cwd never change.

Ordinary PATCH cannot modify branch/path. Generic Git removal rejects bound
local checkouts, including force requests. Binding changes, deletion, workspace
listing/import synchronization and native session attachment share a
process-local asynchronous fence. External Git and filesystem programs remain
outside this fence; cleanup uses non-force Git and checks ignored assets
immediately beforehand.

The list always uses two rows: title/counts, then branch/path/state. Visible rows
refresh every 15 seconds and on window focus, with two concurrent requests,
in-flight deduplication and a user-scoped bounded TTL cache. Settings refresh
explicitly and use the same context renderer. Successful binding changes refresh
workspace metadata. Creation that succeeds before binding fails keeps its path
available for explicit selection rather than silently removing or recreating it.

Verified binding mutations currently support local Hosts. Remote metadata is
preserved, with unsupported status. SSH canonical-path and shared-host ownership
verification, native Provider execution in both worktrees and Tauri interactions
remain native acceptance work; the deterministic HTTP fixture attaches native
session references without starting a Provider or sending messages.

Validation uses actual temporary Git repositories and ephemeral-port HTTP tests:
two isolated worktrees, cross-user/path/primary protections, generic endpoint
bypass prevention, dirty/untracked/ignored assets, session occupancy, stale
binding protection, read-only status and an asynchronous attachment fence.
