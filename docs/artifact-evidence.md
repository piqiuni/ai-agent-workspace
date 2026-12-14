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

The types are the first contract slice. Storage, authorization, controlled
preview, UI, fixtures and repository gates remain required before #266 closes.
