# Agent project proposals

The Plan board exposes Agent project context and bounded proposals for Codex,
Claude Code and AGY. Built-in planning, triage and delivery Skills share the same
query/preview contract; their existing skill IDs and issue-draft formats remain valid.

`GET /api/projects/:id/pm/agent/query` reads project goals, WorkItems, dependencies
and owner-file conflicts without writing task bodies or initializing audit storage.
Preview and cancellation keep proposal bodies in memory only. Restart loses previews.
The current mutation scope requires a verified local Markdown project source;
GitHub reconciliation remains a separate explicit workflow.

`POST .../agent/preview` accepts, for example:

```json
{"provider":"codex","intent":"breakdown","actions":[{"kind":"create","input":{"title":"Example task","dod":["Review result"]}}]}
```

The response contains an opaque proposal ID and digest, project, execution host,
action changes, conflicts and a ten-minute expiry. Supported actions create inbox
tasks, update scheduling fields, prepare primary/worktree Run context, or propose
a configured Markdown document change. Document proposals require the editor's
separate confirmation and never write document bodies through this endpoint.
Acceptance and retrospective intents provide planning context; they confer no
acceptance or retrospective publication authority.

`POST .../agent/confirm` requires the exact `proposalId`, `digest`, and `confirm:true`.
The native UI reserves this action for human review. Confirmation rereads source
revisions and host authority, then claims a durable operation before dispatch.
The same successful confirmation returns the stored per-action receipt. Unknown
outcomes block replay. Prepared work does not send a provider message, complete a
task, accept an artifact, merge, push or publish.

`DELETE .../agent/:proposalId` discards an unconfirmed in-memory preview.
`GET .../agent/audit` returns only timestamps, opaque proposal IDs, provider,
event and action counts. Task titles, bodies, paths, credentials and provider
messages are excluded. SQLite stores confirmation receipts and audit metadata,
while Markdown remains the task body source.
