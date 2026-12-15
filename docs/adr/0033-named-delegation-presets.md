# ADR 0033: Named delegation presets

- Status: Proposed for #320; accepted only after merge
- Date: 2026-12-15
- Parent: `#246`; input reuse prerequisite: `#318`
- Related ADRs: [ADR 0017](0017-acp-adapter-and-gateway-worker-dispatch.md),
  [ADR 0019](0019-worker-apply-safety.md),
  [ADR 0022](0022-task-retry-boundary.md),
  [ADR 0032](0032-personal-input-reuse-library.md)

## 1. Context

ADR 0032 delivered reusable personal input text. Issue #246 also asks for a
named multi-Agent composition that restores a set of targets and dependencies.

Existing delegation creation already records one review-only plan at a time and
dependencies can only reference already persisted plan IDs. Building a preset by
repeatedly creating plans exposes a partial result if a later target is invalid
or a dependency is wrong.

An orchestration preset is a request template, not an execution history. It must
not retain source sessions, Provider authorization, file paths from the source
machine, environment variables, scripts, OAuth tokens, or dispatch capabilities.

## 2. Decision

### 2.1 Local preset schema

`sovrel.delegation-presets.v1` is a local, per-user, plaintext schema. It contains
at most 20 presets and 2 MiB serialized data. A preset is:

```text
{
  id, title, revision,
  steps: [{
    stepId,
    target: { hostId, workspaceId, providerId },
    taskText,
    permission,
    dependsOnStepIds
  }]
}
```

Presets contain 2..20 steps with unique stable step IDs. Dependencies reference
step IDs inside the same preset, never persisted plan IDs or source sessions.
The graph must be acyclic. Task text is a snapshot; later edits to a personal
input template do not silently change an existing preset.

Saved text may be imported into a step while editing. Unknown users disable
reads/writes, storage errors remain visible, and corruption/full storage never
blocks the rest of the workbench.

### 2.2 Two-stage reuse

Selecting a preset only opens a read-only preview. It performs no plan/review
write and no Provider call. Explicit "Create plans and review" is required.

The editor resolves Host, verified Workspace, advertised Provider, permission,
limits, and dependency shapes against the current authenticated state before
submission. A preset remains saved when a target is currently unavailable; the
apply path fails closed with the obsolete target identified.

### 2.3 Atomic batch contract

`POST /api/delegations/batch` accepts 2..20 prepared steps and:

1. pre-generates each delegation UUID;
2. validates all targets, permissions, task bounds, and dependencies;
3. inserts all plans and one `pending_confirmation` review inside one immediate
   SQLite transaction;
4. returns the new plan IDs and review ID.

Any validation or insert failure rolls back the entire batch. No Provider,
runtime, queue execution, worker, Worktree, merge, or acceptance side effect is
started.

The review defaults to `maxRounds: 3` and remains bounded by the existing
controller contract. Creating a review is not execution and is not human
acceptance.

### 2.4 Idempotency and replay

Batch creation uses the Gateway `Idempotency-Key` contract. The same payload and
key replay the original receipt. Reusing a key for different content is
rejected. Queue/in-progress, failed, and unknown outcomes are never replayed as
successful plan creation.

### 2.5 Boundaries

The preset feature reuses existing delegation plans, reviews, queue projection,
and finite-round controller. It does not create a second orchestration engine,
implicitly dispatch plans, auto-answer reviews, create Worktrees, merge changes,
or accept results.

Team role templates remain excluded. Plugin workflow presets remain declarative
and read-only.

## 3. Validation

HTTP fixtures cover two distinct prepared targets, dependency mapping, acyclic
graph enforcement, duplicate step IDs, unknown dependencies, invalid target,
provider/permission drift, atomic rollback, idempotent replay, and zero
Provider/runtime rows. Browser validation covers English/Chinese at 1440/390,
preview-only selection, explicit submit, refresh persistence, focus/Escape, and
existing single-plan/review behavior.
