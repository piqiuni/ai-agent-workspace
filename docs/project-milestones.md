# Roadmap and milestone read model

Issue #259 backend slice reads configured `documentPaths.roadmap` and
`documentPaths.milestones` only. It creates no documents, updates no task state,
does not contact GitHub, and does not accept work. The phase UI and HTTP
integration remain follow-up work within #259; this slice does not close it.

## Identity and compatibility

Roadmap h2 headings preserve the existing parser grammar:
`## Phase M1: Initial delivery`, `## M1: Initial delivery`, and title-only h2.
Explicit IDs remain stable when a title or file changes. A title-only legacy
heading uses its title as the ID, so changing that title changes the legacy ID;
add an explicit ID manually when stable renaming is needed. Reading never
migrates a legacy heading.

Milestone files require an explicit h1: `# Milestone MS1: Initial delivery`.
The #251 EXAMPLE skeleton has no stable ID and is diagnosed rather than
silently assigning a filename-derived identity.

Canonical identities use the ADR 0030 tuple:

```text
sovrel-ref:v1:["project-id","phase","roadmap","M1"]
sovrel-ref:v1:["project-id","milestone","markdown","MS1"]
```

The source scope is the configured roadmap or the entire configured milestone
directory, not each filename. Duplicate IDs anywhere in the scope remain
ambiguous. Paths and titles are locators/display fields, never identity.
Bare IDs resolve within the current project only; canonical foreign-project
references are reported unavailable rather than looking up another project.

## Document syntax

Use Markdown list fields. Arrays use JSON string arrays; indented list values
also work. Ordinary prose, frontmatter and fenced examples are not fields.
Use h3 sections for phases and h2 sections for milestone files.

```markdown
# Milestone MS1: Initial delivery

- startDate: 2026-12-01
- dueDate: 2026-12-31
- tasks: ["MD-001"]
- phases: ["M1"]
- dependsOn: ["MS0"]
- deliverables: ["report"]
- evidence: ["report | report.md"]

## Scope

- A bounded release report

## Acceptance

- [x] A human reviewed the report
```

Task references may also be full WorkItem tuples with the exact active tracker
instance. `WorkItem.phase` and `milestoneRef` contribute membership without
copying status into planning documents. Repeated membership is deduplicated;
membership in more than one phase is diagnosed. Milestone tasks also contribute
to explicitly linked phases.

Each evidence entry maps one declared deliverable to `deliverable | locator`.
Locators are explicit local files relative to the planning document. Scheme
URLs, absolute paths, traversal, encoded paths, missing files and symlink escapes
are refused. No remote URL is fetched or treated as verified. File availability
is only delivery evidence; it is not an artifact version or automatic acceptance.

## Projection contract

`getProjectMilestones(userId, projectId, { now?, timeZone? })` resolves the
authorized local Markdown source and reads its document index and active
tracker. `now` defaults to the current clock and `timeZone` to UTC; callers
must supply the intended IANA zone explicitly for local calendar deadlines.
`readIndexedPlanning` and `summarizePlanning` accept a fixed `Date` for tests.
The service currently supports Markdown PM mode only and returns HTTP 409 for
GitHub mode or an unverified source, before invoking a tracker adapter. Final
GitHub support needs an explicit authorized local planning source under #249's
source contract; it must not infer a source from an arbitrary checkout.

The result contains `projectId`, `sampledAt`, `timeZone`, `nodes`, `unscheduled`
tasks, `next` canonical reference and structured `diagnostics`. Nodes retain
source location, scope, dates, references, deliverables and acceptance checks.
They expose counts `total/active/done/cancelled/blocked`, original items,
`state`, `scheduling` and per-node diagnostics.

States are `unknown`, `planned`, `in_progress`, `blocked`,
`ready_for_acceptance`, and `complete`. Empty or cancelled-only nodes remain
unknown. Cancelled tasks are separately counted and never count as done.
Completion requires at least one active task, all active tasks done, declared
deliverables with available evidence, checked explicit acceptance, no blocking
diagnostics, and completed dependencies. Run completion is not consulted.
Checkboxes are read from human-owned Markdown; this service never checks them.

Scheduling is `unscheduled`, `scheduled`, or `overdue`. A calendar deadline
expires after that day in the supplied timezone. An ISO timestamp with explicit
offset is compared as an instant. Invalid dates/timezones are never guessed.
`next` is the earliest dated unfinished node with canonical-reference tie break.

Diagnostics cover missing/unreadable documents, duplicate/ambiguous IDs, missing
or foreign references, invalid fields, cycles, multiple phases and missing
evidence or acceptance. An incomplete document scan prevents any node from
claiming completion and its reasons appear in both global and per-node
diagnostics. Read results are projections, not persisted truth or a
filesystem transaction against external writers.

## Delivery boundary

Existing `roadmapParser.ts`, shared PM types/routes and phase UI are unchanged.
Consumers can integrate the module after #255 freezes its shared UI boundary.
Full #259 acceptance still requires UI integration, bilingual screenshots and
independent repository gates; this backend slice alone must use `Refs #259`,
not `Closes #259`.
