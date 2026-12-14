# Cross-project OKR view

OKR reads use `GET /api/projects/:id/pm/okr`. Each project is authorized
independently. Unavailable projects show an unavailable reference, without
previously loaded document titles. Empty projects are not initialized.

The existing document format remains valid. Optional document-level fields
`domain: Research` and `archived: true` appear before the first objective,
outside fenced blocks. Missing values mean no domain and active. Duplicate
or invalid fields are diagnostics; archive state is never inferred from dates.
Archived cycles remain selectable through the archive checkbox.
Project-level scan diagnostics are displayed even if no document could be read.
An incomplete scan or duplicate KR identity disables measurement writes for that
project while other projects remain available.

KR `dependsOn` entries reuse ADR 0029 canonical references:
`sovrel-ref:v1:["project-id","work-item","markdown","MD-001"]`.
Equal native references in different projects remain separate. A bare task
number does not identify another project. Opening a link rechecks current
project access and tracker identity before using the existing task navigation.

The view displays baseline, current and target values separately from progress.
Null is unmeasured and zero is measured. Evidence history follows file order,
including corrections and revocations; timestamps never reorder events.
An existing KR `source` is displayed as original provenance. It does not create
a timestamped evidence event or imply acceptance.

`POST /api/projects/:id/pm/okr/evidence` accepts one owning document:

```json
{
  "path": "docs/okr/2027-Q1.md",
  "expectedDigest": "<current-content-digest>",
  "event": {
    "projectId": "project-id",
    "cycle": "2027-Q1",
    "krId": "KR-01",
    "eventId": "<unique-event-id>",
    "timestamp": "2027-01-12T10:00:00Z",
    "source": "evaluation/run-13",
    "action": "measurement",
    "value": 0
  }
}
```

Response: `{ "document": "<updated OkrDocument>", "appended": true }`.
An active evidence event is corrected with `action: "correction"` and its
`eventId` in `supersedes`. Revision conflicts are HTTP 409 with
`code: "revision_conflict"` and preserve the draft. The preview identifies the
project, physical document path, revision and evidence source before recording.
No operation writes to multiple projects.

Before sending, the client persists an event-ID fence scoped to user, project,
document and KR. An unknown response retains the fence across reloads. Refresh
only reads evidence; finding the exact event ID clears the fence. It never
automatically repeats the write. Storage failure prevents sending.
