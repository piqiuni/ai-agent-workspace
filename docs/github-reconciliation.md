# GitHub promotion and read-only reconciliation

GitHub is optional. Markdown content, task completion and acceptance remain local
until an explicit promotion request. Preview and reconciliation never initialize
project metadata or change a remote Issue.

## Promotion

Promotion writes a versioned local receipt under `.sovrel/promotion-intents`.
The identity includes logical project ID, Markdown reference and repository;
legacy callers without a project ID use the physical root plus `legacy-local`.
New receipts also bind the adapter's actual canonical document path. A durable
exclusive physical-source claim precedes the project-namespaced journal, so
changing logical project ID cannot create a second Issue from the same source.
Claims survive crashes and are never silently removed. Different issue
directories containing the same Markdown reference remain distinct sources.
Legacy receipts without a source path conservatively block namespace changes.
Issue bodies and credentials are not stored in this journal.

States are `sending`, `remote_created`, `mapped`, and `outcome_unknown`.
An exclusive claim precedes Issue creation. A successful creation records the
repository-qualified URL before the Markdown pointer is updated using the
expected content digest. A crash, timeout or unparseable response fences future
creation; recovering connectivity does not replay the operation. Changing the
repository also requires manual review of existing history.

Target milestones must already exist. Promotion only reads milestones; it does
not implicitly create them. GitHub Projects addition follows successful local
mapping and reports `projectOutcome` separately. An unknown Project addition is
not automatically retried, and does not hide a successful Issue creation.
The journal records Project `pending` before sending and then `added` or
`outcome_unknown`; later previews retain this evidence without replaying it.
Removing a mapped local pointer requires reconciliation and never previews a
fresh create.

## Manual recovery

`reconcilePromotionAlias` only reads a known repository-qualified receipt.
It reports valid, missing, permission denied, repurposed, or unknown. It never
adopts a title match. `continuePromotionMapping` is an explicit local-only
recovery command for a `remote_created` receipt: it rechecks remote identity,
rechecks the operation receipt, and requires the current Markdown digest.
Recovery also checks the physical source claim and operation ID; selecting a
different issues directory cannot reuse a receipt for an equal Markdown ref.
Unknown outcomes cannot use this command and cannot issue a second create.

Example request:

```json
{
  "projectId": "local-project",
  "sourceRef": "MD-001",
  "repository": "example/repository",
  "operationId": "receipt-operation-id",
  "expectedDigest": "current-markdown-content-digest"
}
```

A failed promotion with a known remote receipt remains reviewable:

```json
{
  "ref": "MD-001",
  "title": "Example task",
  "phase": null,
  "action": "failed",
  "outcome": "remote_created",
  "error": "Content revision changed"
}
```

## Project fields

Field discovery and Issue-item lookup use read-only `gh project` commands.
Issue URLs include the repository, so equal Issue numbers in different
repositories do not collide. Snapshots with missing or mismatched total counts
are incomplete; they cannot establish that an item or field was deleted.

`previewIssueProjectFields` binds field IDs, explicit select option IDs, the
observed item ID and current values into a digest. Unknown field types,
ambiguous names, omitted values, unavailable permissions and incomplete
snapshots remain visible. A caller's writable flag is not permission evidence.
There is no field-write executor in this module: differences must be freshly
read and verified before any future write implementation can consume them.

The existing bare `githubIssue: "#123"` pointer remains compatible; the journal
retains its full repository identity. Legacy pointers without receipts do not
prove which repository originally owned the alias.
Such aliases are explicitly `unverified` and do not establish parent mappings.

Tests use fake `gh` runners only. Real GitHub permissions and API variations are
not exercised by these fixtures. Filesystem fencing rejects observed symlinks;
it cannot provide an OS-level transactional guarantee against a hostile actor
replacing ancestor directories between filesystem operations.
