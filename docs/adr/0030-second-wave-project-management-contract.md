# ADR 0030: 第二轮项目管理契约与兼容矩阵

- Status: Frozen candidate for #248 review; accepted only after merge
- Date: 2026-12-13
- Work package: `#248` PM01
- Roadmap: [`#247` Sovrel 第二轮总计划](https://github.com/piqiuni/ai-agent-workspace/issues/247)
- Follow-up issues: [`#249`–`#273`](https://github.com/piqiuni/ai-agent-workspace/issues/249)

## 1. Context

ADR 0029 and issues `#217`–`#226` delivered the first native project
management slice:

- logical Projects and Workspaces with opaque IDs;
- Markdown tracker cards under `.sovrel/issues/`;
- GitHub Issues and milestone access through the host `gh` CLI;
- `intake`, `primary`, and `worktree` runtime bindings;
- one-way Markdown to GitHub promotion and progress snapshots;
- the `plan` workbench and the `sovrel-pm-*` skills.

The second wave adds project definitions, areas, OKRs, lossless Markdown
editing, document indexing, execution history, artifacts, automation, and
plugin extensions. Those features touch several trackers and APIs. Without a
single ownership contract they can create two copies of the same task, reinterpret
provider-native project IDs as logical Project IDs, or silently transport a
stale edit over a newer user file.

This ADR is the compatibility boundary for M6 through M12. It freezes identity,
reference direction, field ownership, state separation, deletion behavior,
error semantics, migration, and rollback rules. It does not implement runtime
changes or migrate existing projects.

ADR 0029 remains authoritative for the original Markdown/GitHub adapter,
`gh` CLI security boundary, `fsFence`, and worktree coupling. This ADR extends
that model without replacing it.

### 1.1 Delivered baseline and migration gaps

| Delivered issue | Existing implementation | Gap relevant to the second wave | Migration owner |
| --- | --- | --- | --- |
| `#217` | First native PM slice and its parent contract | No v2 project definition, cross-project refs, KR, Run, Artifact, or plugin grant | `#248` freezes; `#249`–`#273` implement |
| `#218` / ADR 0029 | Markdown/GitHub modes, `gh` boundary, bindings, `fsFence` | Original ADR does not define v2 identity, field ownership, or upgrade matrix | `#248` extends without replacing |
| `#219` | Six-state `WorkItem`, operational PM config, binding tables | No WorkItem type extension, archive overlay, Run, Artifact, or tracker instance in identity | `#249` project archive; `#250` WorkItem types; `#253` WorkItem archive and Run; `#266` Artifact |
| `#220` | Markdown adapter and heuristic frontmatter parser | Full semantic rewrite can reorder known keys and does not preserve all comments or multi-line YAML | `#250` lossless edit; `#252` index revision |
| `#221` | Bootstrap writes `.sovrel/pm.json`, roadmap, GitHub template, PM skills | Runtime never reads `pm.json`; no `project.yaml`, `PROJECT.md`, template versions, or per-file conflict report | `#249`, `#251` |
| `#222` | `gh` capability probe, Issues, sub-issues, milestones, cache | No GitHub Projects field mapping or reconciliation after promotion | `#260` |
| `#223` | PM routes, board/docs CRUD, intake/start-work coupling | Nested error envelope differs from API-wide envelope; scans all items before conflict checks; silently chooses the first checkout as Markdown source; no revision or Run API | `#249` active source; `#250` revision conflict; `#253` Run API |
| `#224` | `plan` Activity domain with Board, Phases, Docs, Settings | No focusable overview, acceptance detail, my-work table, timeline, or artifact view | `#255`, `#262`, `#263`, `#265`, `#266` |
| `#225` | Intake, primary/worktree launch, Composer draft, DoD pane | No conversation-selection collection, inbox, append-existing preview, or source-message backlink | `#254` |
| `#226` | One-way Markdown promotion and progress snapshot | `githubIssue` is only a local alias; no tracker instance, remote reconciliation, or artifact evidence | `#260`, `#266` |

This matrix is descriptive, not permission to rewrite those modules in one
branch. The file ownership in section 11 remains authoritative.

## 2. Decision

The second wave follows these invariants:

1. A logical Project ID is an opaque UUID created once by Sovrel. It is never
   derived from a name, path, Git remote, GitHub repository, or issue number.
2. A tracker remains the only writer of a WorkItem's title, body, DoD, status,
   dependencies, and tracker metadata.
3. `.sovrel/project.yaml` v2 is the portable owner of project-level goals,
   areas, scope, and document paths. SQLite stores operational lookup and
   binding metadata, not a second editable copy of those documents.
4. GitHub Issues own issue content and acceptance checks. GitHub Projects v2
   owns board scheduling fields. Markdown owns goals, roadmap, OKR, and review
   documents. No layer rewrites another layer's content automatically.
5. Task lifecycle, execution lifecycle, KR measurement, and human acceptance
   are separate facts. An Agent stopping or a task reaching `done` is not
   evidence that a KR was measured or that a result was accepted.
6. Cross-project references always include the logical Project ID. A bare
   `MD-001`, `#248`, or `KR-01` is valid only inside its owning project.
7. Offline, unknown, stale, and unauthorized writes remain visible and
   recoverable. They are never retried implicitly.
8. Existing v1 Markdown cards and `.sovrel/pm.json` stay readable. A v2 write
   requires an explicit preview and confirmation, and rollback never overwrites
   a user file that predated the operation.

## 3. Identity and reference graph

### 3.1 Stable identities

| Entity | Stable identity | Mutable display or locator fields |
| --- | --- | --- |
| Project | `projectId`, an opaque UUID | name, goals, areas, repository slug, paths |
| Workspace | opaque `workspaceId`, scoped to a Host | cwd, branch, host name |
| TaskWorkspace | opaque `taskWorkspaceId` | title, tags, worktree path |
| WorkItem | `(projectId, trackerInstanceId, nativeRef)` | title, file name, body, labels |
| KR | `(projectId, krId)` in an OKR document | title, target, current value, evidence |
| Run | `run_<uuid>` | host/provider/session/branch/status |
| Artifact | `artifact_<uuid>` | locator, digest, type, preview state |
| Artifact version | `(projectId, artifactId, artifactVersionId)`; version ID is `artifact-version_<uuid>` | locator snapshot and preview state |
| Conversation | ADR 0002 versioned tuple identity | title, cwd, provider-native project |

`WorkItem.ref` is a tracker-owned reference:

- Markdown uses `MD-###`, for example `MD-001`.
- GitHub uses `#N`, for example `#248`.
- The reference is immutable for the lifetime of that tracked item.
- Renaming a Markdown file, changing a title, or moving a repository does not
  mint a new reference.

`MD-001` and `#12` are only project-local keys. Two projects may both contain
`MD-001`, and two GitHub repositories may both contain `#12`. A lookup that
receives a bare reference resolves it in the current project only. If the
current project is absent or ambiguous, the request fails with
`409 ambiguous_reference` instead of guessing.

`trackerInstanceId` makes the native reference unambiguous when operational
configuration changes:

```text
markdown
github:<owner>/<repo>
```

- The Project has at most one active Markdown tracker instance. Its
  `definitionWorkspaceId` selects the document source; `mdRoot` remains a
  locator, not part of the tracker instance identity.
- The GitHub repository slug is part of the instance identity. Switching
  `githubRepo` makes old references stale; it never remaps the same `#N` to the
  new repository without an explicit reconciliation preview.
- A WorkItem lookup is scoped by `projectId` and tracker instance before it
  resolves `nativeRef`.

### 3.2 Canonical cross-project reference

Use a versioned JSON tuple, matching the delimiter-safe identity approach in
ADR 0002:

```text
sovrel-ref:v1:["<projectId>","<entityKind>","<instanceOrScope>","<nativeId>"]
```

Examples:

```text
sovrel-ref:v1:["0f4f96a6-6b65-4b3a-9d6d-46c13af08b3e","work-item","markdown","MD-001"]
sovrel-ref:v1:["9a2c10d4-0a7e-4f5d-9d1e-d3e02ce1f734","work-item","github:piqiuni/ai-agent-workspace","#12"]
sovrel-ref:v1:["9a2c10d4-0a7e-4f5d-9d1e-d3e02ce1f734","kr","okr:2027-Q1","KR-01"]
sovrel-ref:v1:["9a2c10d4-0a7e-4f5d-9d1e-d3e02ce1f734","run","execution","run_019d0001"]
sovrel-ref:v1:["9a2c10d4-0a7e-4f5d-9d1e-d3e02ce1f734","artifact","artifact","artifact_019d0001"]
sovrel-ref:v1:["9a2c10d4-0a7e-4f5d-9d1e-d3e02ce1f734","artifact-version","artifact_019d0001","artifact-version_019d0002"]
```

The tuple must be parsed as JSON, not split on `:`. Markdown may display a
human-readable alias, but stored references preserve the tuple.

An acceptance-evidence record stores both the Artifact-level tuple and the
exact version tuple when it relies on a particular version. A digest is
evidence of content equality, not a replacement for `artifactVersionId`.

### 3.3 Reference direction

```text
Project(projectId)
  |-- Workspace*
  |-- WorkItem*                  tracker-owned content
  |     |-- KRRef*               project-qualified
  |     |-- Run*                 append-only execution history
  |     |-- AcceptanceEvidence*  references artifact versions and DoD indexes
  |     |-- GitHubIssueAlias?    promotion pointer, never a second body
  |-- Roadmap / Phase*
  |-- OKR / Objective / KR*
  |-- ArtifactIndex*
  |-- PluginGrant*               declared capabilities, project-scoped

Run(runId)
  |-- WorkItem identity
  |-- Host / Provider / Conversation / TaskWorkspace / branch
  |-- Artifact*

Artifact(artifactId, versionId)
  |-- WorkItem / Run / DoD evidence
  |-- external content locator and digest
```

References point from planning and evidence records toward the native content.
They do not copy that content into SQLite.

## 4. Field ownership

Each field below has exactly one writer. Other layers may expose a derived
projection, cache, or compatibility alias.

| Field or fact | Only writer | Derived readers |
| --- | --- | --- |
| Logical `projectId` | Hub `projects.id`; a `project.yaml` copy is an import/binding assertion | Project API, workspace groups |
| Project archive state and reason | Hub project metadata; interface `#249` | project index and navigation |
| Project name and semantic goals/areas/scope | `.sovrel/project.yaml` v2 | UI, reports, indexes |
| Legacy project display name | Hub project row when no v2 definition exists | Config read model |
| Project mode, GitHub repo or Project number, branch template, worktree root | SQLite operational config | Adapters and worktree launch |
| Legacy `mdRoot` and `roadmapPath` | SQLite only while `.sovrel/pm.json` v1 is the active mapping | Config compatibility projection |
| v2 issues directory and document paths | `.sovrel/project.yaml` | Index and bootstrap |
| WorkItem title, body, DoD, dependencies, labels | active tracker: Markdown card or GitHub Issue | Hub WorkItem projection |
| WorkItem lifecycle status | active tracker state and labels | board and task filters |
| WorkItem archive overlay | Hub lightweight WorkItem metadata; interface `#253`; never the tracker body | task filters and navigation |
| Active Markdown definition source | `definitionWorkspaceId` in SQLite operational config; interface `#249` | project.yaml and issue resolution |
| GitHub Projects board/sprint/target-date fields | GitHub Projects v2 | GitHub adapter projection |
| `githubIssue` promotion pointer | the Markdown card is written once by the promotion operation | GitHub alias lookup |
| KR definition, target, current value, unit, source | OKR Markdown document | OKR API projection |
| KR history evidence | timestamped OKR document entries or referenced evidence | history view |
| Run status and execution links | append-only Hub run metadata | task history |
| Conversation transcript | native Provider storage | read-only conversation UI |
| Artifact bytes or external object | original file, Diff, report, media, or URL | controlled preview |
| Artifact index and version digest | Hub artifact metadata | artifact search |
| Workspace and TaskWorkspace binding | Hub binding tables | Plan UI and Composer draft |
| Plugin authorization | Hub project plugin grant | extension registry |
| GitHub token or PAT | none; host `gh` login only | capability probe |

`mode`, `githubRepo`, `githubProjectNumber`, `branchTemplate`, and `worktreeRoot`
are operational configuration and have no editable copy in `project.yaml`.
`project.yaml.documentPaths` owns v2 document locations. The legacy
`ProjectPmConfig.mdRoot` and `roadmapPath` remain SQLite compatibility fields
only while the active source is `legacy-pm-v1` or `default`. A v2 file must not
repeat them under a second name.

`definitionWorkspaceId` is the explicit operational binding between a logical
Project and the one Workspace whose `documentPaths` define its Markdown
tracker. It is written only through the `#249` source-selection preview.

- Before that binding exists, a first-open may list candidate Workspaces but
  must not silently choose the first checkout or the first online Host.
- More than one candidate with `project.yaml` returns
  `409 config_source_ambiguous` when a write or resolution needs one source.
- The same Project ID plus `markdown` tracker instance always resolves against
  the bound Workspace, never against whichever checkout happened to be loaded.
- If the bound Workspace or Host is offline, cached reads are marked stale;
  writes return `503 host_offline` and do not fall back to another checkout.
- Identical content digests do not replace the explicit binding. They may make
  migration safer, but they do not define identity.

### 4.1 Project definition migration

There are three project-definition sources:

| Source | Meaning | Write behavior |
| --- | --- | --- |
| `project-v2` | `.sovrel/project.yaml` with `schemaVersion: 2` | semantic fields are read from YAML; edits use a fenced document write |
| `legacy-pm-v1` | `.sovrel/pm.json` with `schemaVersion: 1` | read-only compatibility mapping; opening it performs no write |
| `default` | neither file exists | derived defaults; opening performs no write |

If both `project.yaml` and `pm.json` exist:

1. `project.yaml` is the semantic source.
2. `pm.json` is read only to recover legacy paths that v2 does not declare.
3. A conflicting path or Project ID is returned as `409 config_source_conflict`.
4. No file is rewritten until the user chooses a source in a diff preview.

`project.yaml.projectId` never mints a second Hub Project during an ordinary
read. Import may materialize that UUID only through a separate explicit
preview. If the file UUID differs from the bound Hub Project, the adapter fails
closed and preserves both values for review.

### 4.2 Markdown and GitHub work items

- In `markdown` mode, `.sovrel/issues/*.md` owns the WorkItem.
- In `github` mode, the GitHub Issue owns the WorkItem.
- Switching mode is not a bidirectional sync.
- Markdown to GitHub promotion creates a remote issue and writes only the local
  `githubIssue` pointer.
- A promoted local card remains the source when mode is `markdown`.
- A remote issue remains the source when mode is `github`.
- Missing, transferred, or permission-denied remote issues become invalid
  aliases. They are never recreated or renumbered automatically.
- GitHub Projects board fields do not rewrite Issue title, body, DoD, or
  acceptance history.

## 5. State models

### 5.1 WorkItem lifecycle

The existing six states remain unchanged:

```text
backlog | ready | in_progress | review | blocked | done
```

`#250` adds two names as aliases outside that legacy sequence:

```text
inbox | cancelled
```

- `inbox` means captured but not yet classified. It is not a synonym for
  `backlog`.
- `cancelled` means intentionally not pursued. It is not a failed execution.
- Existing six-state samples must round-trip without reinterpretation.
- A value outside the supported set is preserved in the source and surfaced as
  a diagnostic. It must not be silently rewritten to `backlog`.
- `done` means the WorkItem lifecycle was closed. It does not imply human
  acceptance of every artifact.

The v2 WorkItem type vocabulary preserves the original five values and adds
one generic value:

```text
epic | feature | bug | chore | doc | task
```

The v2 optional field names are frozen for implementation:

| Field | Semantics |
| --- | --- |
| `milestoneRef` | phase or milestone reference, `null` when unscheduled |
| `keyResultRefs` | canonical KR references, empty when unrelated |
| `startDate` | ISO-8601 calendar date or instant, `null` when unknown |
| `dueDate` | ISO-8601 calendar date or instant, `null` when unknown |
| `estimateMinutes` | non-negative integer minutes, `null` when unknown |
| `labels` | string array; additive and tracker-owned |

An omitted patch field leaves the current value unchanged. An explicit `null`
clears a nullable field. Empty arrays clear collection fields. Invalid dates,
cycles, negative estimates, and unknown KR references fail validation before
write.

### 5.2 Execution lifecycle

Execution state is separate from WorkItem state:

```text
waiting_approval | queued | running | blocked |
disconnected | outcome_unknown | failed | completed
```

- A Run belongs to one WorkItem but does not directly mutate it.
- `completed` means execution ended. It does not mean the WorkItem is `done`.
- `outcome_unknown` and `disconnected` require reconciliation, never replay.
- Multiple Runs for one WorkItem are normal. A later Run never overwrites the
  prior Run's immutable history.

### 5.3 KR measurement

KR state is independent:

```text
unmeasured | measured | invalid
```

- Completing linked tasks does not mark a KR as measured.
- Missing current values, zero denominators, or incompatible units return
  `invalid` plus diagnostics.
- Historical values retain their timestamp and source.

### 5.4 Acceptance

Acceptance evidence is append-oriented:

```text
pending | accepted | rejected | revoked
```

Only a human-confirmed record changes acceptance. Agent output and Run
completion can propose evidence but cannot accept work.

## 6. Versioning and lossless compatibility

### 6.1 Versions

| Artifact | v1 | v2 |
| --- | --- | --- |
| Bootstrap mapping | `.sovrel/pm.json`, numeric `schemaVersion: 1` | `.sovrel/project.yaml`, numeric `schemaVersion: 2` |
| Markdown card | YAML frontmatter without a schema field | optional `schemaVersion: 2` in frontmatter |
| Project definition | name/config in SQLite plus `pm.json` paths | portable semantic definition in `project.yaml` |
| WorkItem extension | original six statuses and five types | additive statuses, dates, estimates, KR links, generic task |

The original bootstrap and task files remain supported. A v2 parser must not
require conversion before reading a v1 project.

### 6.2 Lossless edits

Updating a Markdown card is a targeted edit, not a full semantic rewrite:

- preserve unknown frontmatter keys and values;
- preserve comments and multi-line YAML outside the changed key;
- preserve BOM, CRLF versus LF, trailing-newline state, and unrelated bytes;
- preserve the body and all receipts outside the requested DoD checkbox or
  append region;
- write atomically only after a source preflight;
- return `409 revision_conflict` if the expected content version or digest no
  longer matches;
- return both the attempted patch and current content for manual comparison.

`#250` owns the Markdown edit implementation. `#252` owns continuous source and
index observation. Neither may silently normalize the whole file.

### 6.3 Upgrade sequence

An explicit upgrade follows:

1. preview: list source, target, exact paths, schema changes, conflicts, and
   bytes to create or modify;
2. confirm: require a user-confirmed operation and re-read the current source;
3. write: create the v2 file without deleting the v1 source;
4. validate: reopen in read-only mode and compare parsed identities and fields;
5. decision: keep both sources with an explicit active source, or remove the
   legacy source manually after validation.

There is no batch migration in `#248`.

### 6.4 Rollback

- Rollback may remove files created by the same previewed operation.
- Rollback may restore content from a captured pre-write digest or user backup.
- Rollback must never overwrite a file that existed before the operation
  unless its current digest still matches the operation receipt.
- A conflicting or unknown rollback is reported and left for manual recovery.
- A failed promotion does not invalidate the local card. The `githubIssue`
  mapping and remote numbers remain inspectable.

## 7. Delete, archive, offline, and stale data

### 7.1 Project

- Normal UI retirement is archive, not destructive delete.
- Archive hides a project from active planning but preserves its ID, docs,
  bindings, Run history, and artifact references.
- Hard delete requires an explicit preview of what will be removed.
- Deleting the Sovrel project association must not delete Markdown cards,
  GitHub Issues, worktrees, transcripts, or user documents.
- If historical Runs or Artifacts exist, default hard delete is blocked until
  the user explicitly chooses a retain or purge policy.

### 7.2 WorkItem

- `cancelled` is a lifecycle state and does not archive the card.
- Archive hides the item from active queues while retaining the source record.
- Closing a GitHub Issue is not a local file deletion.
- Removing a Markdown card leaves historical references invalid; the index
  reports the missing source instead of deleting Run or Artifact history.

### 7.3 Offline and stale reads

- A verified cached projection may be shown with `freshness: stale` and its
  sampling time.
- Offline Host mutations return `host_offline` and keep the draft.
- Reconnect refreshes reads only. It does not replay a failed or unknown write.
- A document deleted or replaced externally invalidates its index entry.
- A dirty editor keeps its local draft and offers compare or reload.

### 7.4 Promoted references

The following states are distinct and visible:

```text
unpromoted | valid | remote_missing | permission_denied |
remote_repurposed | unknown
```

- `#N` alone is not globally unique.
- Reconciliation uses Project ID plus repository identity plus issue number.
- A missing remote issue is not recreated under the same number.
- A moved or transferred issue is never guessed from its title.

## 8. API error contract

New PM response codes use the repository-wide error vocabulary from
`docs/API.md`; operation-specific codes remain stable and machine-readable.

| HTTP | code | When |
| --- | --- | --- |
| 400 | `validation_failed` | invalid enum, date, estimate, title, or payload |
| 400 | `unsupported_schema_version` | source schema cannot be written safely |
| 401 | `unauthenticated` | missing or expired owner session |
| 403 | `forbidden` | user does not own the Project or resource |
| 403 | `path_forbidden` | `fsFence`, traversal, symlink escape, or unverified root |
| 404 | `project_not_found` | logical Project is absent |
| 404 | `work_item_not_found` | native reference is absent in this project |
| 404 | `document_not_found` | controlled PM document is absent |
| 409 | `config_source_conflict` | v2 and legacy sources disagree |
| 409 | `config_source_ambiguous` | multiple unbound Workspaces could own the Markdown definition |
| 409 | `revision_conflict` | expected content version or digest is stale |
| 409 | `ambiguous_reference` | bare reference lacks a unique project scope |
| 409 | `dependency_cycle` | WorkItem dependency graph is cyclic |
| 409 | `operation_outcome_unknown` | a prior write may or may not have happened |
| 429 | `rate_limited` | host, GitHub, or local operation budget exceeded |
| 502 | `upstream_failed` | `gh` or another external adapter failed |
| 503 | `tracker_unavailable` | the selected tracker cannot currently serve reads or writes |
| 503 | `host_offline` | the Host needed for file or execution access is offline |
| 500 | `internal_error` | unclassified failure with no proven write outcome |

`409 conflict` remains the generic fallback where a more specific code has not
yet been implemented. `operation_outcome_unknown` must never be converted into
an automatic retry.

The existing `/api/projects/:id/pm/*` routes return the nested v1 envelope:

```json
{"error":{"code":"validation_failed","message":"..."}}
```

The repository-wide envelope is:

```json
{"error":"...","code":"validation_failed","operationId":"...","details":{}}
```

During the compatibility window, clients must derive the code from
`body.code ?? body.error.code`. New v2 endpoints use the repository-wide
envelope. Removing the nested v1 envelope requires a separate deprecation
issue. `#249` owns the project-definition error details; `#250` owns revision
conflicts; `#253` owns Run errors; `#260` owns GitHub reconciliation errors.

## 9. Samples

### 9.1 Lightweight project without Git

The project directory may be any verified local Workspace root. Git is not
required. It has one Markdown task and no OKR or Artifact.

```yaml
schemaVersion: 2
projectId: "0f4f96a6-6b65-4b3a-9d6d-46c13af08b3e"
name: "Field Notes"
areas: []
goals:
  - "Keep a portable project log"
scope: "Local notes and follow-up tasks"
documentPaths:
  project: "docs/PROJECT.md"
  roadmap: "docs/roadmap.md"
  issues: ".sovrel/issues"
  okr: "docs/okr"
  reviews: "docs/reviews"
```

```markdown
---
id: MD-001
title: Collect the first field note
type: feature
phase: M1
status: ready
priority: p2
ownerFiles: []
dependsOn: []
parentRef: null
githubIssue: null
labels:
  - notes
---

## Goal

Write one bounded note and link its source.

## Acceptance Criteria (DoD)

- [ ] The note exists in the project.
- [ ] The source is recorded.
```

Expected behavior:

- initial open is read-only and creates no `.sovrel/` file;
- `mode` is an operational SQLite setting and is intentionally absent from
  `project.yaml`;
- `MD-001` resolves inside this Project only;
- `status: ready` starts no Agent and creates no Run;
- GitHub capability is not required;
- a same-named `MD-001` in another project is a different WorkItem.

### 9.2 Cross-project OKR

Project A and Project B each have their own `MD-001`. Their Project IDs are
different, so a cross-project reference remains unambiguous.

```yaml
schemaVersion: 2
projectId: "9a2c10d4-0a7e-4f5d-9d1e-d3e02ce1f734"
name: "Research Program"
areas:
  - name: "retrieval"
    owner: "research"
goals:
  - id: "OBJ-2027-Q1-01"
    title: "Validate the retrieval pipeline"
documentPaths:
  project: "docs/PROJECT.md"
  roadmap: "docs/roadmap.md"
  issues: ".sovrel/issues"
  okr: "docs/okr"
  reviews: "docs/reviews"
```

```markdown
# 2027 Q1 OKR

## OBJ-2027-Q1-01 Validate the retrieval pipeline

- KR-01 Raise top-five relevance from 60% to 80%.
  - baseline: 60
  - target: 80
  - current: null
  - unit: percent
  - source: evaluation/run-12
  - dependsOn:
    - 'sovrel-ref:v1:["0f4f96a6-6b65-4b3a-9d6d-46c13af08b3e","work-item","markdown","MD-001"]'
    - 'sovrel-ref:v1:["9a2c10d4-0a7e-4f5d-9d1e-d3e02ce1f734","work-item","markdown","MD-001"]'
```

Expected behavior:

- completing either project's `MD-001` does not mark `KR-01` measured;
- `current: null` remains `unmeasured`;
- both same-named task references resolve to different Project IDs;
- a KR may not substitute task completion rate for its own measurement.

### 9.3 Legacy six states

| Source status | Read result | Allowed automatic rewrite |
| --- | --- | --- |
| `backlog` | `backlog` | none |
| `ready` | `ready` | none |
| `in_progress` | `in_progress` | none |
| `review` | `review` | none |
| `blocked` | `blocked` | none |
| `done` | `done` | none |
| unknown string | diagnostic plus preserved source | none |

### 9.4 Offline and promoted reference

```text
Project: Field Notes
Project ID: 0f4f96a6-6b65-4b3a-9d6d-46c13af08b3e
WorkItem: MD-001
Source: valid Markdown card
GitHub alias: #73
Host: offline

Read: cached card, freshness=stale, sampledAt=2026-12-13T09:00:00Z
Write: host_offline, draft retained
Remote alias: not recreated
```

After reconnect, the user explicitly reloads. No pending write is replayed.

## 10. Manual compatibility walkthrough

| Scenario | Required result | Owner and interface boundary |
| --- | --- | --- |
| Open a v1 project with no `project.yaml` | readable defaults; zero file writes; source `legacy-pm-v1` or `default` | `#249`: config read model |
| Open a v2 project | parse exact `projectId` and paths; no duplicate config write | `#249`: `project.yaml` read |
| Two checkouts contain a v2 definition | no first-checkout guess; explicit `definitionWorkspaceId` or `config_source_ambiguous` | `#249`: active source selection |
| Same name and same `MD-001` in two projects | no collision; cross-project reference carries Project ID and tracker instance | `#250`: WorkItem identity |
| Project directory moved | Project ID remains stable; Workspace locator updates independently | `#249`: project identity |
| Edit a card with unknown keys and CRLF | unknown bytes and line endings preserved; only requested field changes | `#250`: lossless Markdown patch |
| Keep the editor open while the file changes externally | stale write rejected; attempted patch and current content available | `#252`: source revision and index |
| Host goes offline during an execution | Run becomes disconnected or unknown; WorkItem status unchanged | `#253`: Run history |
| Agent run ends with `completed` | WorkItem remains review or in_progress; acceptance remains pending | `#253`: execution lifecycle |
| Promote Markdown card to GitHub | local `githubIssue` pointer written; no second local body | `#260`: promotion reconciliation |
| Remote issue is deleted | local card remains readable; alias status is `remote_missing` | `#260`: GitHub alias status |
| Upgrade v1 to v2 | preview, confirmation, new-file write, validation, same Project ID | `#249`, `#251`: config and bootstrap |
| Roll back upgrade | only operation-created files removed; pre-existing docs unchanged | `#251`: bootstrap receipt |
| Archive Project | retain ID, docs, bindings, Runs, and Artifacts; remove it from active planning | `#249`: project archive metadata |
| Archive WorkItem | retain tracker source and Run history; hide it from active queues | `#253`: WorkItem archive overlay |
| Delete Sovrel Project | docs, issues, transcripts, and worktrees retained | `#249`, `#253`: project archive and history |

Every row must be covered by the owning follow-up issue's tests. This ADR only
freezes the expected result.

## 11. Follow-up ownership and dependency boundary

| Issue | Owned contract or implementation |
| --- | --- |
| `#249` PM02 | `definitionWorkspaceId`, `project.yaml`, Areas, document paths, project archive, initialization preview |
| `#250` PM04 | WorkItem v2 fields, additive states, validation, lossless Markdown edit, revision conflict |
| `#251` PM03 | project document and template bootstrap |
| `#252` PM05 | incremental document index and external-change detection |
| `#253` PM06 | Run identity, append-only WorkItem execution history, and WorkItem archive overlay |
| `#254` PM07 | conversation selection collection and inbox |
| `#255` PM08 | project overview, details, acceptance view |
| `#256` PM16 | migration and scale regression |
| `#257` PM09 | OKR document parser, KR measurement, history |
| `#258` OKRUI | cross-project objectives, cycles, and measurement views |
| `#259` PM10 | roadmap, phase, milestone references |
| `#260` PM12 | GitHub Projects field ownership and reconciliation |
| `#261` PM13 | weekly, monthly, and retrospective draft generation |
| `#262` PM11 | shared task filters, table, and my-work view |
| `#263` UI01 | workbench, project navigation, and responsive layout |
| `#264` UI02 | project split layout and layout restoration |
| `#265` UI03 | read-only timeline, calendar, and dependency graph |
| `#266` ART01 | Artifact identity, versions, evidence links |
| `#267` PM14 | Agent planning preview and confirmed execution |
| `#268` PM15 | project plugin extension points and permissions |
| `#269` EXT01 | project-scoped plugin management and declarative slots |
| `#270` CTX01 | project context, memory, and unified retrieval |
| `#271` AUTO01 | scheduled tasks, event triggers, and draft reviews |
| `#272` PLUG01 | research plugin proving personal-scenario removability |
| `#273` QA01 | cross-version and real-machine acceptance |

### 11.1 Parallel-write handoff

Shared PM types and route barrels are not an invitation for concurrent
rewrites:

1. `#248` completes alone and freezes this ADR.
2. The first safe parallel wave is `#250` plus `#268`, because their write
   sets do not overlap.
3. `#249` starts only after the WorkItem type owner has stabilized, or after
   the relevant modules are physically split. It must not edit
   `server/src/pm/types.ts` or `web/src/lib/api/types/pm.ts` concurrently with
   `#250`.
4. `#253` and `#266` share binding history; `#253` freezes Run identity first.
5. UI work adds page-local modules and minimal barrel wiring. Multiple UI
   worktrees must not rewrite the same `PlanView.tsx`, `PlanBoardTab.tsx`, or
   locale file.
6. `#268` owns plugin schema and its ADR. Later plugin issues consume that
   contract rather than editing it concurrently.

## 12. Non-goals

- No runtime code change or bulk migration in `#248`.
- No bidirectional automatic synchronization between Markdown and GitHub.
- No SQLite copy of task bodies, DoD text, OKR prose, artifact bytes, or GitHub
  credentials.
- No second project board or second task store.
- No automatic merge, publish, acceptance, status closure, or write replay.
- No team role templates or personal domain fields in the core model.
- No automatic `gh` authentication or token persistence.
- No path-based Project identity or guess from a directory name.

## 13. Consequences

- A project remains readable without GitHub and without Git.
- Markdown files remain the portable source for goals, roadmap, OKR, task cards,
  and reviews where selected.
- GitHub can own issue content and project scheduling without becoming a second
  local document store.
- Cross-project OKRs and same-named tasks remain unambiguous.
- Execution history can be rebuilt from stable references without copying
  transcripts.
- Later features have an explicit error, migration, and rollback vocabulary.
- Multi-Agent parallel waves have a concrete file-ownership sequence instead
  of an implicit "last writer wins" rule.

## 14. Machine-readable contract index

The following block is parsed by
`server/test/pm-upgrade-contract.test.ts` to verify issue coverage, vocabulary,
tracker-instance grammar, and the explicit writer map. The prose tables remain
the source for endpoint behavior.

```json pm-contract-v2
{
  "version": 2,
  "projectId": "opaque-uuid",
  "crossProjectRef": "sovrel-ref:v1",
  "legacySources": ["project-v2", "legacy-pm-v1", "default"],
  "legacyStatuses": ["backlog", "ready", "in_progress", "review", "blocked", "done"],
  "additiveStatuses": ["inbox", "cancelled"],
  "workItemTypes": ["epic", "feature", "bug", "chore", "doc", "task"],
  "trackerInstances": {
    "markdown": "markdown",
    "github": "github:<owner>/<repo>"
  },
  "artifactVersionId": "artifact-version_<uuid>",
  "artifactVersionRef": "sovrel-ref:v1:[\"<projectId>\",\"artifact-version\",\"<artifactId>\",\"<artifactVersionId>\"]",
  "executionStates": ["waiting_approval", "queued", "running", "blocked", "disconnected", "outcome_unknown", "failed", "completed"],
  "krStates": ["unmeasured", "measured", "invalid"],
  "acceptanceStates": ["pending", "accepted", "rejected", "revoked"],
  "fieldOwners": {
    "logicalProjectId": "hub-projects",
    "projectArchiveState": "hub-project-metadata",
    "projectSemantics": "project-yaml-v2",
    "operationalPmConfig": "sqlite",
    "activeMarkdownSource": "sqlite-definition-workspace",
    "workItemContent": "active-tracker",
    "workItemStatus": "active-tracker",
    "workItemArchiveOverlay": "hub-work-item-metadata",
    "githubProjectsFields": "github-projects-v2",
    "githubIssuePointer": "markdown-card-promotion",
    "krMeasurement": "okr-markdown",
    "runHistory": "hub-append-only-runs",
    "artifactContent": "external-source",
    "artifactIndex": "hub-artifact-metadata",
    "pluginAuthorization": "hub-project-grant",
    "gitHubCredentials": "host-gh-only"
  },
  "archiveInterfaces": {
    "project": "249",
    "workItem": "253"
  },
  "issueOwners": {
    "248": "contract",
    "249": "project-yaml",
    "250": "work-item-lossless-md",
    "251": "bootstrap-templates",
    "252": "document-index",
    "253": "run-history",
    "254": "inbox-collection",
    "255": "overview-details",
    "256": "migration-scale",
    "257": "okr-measurement",
    "258": "okr-ui",
    "259": "roadmap-milestones",
    "260": "github-reconciliation",
    "261": "review-drafts",
    "262": "task-views",
    "263": "workbench-navigation",
    "264": "split-layout",
    "265": "timeline-dependency",
    "266": "artifacts",
    "267": "agent-planning",
    "268": "plugin-contract",
    "269": "plugin-management",
    "270": "context-retrieval",
    "271": "automation",
    "272": "research-plugin",
    "273": "acceptance"
  }
}
```
