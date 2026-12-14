# Project Context

Project context is an explicit, read-only projection of a verified local Markdown
project. Open **Project context** in the project view or use the book icon in a
Codex conversation mapped to that project. Select up to eight sources, preview
the exact character budget, then attach the preview.

Sources include configured documents/tasks, verified artifact versions, explicitly
captured conversation snapshots, and valid active entries in workspace
`PROJECT_MEMORY.md`. Memory entries require source, date and applies-to metadata.
Rules files and user home memory are not read as candidate memory. External
artifact URLs and semantic providers are not fetched.

Disabling a candidate, changing its scope or adding a correction updates only
user/project metadata. Corrections never rewrite source Markdown. Rebuilding
refreshes the projection and does not edit source files. Limits and clipped sources
are reported in the interface.

## HTTP API

All endpoints require the authenticated project owner. Paths below are relative
to `/api/projects/:projectId/pm/context`.

| Method | Path | Input / Output |
| --- | --- | --- |
| GET | `/search?q=evidence&includeDisabled=false` | `candidates`, `total`, `diagnostics`, `semantic.available=false` |
| POST | `/preview` | `{ "refs": ["<source-ref>"], "budget": 6000 }` -> `selection` |
| PATCH | `/candidates` | `{ "sourceRef": "<source-ref>", "sourceDigest": "<digest>", "disabled": false, "scope": "project", "correction": null, "expectedRevision": 0 }` |
| POST | `/rebuild` | `{ "sources": 12, "sourceWrites": 0 }` |

Scope values are `personal`, `project`, `task`, and `experience`. They classify
metadata inside the authorized project; they do not grant cross-project access.

Attach the opaque selection to the existing Codex message API:

```json
{
  "text": "Review this evidence",
  "context": {
    "projectSelection": {
      "projectId": "<project-id>",
      "selectionId": "<preview-id>"
    }
  }
}
```

Previews expire after ten minutes and are bound to the authenticated user and
project. Sending rechecks the server-known conversation workspace, current source
digests, ownership, mapping and candidate revision. Changed, deleted, disabled or
revoked sources require a new preview before provider dispatch. A run completing
does not accept an artifact or complete a task.
