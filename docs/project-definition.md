# Project Definition API

Refs #249. Markdown resolution requires an explicitly selected definition
Workspace. Reading a legacy project or requesting a preview does not create files.

1. `GET /api/projects/:id/pm/definition` lists candidate Workspaces and the
   current selection. Unavailable Hosts are reported rather than substituted.
2. `POST .../definition/source/preview` accepts `workspaceId` and returns a
   `previewDigest`. Send both values to `.../source/confirm` to select that source.
3. `POST .../definition/init/preview` accepts optional `areas`, `goals`, `scope`
   and repository-relative `documentPaths`. Confirm the returned digest through
   `.../init/confirm` to create only `.sovrel/project.yaml` and the mapped
   `PROJECT.md`. Existing files are preserved.

For example, a sanitized source request is `{"workspaceId":"ws-example"}`.
Its response contains `{"source":"default","binding":{"changed":true}}` alongside
the target identity, digest, conflicts and diagnostics. Confirmation requires the
exact returned digest. A stale preview returns `409 revision_conflict`.

`project.yaml` schema version 2 stores stable `projectId`, name, optional areas,
goals and scope, and relative document paths. Legacy `.sovrel/pm.json` remains
readable. Conflicting IDs or explicit legacy paths return
`config_source_conflict`; migration never rewrites the legacy file. Moving the
directory preserves the document ID. Absolute paths and traversal are rejected.

`POST .../definition/archive` records optional `reason`; `.../archive/restore`
restores the association. Both operations preserve Markdown, worktrees, history
and artifacts. Hard deletion remains unavailable pending an explicit retention
policy. Partial initialization reports per-file results and requires a fresh
preview before recovery; unknown writes are never replayed automatically.

Regression fixtures cover a real escaping directory junction/symlink, distinct
same-name projects, and recovery after a second-file permission failure.
Read-only preflight and mid-write `EACCES` use deterministic filesystem injection
on Windows; real NTFS ACL administration is outside these unit tests.
