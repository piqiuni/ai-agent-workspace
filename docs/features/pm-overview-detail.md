# Project overview and task detail

The Plan activity opens an overview of ready work, unresolved dependencies,
phases, recent tasks, execution history, and documents. Each resource loads
independently; a failed history or document request does not hide available tasks.
Canonical dependencies resolve only within the same project and tracker.

Task detail URLs use `pmItem=sovrel-ref:v1:<JSON tuple>` with the tuple
`[projectId,"work-item",tracker,nativeRef]`. Markdown uses tracker `markdown`;
GitHub uses `github:owner/repo`. Restoration verifies the current project
configuration. Back/forward navigation restores the matching task.

Editable title, body, DoD, dependencies, and dates retain a revision base.
Writes send `expectedDigest` and `expectedUpdatedAt`. A 409 fetches the current
task for comparison while retaining the local draft. Users explicitly select
the new base before saving again; no write is replayed automatically.
Session drafts are scoped by user, project, tracker, and task. Pending writes
are recorded before transmission; reloading an uncertain request retains the
draft and disables further writes.

`POST /api/projects/:projectId/pm/items/:ref/comments` accepts optional
`expectedDigest` and `expectedUpdatedAt` for conditional Markdown delivery
receipts. A mismatch returns 409 without writing. The GitHub adapter rejects
conditional comments with `conditional_comment_unsupported` before invoking
the CLI; existing unconditional comment callers retain their behavior.

The GitHub adapter also rejects edits carrying `expectedDigest` or
`expectedUpdatedAt` with `409 conditional_edit_unsupported` before any CLI
call. This includes title, body, DoD, milestone, and open/close changes.
The CLI adapter cannot guarantee an atomic conditional write; refreshing a
cached issue before editing would still allow a concurrent overwrite.
Existing unconditional edit callers retain their behavior. The revision-based
detail editor therefore supports Markdown writes; GitHub conditional writes
remain unavailable and retain the draft.

Starting work requires selecting a project workspace after loading its Host
and conflict information. Task status, delivery receipt status, and Run status
remain independent. Completed execution does not accept or close the task.

Start requests persist an immutable payload and operation ID before transmission,
scoped by user, project, tracker, and task. Pending or unknown outcomes, including
`409 operation_outcome_unknown`, remain locked after closing or reloading.
The UI never retries these requests or creates a replacement operation ID.
Only explicitly known prewrite rejection codes permit editing a new intent.
Confirmed success is restored read-only from the saved result.
