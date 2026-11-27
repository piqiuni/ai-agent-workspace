# ADR 0002: Stable Project, Workspace, Conversation, and Fork Identities

- Status: Accepted
- Date: 2026-11-28
- Work package: WP0.4

## Context

The current Hub indexes Provider-native sessions and projects, while the product
needs logical Projects that can group workspaces across Hosts and Providers.
Using a path, display name, branch, or Provider project ID as the logical
identity would make renames, Worktree creation, and cross-host grouping
unstable. The existing API already exposes `SessionSummary.projectId`, so the
new model must not silently reinterpret that field.

## Decision

1. A logical `Project` receives an opaque UUID when created. Its ID is
   independent of project name, repository URL, and workspace paths.
2. A `Workspace` receives an opaque UUID when created and is scoped to a stable
   Hub `hostId`. Its host-canonical absolute `cwd` is a locator used for
   matching, not its identity. A branch is mutable and does not affect the ID.
   A Git Worktree is a separate Workspace with `kind: "worktree"` and an
   optional `parentWorkspaceId`.
3. A `Conversation` is identified by a versioned composite key:

   ```text
   conversation:v1:JSON.stringify([providerId, providerInstanceId, hostId, nativeId])
   ```

   A missing or blank Provider instance normalizes to `default`. The key does
   not include a Project, Workspace, path, title, or mutable display field.
4. A `ConversationFork` receives its own opaque UUID. It records a source
   Conversation ID, target Provider/instance/Workspace, fork kind, state, and
   the target Conversation ID after one exists. Native forks and context forks
   remain explicitly distinct.
5. `SessionSummary.nativeProjectId` is the canonical Provider-native project
   field. `SessionSummary.projectId` remains a deprecated alias for
   compatibility. Neither field represents the logical Project ID.
6. WP0.4 defines shared types and compatibility semantics only. Persistence,
   project assignment, workspace matching, and import migration belong to
   WP2, where they can be implemented with the project-first index.

## Consequences

- A logical Project can group multiple Workspaces across Hosts without copying
  or rewriting native conversation history.
- Branch changes and display renames do not invalidate stable IDs.
- Moving a checkout to another Host or path creates a new Workspace identity;
  the logical Project can remain the same.
- Existing clients keep working with `projectId`, while new clients use the
  unambiguous `nativeProjectId` name.
- An unmatchable imported conversation remains unassigned until the user or a
  deterministic migration rule can associate it; the UI must not guess from a
  directory basename.

## Rejected alternatives

- Derive Project IDs from directory names, repository URLs, or paths: these are
  mutable, non-unique, and insufficient for multi-host work.
- Use `provider:host:nativeId` with delimiters: unescaped values can collide,
  and separate Provider instances can expose the same native ID.
- Repurpose `SessionSummary.projectId` as a logical Project ID: this would
  silently break existing provider-native project grouping.
- Duplicate Provider transcripts into a workbench-owned conversation store:
  the Provider remains the source of truth for native conversation history.
