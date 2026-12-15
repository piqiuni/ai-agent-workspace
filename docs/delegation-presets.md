# Named delegation presets

Refs #320 under parent #246. Contract: ADR 0033.

The Orchestrate page exposes locally stored, named multi-Agent presets. Text is
kept in `sovrel.delegation-presets.v1.<user-namespace>` under
`desktopBridge.storage`; it is plaintext, local-only, and never synchronized.

## Preset shape

Each preset contains a name and 2–20 steps:

```text
stepId
target: { hostId, workspaceId, providerId }
taskText
permission
dependsOnStepIds
```

Step IDs are unique and preset-local. Dependencies must remain acyclic and fit
the existing three-round controller. Task text can be filled from a saved
personal input, but it is snapshotted into the preset and later template edits
do not silently change it.

Editing supports naming, reordering, adding/removing steps, choosing a current
Host/verified Workspace/advertised Provider, permission, task text, and
dependency checkboxes. Invalid targets remain visible instead of being
rewritten.

## Reuse boundary

Selecting a preset opens a preview only. The preview explains that nothing has
been written and asks for a source Agent. Cancel performs no API request.

Explicit confirmation calls `POST /api/delegations/batch`. That route creates
new `planned` plans and a `pending_confirmation` review in one transaction. It
does not start a Provider, queue execution, create a Worktree, run acceptance,
merge, or accept results. The review must still pass the existing human
confirmation and finite-round controller path.

The same `Idempotency-Key` and payload replay the same receipt. Different
content with that key is rejected, and an unknown/interrupted operation is not
replayed as a successful creation.

## Validation

`server/test/delegation-batch.test.ts` covers two distinct targets, dependency
mapping, cycle/unknown/depth rejection, provider drift, atomic rollback,
idempotent replay, conflicting keys, and concurrent duplicates.

`web/test/delegation-presets.test.ts` covers local persistence, revisions,
dependency graph validation, limits, cross-user isolation, corrupt storage,
byte ceilings, and storage errors.

The existing `smoke-delegation-inbox.mjs` now also creates a preset, imports a
saved personal input, reloads, cancels preview without writes, explicitly
creates plans/review, and checks English/Chinese at 1440 px and 390 px.
