# Project document templates

Template version `1.0.0` initializes documents only after an explicit preview and
confirmation. Opening a project never invokes initialization. The selected
definition workspace and `project.yaml` document paths determine every target;
clients cannot supply arbitrary filesystem paths.

Authenticated endpoints:

```http
POST /api/projects/:id/pm/templates/preview
Content-Type: application/json

{"preset":"minimal"}
```

The minimal preset selects project description, roadmap, and one task card.
The extended preset also selects OKR, milestone, ADR, review, and artifact
reference examples. An explicit `templates` array replaces the preset selection:
`project`, `roadmap`, `task`, `okr`, `milestone`, `adr`, `review`, `artifact`.
An empty array is a valid no-op. Cross-document example links are included only
when their target template is selected. Task status remains authoritative in
the task card; reviews and artifact examples require separate human acceptance.

The response includes `templateVersion`, `templates`, `files`, `references`, and
`previewDigest`. Each file contains a repository-relative path and one action:
`would_create`, `skipped_exists`, or `conflict`. New file content is visible in
the preview; existing files are never overwritten. `references.agents` and
`references.changelog` are references only: neither file is created or changed.
Core templates contain no personal workflow or team role rules.

```http
POST /api/projects/:id/pm/templates/confirm
Content-Type: application/json

{"preset":"minimal","previewDigest":"<digest returned by preview>"}
```

Confirmation recomputes the preview. Changed selection, configuration, or file
contents return `409 revision_conflict`; path conflicts return
`409 path_forbidden`. Creation uses a completed temporary file and an atomic
no-replace link. A file appearing concurrently is skipped. Results identify
each created, skipped, or failed path. A partial failure returns
`500 project_init_partial_failure` with `details.result`; completed files remain
intact. Recovery requires a fresh preview and explicit confirmation, never an
automatic replay. Repeating initialization skips existing bytes.

Defaults preserve `.sovrel/issues` and `docs/roadmap.md`; configured relative
paths are honored. The extended example's `keyResultRefs` uses the ADR 0030
`sovrel-ref:v1` JSON tuple. Minimal task cards require no OKR document.
