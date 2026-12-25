# ADR 0045: Cross-Host Mentions and Recap Boundary

- Status: Accepted (implemented on `feat/issue-569-recap`)
- Date: 2026-12-25
- Issues: #569 (#570–#577)
- Decision owner: user

## Context

Users working across multiple hosts and providers in Sovrel (Codex, Claude Code,
AGY across local/SSH/ACP/Agent backends, Paseo local mirrors, and Direct Models)
faced two closely related gaps:

1. **Fragmented cross-host / cross-provider `@` citations**: Session discovery
   and transcript reads lived in separate provider paths with inconsistent
   ownership checks and redaction, in-memory citation state did not survive
   restarts cleanly, and `@` citations could not aggregate across a host, date
   window, or saved summary.
2. **No personal cross-host Recap workbench**: Project-scoped `Plan -> Reviews`
   tracks repository plans and review checklists inside a single project, not
   time-windowed daily, weekly, monthly, and yearly engineering recaps across
   every host, direct model chat, and meeting transcript belonging to a user.

Because both features read transcripts across trust boundaries and inject text
into outbound agent prompts or local Markdown files, they share one unified
read-only, redacted, user-isolated boundary aligned with ADR 0018, ADR 0022,
ADR 0040, ADR 0042, and ADR 0043.

## Decision

### 1. Unified Cross-Host Read-Only Transcript Reader and Redaction Boundary (`#570`)

Sovrel consolidates read-only session listing and transcript reads behind
`server/src/sessions/transcriptReader.ts`,
`transcriptReaderAdapters.ts`, and `transcriptReaderTypes.ts`:

- **Five normalized source providers**: `codex` (`codex-rpc`, `codex-cache`),
  `claude-code` (`claude-transcript`, with pending ownership checks), `agy`
  (`agy-agent`, `agy-acp`, `agy-local`, `agy-ssh`), `paseo` (`paseo-local`
  mirrors), and `direct-model` (`direct-model-sqlite`).
- **Fail-closed gating**: Respects host enablement (`host_disabled`),
  per-provider enablement (`provider_disabled`), host reachability
  (`host_offline`), and explicit `userId` ownership before returning metadata or
  turns.
- **Shared secret and path redaction (`server/src/sessions/redaction.ts`)**:
  Aligned with ADR 0042/0043, `redactSensitiveText` scrubs private-key blocks,
  embedded URL credentials, sensitive query parameters, `Bearer`/`Basic` auth
  headers, JWTs, common API/token prefixes (`svm_`, `sk-`/`pk-`/`rk-`, `gh*_`,
  `xox*-`, `AKIA`, `glpat-`, `AIza`), `Cookie`/`Set-Cookie` headers, secret
  key/value pairs, non-loopback private/link-local IPv4 literals, personal OS
  home directories (`<USER_HOME>`), and absolute paths.

### 2. Cross-Provider `@` Context v2 and SQLite-Persisted Snapshots (`#571`, `#575`)

- **Persisted snapshot store (`server/src/mentions/store.ts`)**: Citation
  snapshots are stored in `mention_citation_snapshots` with strict `user_id`
  ownership checks (`getOwned` / `listOwned`), bounded per-user retention
  (`MAX_MENTION_SNAPSHOTS_PER_USER = 200`), and 30-day TTL expiry.
- **Bounded read-only context envelope (`server/src/mentions/injectContext.ts`)**:
  Injected context is serialized inside
  `<conversation-context readonly="true">...</conversation-context>` with
  nested tag escaping (`[escaped-conversation-context-tag]`), redaction, and
  hard budgets (`MAX_CONTEXT_CITATIONS = 4`, `MAX_CONTEXT_CHARS = 16_000`,
  `AGY_AGENT_MAX_MESSAGE_CHARS = 19_500`). The same envelope works uniformly
  across Codex, Claude Code, AGY, and Direct Models without relying on
  provider-private attachment APIs.
- **Aggregate mentions and handoff (`server/src/mentions/aggregateResolver.ts`,
  `aggregateFormat.ts`)**: Extends Composer `@` mentions with aggregate
  references—`@host` / `@host:<id-or-name>`, `@today` / `@date:YYYY-MM-DD`, and
  `@recap:<period>`—capped at `MAX_AGGREGATE_CHARS = 12_000` (with bounded
  session, snippet, and meeting reads) plus one-click Recap-to-chat handoff from
  the Recap workbench (`RecapDiscussButton`).

### 3. Session Provenance and DST-Safe Time-Window Slicing (`#572`)

- **Provenance tracking (`server/src/sessions/provenance.ts`,
  `provenanceBackfill.ts`)**: Persists per-user provenance in
  `session_provenance` keyed by `(user_id, identity_key)` with `origin`
  (`sovrel | external | recap_self`) and `source_kind`
  (`cli | direct-model | delegation | schedule | side_chat | recap_self | external`),
  plus idempotent legacy backfill.
- **Explicit scope modes**: `sovrel_only` (default) offers verifiable
  inclusion checkboxes for Sovrel-originated CLI sessions, Direct Models, and
  meetings; `all_hosts` expands collection to external transcripts discovered
  across enabled hosts. Both modes exclude `recap_self` and `side_chat`
  sessions by default to prevent recursive self-summarization and scratchpad
  noise.
- **DST-safe slicing and partial host coverage (`server/src/recap/timeWindow.ts`,
  `collector.ts`, `collectorHelpers.ts`)**: Windows are computed using an
  explicit IANA `timeZone` and `cutoverHour` rather than fixed 24-hour offsets.
  Turns are sliced at turn-level timestamps; turns missing exact timestamps fall
  back cleanly and are flagged with `timestampApproximate`. Every host reports
  explicit coverage status (`collected | offline | error | excluded`).

