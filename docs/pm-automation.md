# Project automation

Refs #271. Automation is opt-in per user and project. Only verified, active local
projects with an explicit project definition can create rules or generate candidates.
Opening an existing project does not initialize automation tables or write files.

Rules support a weekly local weekday/hour with an IANA time zone, or a canonical
task status event from the task update API. External file edits do not synthesize
status events. Rules display the next occurrence and can be paused with revision
checks. There is a maximum of 100 rules per user/project.

Missed weekly occurrences coalesce into one current candidate. Durable claims
deduplicate each rule/period or status event. Startup changes interrupted pending
records to unknown and never replays them. Events produced by automation are
excluded. Access and rule revision are checked before and after generation.

The scheduler only validates a review candidate and records its period and outcome.
It does not save a document or retain a second copy of project content. Selecting
Review draft generates a fresh preview using the existing review service; Confirm
save uses its single-use preview and source revision checks. Task completion does
not imply human acceptance. No remote services, scripts, or outbound messages run.

API (all endpoints require authentication and project ownership):

- `GET /api/projects/:id/pm/automation`: scoped rules and latest 100 runs per rule.
- `POST .../rules`: create with `operationId`, `enabled`, `timeZone`, and `trigger`;
  update with `id` and `expectedRevision`. Creation operation IDs are durable and
  scoped to user/project; conflicting reuse returns 409.
- `POST .../runs/:runId/preview`: fresh preview for a ready run, with access rechecked.

Examples of triggers: `{"kind":"weekly","weekday":1,"hour":9}` and
`{"kind":"status","status":"done"}`. Weekdays use Sunday=0. Errors use existing
HTTP 400 validation, 404 ownership, and 409 revision/source fences. Unknown write
outcomes require refreshing state; the client does not automatically retry.
