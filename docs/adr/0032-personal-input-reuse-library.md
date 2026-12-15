# ADR 0032: Personal input reuse library

- Status: Proposed for #318; accepted only after merge
- Date: 2026-12-15
- Work package: `#318` under parent `#246`
- Related ADRs: [ADR 0024](0024-profile-v1-and-secret-bundle-v1-crypto.md),
  [ADR 0025](0025-local-plugin-manifest-and-collab-channel-boundary.md),
  [ADR 0027](0027-plugin-ecosystem-v2-contributions-and-local-lifecycle.md),
  [ADR 0029](0029-native-project-management-and-worktree-coupling.md)

## 1. Context

`composerDraft.ts` stores one bounded draft per Host/session. Declarative plugin
prompt templates are read-only contributions and cannot represent a user's own
recent or named text. Issue #246 asks for reusable inputs and, separately, for
named multi-Agent presets.

The draft store is not an authorization to retain prompt history. History has
different privacy, retention, and cross-account expectations. No existing ADR
defines those expectations, so this ADR freezes the contract for the input-only
slice before implementation.

## 2. Decision

### 2.1 Local, user-scoped storage

Personal input reuse uses schema `sovrel.input-reuse.v1` in
`desktopBridge.storage`, keyed by a sanitized user namespace. It is plain local
text storage. It is not encrypted, not a SecretBundle, not server persistence,
not a project file, and not synchronized.

An unknown or empty user identity disables reads and writes. Logging out or
switching users must not expose another namespace; in-memory UI state is
discarded with the surface. Storage corruption, quota failure, or a storage
exception must never block composing or sending.

### 2.2 Explicit capture only

Recent history is disabled by default. The user must explicitly enable it in the
input library. With history enabled, only an explicit send that completed
successfully may record the original plain text authored by the user.

Queued, failed, canceled, unknown, preview-only, template-insert-only, and
other non-delivery outcomes are not history. The library records plain text
only. Attachments, citations/snapshots, project selections, Provider settings,
authentication material, dispatch capability tokens, file paths, and secrets
must not be captured.

Selecting any recent or saved item only fills an editable draft. It never calls
a send endpoint.

### 2.3 Bounds and retention

The local model uses these bounds:

| Field | Bound |
| --- | --- |
| Recent inputs | 50 entries, 30 days |
| Saved named templates | 100 entries |
| Text per entry | 32,000 characters |
| Serialized state | 2 MiB UTF-8 |

Recent overflow evicts the oldest recent entry. Saved templates are never
silently evicted: a save that would exceed a saved-template or byte bound fails
with an explicit error and preserves the user's edited text.

Deduplication is by bounded text identity. Reusing an existing text updates its
timestamp instead of creating an unbounded duplicate history.

### 2.4 User controls

The library supports enable/disable history, search, recent selection, explicit
save with a name, favorite/pin ordering, edit, delete, and clearing recent
history. Disabling history stops future capture and removes recent entries;
saved templates remain until explicitly deleted.

The UI must not claim encryption, cross-device availability, or a security
boundary that local plain storage does not provide.

### 2.5 Boundaries

Plugin prompt templates remain declarative read-only contributions. The personal
library does not alter plugin schemas, execute plugin code, or write server/PM
data.

Named multi-Agent delegation presets are a separate slice. They require their
own server batch-plan contract and must still restore a review/draft before any
explicit execution. Team role templates remain excluded.

## 3. Validation

Deterministic tests cover disabled history, successful-only capture, upsert,
recent/saved bounds, 30-day expiry, title/text validation, unknown users,
namespace isolation, corrupt storage, byte limits, deletion, and explicit
draft-only selection. Browser validation covers Composer and Quick Compose at
desktop and 390 px in Chinese and English.
