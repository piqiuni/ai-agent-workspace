# Unified task views

The **My tasks** tab displays tasks in the current user's accessible projects.
This personal workspace has no assignee contract: the name does not imply that
the tasks are assigned to a person. Each row retains its project and tracker
identity. Tasks continue to live in their Markdown or GitHub source.

List, table and board consume one dataset and the same project, status,
priority, deadline, label, key-result and text filters. All eight statuses,
including inbox and cancelled, are included. Overdue excludes done and cancelled;
date-only deadlines expire at the end of the local calendar day. Labels and
key results use exact values; selecting several requires all selected values.
The existing per-project Board remains the compatibility entry for task
creation, acceptance checklists and starting work.

Save view stores the current named configuration, filters, display mode and
column order in browser storage, scoped by user and accessible-project workspace.
It stores no task copies. Changing filters or display mode retains selection;
revoking project access removes its selected tasks. User changes reset selection
and load the other user's saved configuration.

Batch edits support status and priority. Preview lists each selected project and
task with its proposed edit or read-only reason. Confirmation uses the source
digest and update timestamp captured by the preview. GitHub remains read only
because conditional updates are unavailable. Missing revisions and diagnostics
also block writes.

Each task produces a saved, conflict, rejected, unknown or read-only result.
There is no retry command. A persistent per-user task fence is written before
submission; unknown outcomes remain fenced across refresh. Inspect the source
before further action. This release does not automatically clear unknown fences,
replay failures or overwrite a new source revision. Unavailable local storage
blocks batch submission.

Only a bounded window of rows mounts in each view. Focus the grid and use
Arrow Up/Down, Home/End to move the active task, Space to select, and Enter to
open it. Task buttons and checkboxes also work directly.

## Verification

`web/test/pm-task-views-model.test.ts` covers identity, filtering, dates, saved
configuration, 10,000-row range calculations and partial batch failures.
`web/test/pm-task-views-browser.test.ts` loads 10,000 actual tasks across two
projects and checks mounted rows, keyboard navigation, mode counts, cancelled
filter persistence, permission revocation, user isolation, conflict handling,
GitHub read-only preview and unknown fences after refresh. Screenshots are
generated in `.artifacts/pm-tasks/` for English and Chinese at 390 and 1280 pixels.

These tests mock project APIs. Real GitHub credentials, native Tauri bridges
and remote provider execution are outside this UI change's verification scope.