### 4. Read-Only Two-Stage Map-Reduce Execution, Caching, and Durable Scheduling (`#573`, `#574`, `#577`)

- **Two-stage map-reduce with micro-summary cache (`server/src/recap/store.ts`,
  `service.ts`)**: Per-session micro-summaries are cached in
  `recap_micro_summaries` keyed by `(user_id, identity_key, period_key)` and
  invalidated by `last_turn_digest`, reducing synthesis cost on re-runs and
  backfills. Document state, revision history, and run telemetry persist in
  `recap_settings`, `recap_documents`, `recap_revisions`, and `recap_runs`.
- **Default `cli-agent` executor (`server/src/recap/executor.ts`)**: Runs with
  `permission: "readonly"`, marks its own session via `markRecapSelfSession` so
  it is excluded from future collections, and mints a short-lived scoped
  read-only MCP token (`hosts:read`, `sessions:read`) that is always revoked in
  a `finally` block. Timeouts or disconnects after dispatch record outcome
  `unknown` rather than retrying blindly.
- **Optional `direct-model` executor (`server/src/recap/directModelExecutor.ts`,
  `directModelConfig.ts`)**: Reuses ADR 0040's Model Gateway endpoints and
  protocol adapters (with vault-backed resolution and redacted usage telemetry)
  so users can run micro-summarization and synthesis directly without spawning a
  CLI agent.
- **Durable scheduling and recovery (`server/src/recap/scheduler.ts`,
  `scheduleStore.ts`, `rollupSchedule.ts`)**: Stores daily/weekdays plus
  weekly/monthly/yearly schedules in `recap_schedules` and atomic per-period
  execution claims in `recap_schedule_claims` keyed by
  `(user_id, period_kind, period_key)`. Missed daily runs coalesce across at
  most `MAX_CATCH_UP_DAYS = 7`. On Gateway startup, interrupted `running`
  claims transition to `unknown` per ADR 0022 without automatic replay.
- **Incremental offline-host backfill (`server/src/recap/backfill.ts`)**:
  Identifies prior `partial` documents whose `offline` or `error` hosts have
  recovered, re-collects and caches newly available sessions, and writes a new
  revision while preserving personal notes.

### 5. Managed-Region Markdown, Local Mirroring, and Hierarchical Rollups (`#573`, `#576`, `#577`)

- **Managed-region Markdown (`server/src/recap/markdown.ts`)**: Documents
  combine YAML frontmatter with an auto-generated block delimited by
  `<!-- sovrel:recap:generated:start -->` and
  `<!-- sovrel:recap:generated:end -->`. User notes outside those markers are
  preserved across regeneration and backfill, and embedded markers in untrusted
  source text are stripped. Malformed or missing markers trigger an explicit
  `marker_conflict` status so user-edited files are never overwritten.
- **Contained local directory mirror (`server/src/recap/mirror.ts`,
  `mirrorStore.ts`, `mirrorRoutes.ts`)**: Per-user mirror configuration lives in
  `recap_mirror_settings`. Mirror roots and subdirectories enforce ADR 0018
  containment checks (canonical `realpath`, symlink-escape rejection,
  filesystem-root and restricted OS directory rejection, and traversal blocking)
  and atomic writes (`wx` temp file + rename) to deterministic paths:
  `daily/YYYY/YYYY-MM-DD.md`, `weekly/YYYY-Www.md`, `monthly/YYYY-MM.md`, and
  `yearly/YYYY.md`.
- **Hierarchical pyramid rollups (`server/src/recap/rollup.ts`,
  `rollupCoverage.ts`, `rollupPeriods.ts`)**: Aggregates
  `Daily -> Weekly -> Monthly -> Yearly` recaps with explicit missing-child
  strategies (`disclose_gaps` or `backfill_first`). Period math handles
  ISO-8601 cross-year weeks (52 or 53 weeks via Dec 28) and leap-year-aware
  Gregorian months. Existing SQLite databases widen `period_kind` `CHECK`
  constraints to include `'yearly'` via atomic table rebuild
  (`rebuildTableWithUpdatedCheck`) while preserving existing rows and indexes.

## Consequences

### Benefits

- All cross-host citations, aggregate mentions, and Recap generations share one
  read-only, redacted, user-isolated transcript boundary.
- Provider differences are absorbed at the Gateway envelope layer, keeping
  Codex, Claude Code, AGY, and Direct Models consistent.
- Durable SQLite claims, `running -> unknown` recovery, `recap_self` marking,
  scoped MCP token revocation, and `marker_conflict` guards prevent runaway
  re-runs, privilege escalation, and silent loss of user notes.
- Recap runs and rollups stay cleanly separated from project-scoped
  `Plan -> Reviews` workflows.

### Explicit Non-Goals

- Recap is not a replacement for project-scoped `Plan -> Reviews` or task
  tracking.
- Neither `@` citations nor Recap executors may mutate source conversations,
  bypass host/provider disablement, or download external binaries.
- Interrupted `unknown` runs are never auto-replayed; users trigger reruns or
  backfills explicitly.
- Local mirroring does not force-overwrite conflicting files or mirror to remote
  destinations.

### Follow-Ups

- Wire out-of-band authentication transport for live CLI agent MCP tokens (only
  the token prefix and scopes are currently placed in the prompt hint, keeping
  the raw secret out of transcripts).
- Add a mobile companion Recap view aligned with ADR 0037/0038.
- Run periodic live smoke checks across SSH/ACP hosts, Direct Model endpoints,
  and local Obsidian/Markdown mirror folders without relaxing the read-only or
  containment boundaries.
