# Mobile Inbox

Issue #406 introduces the mobile attention surface for approvals, user input,
failures, completions, and unknown outcomes. Issue #450 binds production
approval and user-input actions to the real Gateway protocol and operation
ledger. The screen reads only validated Gateway projections through
`InboxController`; it never derives an approval decision or terminal state from
local UI state alone.

## Real Gateway binding

Production Inbox routes use the root `GatewaySource` from `features/connect`:

- explicit `demo` mode uses `createFixtureInboxGateway`;
- `real-ready` uses `createRealInboxGatewayClient` and the negotiated mobile
  protocol methods;
- every `real-not-ready` reason uses a read-only unavailable client. It never
  falls back to demo or fixture data.

The Gateway advertises `core.inbox` only when a real `MobileInboxAuthority` is
wired. `createProductionMobileGatewayRuntime` constructs the authority over
existing Gateway pending-request snapshots, ACP permissions, indexed sessions,
and `MobileIdentityRepository` grants; the plain `createMobileGatewayRuntime`
remains fail closed unless a caller supplies an authority.

The capability exposes three version-1 methods:

| Method | Safety | Required grant | Behavior |
| --- | --- | --- | --- |
| `inbox.snapshot` | read | `approvals.read` | Returns bounded `{items, authoritative}` from real pending requests and ACP permissions |
| `inbox.decide` | operation | `approvals.decide` | Applies approve/deny to a Codex or ACP approval through the existing domain responders |
| `inbox.respond` | operation | `user_input.respond` | Validates and submits declared user-input fields through `validateUserInputResponse` / `nativeUserInputResult` |

The authority enforces the stored per-device resource grants in addition to the
protocol capability grant. Reads require an `approvals.read` grant on the
Gateway or on the item's conversation; writes require `approvals.decide` or
`user_input.respond` on that conversation. Items without a matching conversation
grant are shown read-only. Host state, ownership, and request existence are
always rechecked by the Gateway before dispatch.

`authoritative` is `false` when any enabled Host cannot be proven online, when a
source read is unavailable, or when the bounded snapshot had to drop items. The
client shows cached/live items as read-only in that state. Snapshot item IDs use
the same stable `attn:v1:` identity as Work attention, while revisions are
deterministic hashes of the redacted projection so a changed item cannot reuse
an old expected revision. Titles, host/workspace labels, and summaries are
bounded and pass `sanitizeProjectionText`; raw commands, absolute paths, URLs,
and credential assignments are not projected.

## Write boundary

- Every action includes a client-generated UUID `operationId`, the item ID, its
  expected revision, and an explicit allowed action. The Gateway routes both
  `inbox.decide` and `inbox.respond` through the existing durable
  `MobileOperationLedger`, so duplicate IDs with the same fingerprint return the
  original receipt without invoking the domain responder again.
- `completed` / `accepted` receipts become `resolved`; `rejected` triggers an
  authoritative reload; `outcome_unknown` and `in_progress` remain unknown.
  Reusing an operation ID with different parameters returns
  `operation_id_reused`; a new operation ID for an already consumed pending
  request is rejected without a second dispatch.
- The operation receipt exposes only stable IDs, state, and sanitized error
  codes. User-input answers and confirmation evidence are never echoed in the
  receipt. Local confirmation remains a phone-side gate and never replaces
  Gateway authorization.
- A confirmation or Gateway call reserves the local intent before awaiting, so
  refreshes and concurrent taps cannot unlock the item or dispatch it twice.
- After high-risk confirmation, the controller fetches a fresh authoritative
  snapshot and rechecks expiry, revision, allowed actions, and form fields before
  dispatch. If any check fails, no Gateway write is sent.
- A conservative `outcome_unknown` guard is persisted before dispatch and
  survives refreshes, navigation, and controller reconstruction. Production
  partitions use `expo-secure-store` through `secureRecoveryStore.ts`; the
  storage key is scoped by Gateway and device and contains only item IDs,
  operation IDs, revisions, and guard statuses. Unreadable or corrupt recovery
  storage opens the Inbox read-only instead of crashing the screen.
- Terminal guard persistence is retried once. If it still fails, the accepted
  Gateway receipt is shown with an explicit local recovery warning and the older
  conservative guard remains fail closed.
- Offline items are read-only. Dispatch failures and malformed receipts enter
  `outcome_unknown` after possible dispatch and are never automatically replayed.
- Action results contain only stable IDs and reason codes. Inbox titles,
  summaries, forms, confirmation evidence, submitted answers, and Gateway errors
  are not logged by this layer.

## User input

Gateway projections map confirm, select, multiselect, and text fields into
declared form fields. Select/multiselect options preserve separate opaque IDs
and display labels. Text inputs marked `secret` render with masked entry.

Forms accept only declared field IDs. Required text must be non-empty, string
inputs obey their declared maximum length, select/multiselect values must match
Gateway option IDs (without duplicate multiselect entries), and required
booleans must be affirmatively enabled. Extra fields are rejected; multiline
text permits line breaks and tabs but rejects other control characters. The
Gateway revalidates every answer against the live projected request before
dispatching.

## Acceptance

`mobile/tests/inbox-controller.test.ts` covers authoritative load, expiry,
confirmation revalidation, refreshes during dispatch, duplicate and concurrent
submissions, offline behavior, form validation, deterministic rejection, durable
unknown locking, and sensitive result projection. `mobile/tests/inbox-real-gateway.test.ts`
covers real-ready method binding, receipt mapping, durable secure recovery,
offline snapshots, object options/multiselect/secret fields, and the absence of
fixture fallback. `mobile/tests/inbox-view.test.ts` covers filters and priority
order; `mobile/tests/inbox-fixture.test.ts` keeps the explicit offline demo
preview read-only.

`server/test/mobile-inbox-authority.test.ts` and
`server/test/mobile-inbox-real-gateway.test.ts` cover production registration,
resource-scoped authorization, stale/expired/offline behavior, duplicate and
unknown operation idempotency across reconnect, redaction, and an in-process
mobile Inbox -> real mobile protocol -> production authority -> SQLite ledger
round trip using synthetic pending requests and isolated Host responders.

These automated tests validate deterministic V2 unit/contract behavior and an
in-process isolated mobile protocol composition with synthetic data. They do not
claim a live listener/device, physical biometric confirmation, SSH/Relay or
Provider execution, or installed-build acceptance; those remain separate V4/V5
acceptance work.
