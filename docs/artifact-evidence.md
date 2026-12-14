# Artifact versions and human acceptance

Issue #266 defines immutable artifact versions and append-only human acceptance
events. This contract does not make task completion, Run completion or a
milestone checkbox into a timestamped acceptance.

Canonical references use `sovrel-ref:v1:` followed by a JSON four-tuple:

```text
["project-id","artifact","artifact","artifact_<uuid>"]
["project-id","artifact-version","artifact_<uuid>","artifact-version_<uuid>"]
["project-id","work-item","markdown","MD-001"]
```

Version snapshots retain task, Run and session provenance independently of the
source file's current availability. A file digest describes the indexed version;
later content requires a new version. External links are metadata and are never
fetched automatically or described as verified content.

`ArtifactAcceptanceEvent` is the consumer contract for #261. Each event contains
an immutable event ID, project, canonical target/artifact/version references,
authenticated human principal, server timestamp and explicit evidence links.
An `accept` event has no predecessor. A `revoke` event names exactly one earlier
accept through `targetAcceptEventId`; project, target and version must match.
Revocation preserves the earlier accept rather than editing or deleting it.
Acceptance is version-specific and never transfers to a newer file version.

Mutation operation IDs are bound to the authenticated user, project and request
digest. The same known request returns its existing receipt; reuse with a
different request is a conflict. Client-supplied actor or timestamp fields are
not accepted. These events record explicit human decisions only.

The Hub SQLite index stores immutable metadata snapshots and append-only review
events. It does not copy, upload or execute source contents, or write project
documents. Task and Run references are resolved in the authenticated project;
session provenance is copied only from the stored Run, never supplied by clients.

`GET /projects/:id/pm/artifacts` lists metadata with optional kind, since and
artifactId filters. `POST` registers a new artifact or an explicit newer version
of an existing artifact. `/artifacts/versions/:versionId/preview` lazily reads
bounded local text. `/artifacts/acceptance` records an explicit accept or revoke.
All endpoints require the authenticated project owner.

Local sources require verified workspace mappings and relative fenced paths.
Snapshots include the canonical root identity; remapping a workspace does not
redirect an earlier snapshot. Symlinks are rejected. Files above 8 MiB retain
metadata without reading their contents. Text previews are limited to 256 KiB,
decoded strictly as UTF-8 and rendered as React text. HTML, SVG, binary and
unknown formats remain metadata. Changed bytes return `stale` with no text,
missing files return `missing`, unavailable mappings return `unverified`.
Historical bytes are not archived; a comparison shows each version's metadata
and only the text that still matches its captured digest.

New local acceptance revalidates current source identity, availability and
digest inside the ledger operation. Stale, missing or remapped sources reject
with 409 and append nothing. Known operation receipts and explicit revocations
continue to work after source removal. External-link review is explicitly a
human decision about metadata, never verified remote content.

The project Artifacts tab filters by kind/date, registers versions, displays
controlled previews side by side, and records explicit version review/revocation.
Acceptance never changes a task status, a Run state or a milestone checkbox.

The browser persists each mutation intent before sending, scoped to user and
project. Lost responses remain fenced across reloads; refresh only queries
`/artifacts/operations/:operationId?kind=register|acceptance`. This endpoint
returns the stored receipt and request digest without schema initialization,
source reads or replay. Only an exact digest match clears an unknown intent.
Unavailable browser storage blocks mutation. Late responses from an earlier
project cannot replace the active project's state.
