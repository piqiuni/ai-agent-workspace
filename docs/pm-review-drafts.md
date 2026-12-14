# Project review drafts

Refs #261. The Plan **Reviews** tab previews weekly, monthly or custom calendar
periods using an IANA time zone. The end date is exclusive. A period may span
one to 366 calendar days; DST boundaries use actual local dates rather than
assuming 24-hour days.

## Evidence and compatibility

Human-accepted tasks come only from the project-scoped append-only Artifact
acceptance ledger. A completed Run, `done` task or checked DoD does not establish
acceptance. Revocations remove their exact acceptance event, including a
revocation recorded after the requested period but before the preview clock.
Sources that no longer exist retain their canonical references and diagnostics.

Metric changes use recorded OKR measurement, correction and revocation events.
Missing event history is reported, never reconstructed from current values.
Blockers explicitly describe the current snapshot, not historical status
transitions. Artifact references are retained without reading artifact bytes
or fetching external URLs; their availability is reported as unverified.
No session transcript is read.

Legacy projects remain readable without migration or project-file writes.
The configured `documentPaths.reviews` directory is used (legacy default
`docs/reviews`). The file name consists of the start date, exclusive end date
and a digest of the normalized time zone. Repeated generation addresses the
same file and replaces only the managed generated region. Human notes and
prose outside that region are retained; edited or overlapping markers produce
a conflict requiring manual comparison.

## API

New endpoints use the repository-wide error envelope and owner authentication.
Existing PM endpoints keep their compatibility envelope.

`POST /api/projects/:id/pm/reviews/preview`

```json
{
  "startDate": "2026-12-01",
  "endDate": "2027-01-01",
  "timeZone": "America/New_York"
}
```

Optional `notes` explicitly updates the human note region; omitting it preserves
the existing notes. Preview performs no project-file or database writes.
The response includes `previewId`, `previewDigest`, `path`, `content`, `notes`,
`summary`, `changed`, `expectedDigest`, and exact `comparison.before/after`.
An empty period has explicit empty-result text and missing-history diagnostics.

`POST /api/projects/:id/pm/reviews/save`

```json
{
  "previewId": "<returned-preview-id>",
  "previewDigest": "<returned-preview-digest>",
  "confirm": true
}
```

Save re-reads the authenticated source selection, task content, OKR documents,
acceptance history and current draft. Any change returns `409 revision_conflict`.
The preview is scoped to user and project, bounded in memory, expires after ten
minutes and is consumed once before save begins. Gateway restart invalidates
pending previews. A lost or failed response never replays the write. The user
must inspect the document and request a new preview.

Successful response:

```json
{"saved":true,"path":"docs/reviews/<period>_<zone-digest>.md","digest":"<sha256>","changed":true}
```

The operation saves a draft only. It does not publish, close tasks, change
acceptance, merge, push or send messages.
