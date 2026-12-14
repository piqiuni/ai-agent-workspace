# Project Document Index

Refs #252. Markdown remains the source of truth. The index stores only
rebuildable metadata in memory: project-relative path, document kind, SHA-256
content digest, title, timestamps, byte count, and bounded Markdown link references.
It neither writes project files nor stores task bodies or editor drafts in SQLite.

The authenticated explicit definition Workspace from #249 selects the source.
Configured `documentPaths` form the allowlist. Generated directories, symbolic links and directory
junctions are excluded. Scans are bounded to 5,000 Markdown documents, 20,000 visited nodes, 24 directory
levels, and 512 KiB per document; diagnostics expose omissions.

The first query builds an index isolated by user, project and source signature.
Filesystem events are coalesced for 75 ms; unchanged stat fingerprints reuse
metadata. A 30-second digest reconciliation detects missed events and same-size
edits, and reinstalls watchers after errors or checkout replacements. Rename and
deletion are represented as path removals/additions. No reference identity is
inferred from a file name.

## API

All routes are beneath `/api/projects/:id/pm/documents`:

- `GET /index?since=1&instanceId=<previous instanceId>`: current metadata, changed paths, invalidation and reset
  hints. Retains 100 revision batches; an expired revision requires a full reset.
  Each rebuilt index has a new `instanceId`; a missing or mismatched instance
  with `since` requires reset even when the numerical revision matches.
  Every response contains the complete current metadata snapshot.
  `refresh=true` explicitly reconciles every digest. `scans` and `reads` provide
  verification counters. `watching=false` indicates periodic recovery mode.
- `GET /content?path=.sovrel/issues/task.md`: bounded current content and digest;
  only configured document paths may be read.
- `POST /compare`: `{ "path": ".sovrel/issues/task.md", "expectedDigest":
  "<digest from read>", "draft": "# unsaved draft" }` returns the unchanged draft,
  current disk content/digest, deletion and external-change flags. Nothing is
  written. Dirty clients keep their draft until explicit reload or comparison;
  writes continue to use #250's revision conflict checks.
- `GET /index?lease=<view UUID>` acquires a view lease. `DELETE /index?lease=...`
  releases that lease and closes watchers after the last lease; PlanView uses
  this on project switch and unmount. A delayed cleanup for an old view cannot
  close a new view's lease. Unleased `DELETE /index` explicitly releases all
  resources. Unused indexes also expire after five minutes.

Source changes replace the old index. Unavailable source resolution releases it
and returns an error; cached metadata is not used as authority for a write.
There is no filesystem write retry and no automatic draft replacement.

## Verification

Dedicated tests cover independent same-name files, repeated atomic-save events
coalescing into one scan, rename, delete/recreate, checkout-style replacement,
incremental/rebuild equality, dropped events, preserved-mtime edits, ignored
generated paths, escaping junctions, watcher close, HTTP authentication/IDOR,
draft comparison and external deletion. Native watcher delivery remains platform
dependent; periodic digest recovery is the correctness fallback.
