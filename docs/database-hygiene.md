# Database Hygiene & Anti-Bloat Guardrails

`hub.db` stores structured state, indexes, idempotency ledgers, and aggregated usage snapshots.

## Incremental Auto-Vacuum

- **New databases** enable `PRAGMA auto_vacuum = INCREMENTAL` (`2`) before schema creation.
- **Legacy databases** (`auto_vacuum = NONE / 0`) migrate once during the exclusive startup window (before HTTP listen and background timers) via `ensureIncrementalAutoVacuum`:
  - Skips safely when `SOVREL_SKIP_DB_VACUUM_MIGRATION=1`, when a transaction is active, or when free disk space is below `max(2 × dbBytes, 64 MiB)`.
  - Failures (such as `SQLITE_BUSY`) emit redacted diagnostic codes only (`[db] {...}`) and leave the database untouched.
- **Periodic bounded reclamation** runs on the 15-minute maintenance timer via `PRAGMA incremental_vacuum(512)` whenever `freelist_count >= 512` or `freelist_count >= 128` with `freelist_count / page_count >= 0.25`.
- **Admin diagnostics**: `GET /api/diagnostics/memory` (`requireAdmin`) exposes integer-only `db` metrics (`autoVacuumMode`, `pageSize`, `pageCount`, `freelistCount`, `freelistBytes`, `dbBytes`, `walBytes`).

## Anti-Bloat Persistence Rules

1. **No per-token or per-delta SQLite writes**: streaming output stays in bounded memory buffers; only turn/terminal summaries and aggregated usage rows are persisted.
2. **Bounded JSON/text columns**: stored summaries, event payloads, and reports must enforce explicit size caps and retention limits.
3. **Operational table retention** (`pruneBoundedOperationalTables`, hourly on the maintenance timer):
   - `scheduled_task_runs`: non-running rows older than 90 days beyond the newest 500 per schedule.
   - `pm_run_events`: rows older than 90 days beyond the newest 2,000.
   - `provider_quota_snapshots`: rows older than 30 days beyond the newest 500.
4. **Protected tables (never pruned by maintenance)**:
   - `mobile_device_audit` (protected by `BEFORE DELETE` append-only trigger).
   - `operations` / `task_operations` (governed by their own idempotency retention policy).
   - `session_usage_ledger` (user historical usage ledger).
