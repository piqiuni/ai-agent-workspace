# Mobile Inbox

Issue #406 implements the mobile attention surface for approvals, user input,
failures, completions, and unknown outcomes. The screen reads only validated
Gateway projections through `InboxController`; it never derives an approval result
from local UI state.

## Write boundary

- Every action includes a client-generated UUID `operationId`, the item ID, its expected
  revision, and an explicit allowed action.
- High-risk items require a separate confirmation provider. The current Expo shell
  uses a local alert confirmation; a native biometric provider can replace it
  without changing the controller or transport contract. Confirmation evidence is
  an opaque string and never replaces Gateway authorization.
- A confirmation or Gateway call reserves the local intent before awaiting, so
  refreshes and concurrent taps cannot unlock the item or dispatch it twice.
- After high-risk confirmation, the controller fetches a fresh authoritative
  snapshot and rechecks expiry, revision, allowed actions, and form fields before
  dispatch. If any check fails, no Gateway write is sent.
- `resolved`, `rejected`, and `expired` receipts are authoritative. Repeating a
  completed operation ID is idempotent; reusing it with different parameters is
  rejected without another dispatch.
- A conservative `outcome_unknown` guard is persisted before dispatch and survives
  refreshes or controller reconstruction through the injected recovery store.
  Refreshing cannot reopen the item; only an authoritative terminal snapshot can
  clear that guard. The Expo fixture uses an in-memory store, while a production
  client must inject encrypted durable storage scoped by Gateway and user.
- Terminal guard persistence is retried once. If it still fails, the accepted
  Gateway receipt is shown with an explicit local recovery warning and the older
  conservative guard remains fail closed. Unreadable or corrupt recovery storage
  opens the Inbox read-only instead of crashing the screen.
- A rejected receipt triggers an authoritative reload before actions are exposed
  again, so stale permission and form projections are not reused.
- Offline items are read-only. Dispatch failures and malformed receipts enter
  `outcome_unknown` after possible dispatch and are never automatically replayed.
- Action results contain only stable IDs and reason codes. Inbox titles, summaries,
  forms, confirmation evidence, and Gateway errors are not logged by this layer.

## User input

Forms accept only declared field IDs. Required text must be non-empty, string
inputs obey their declared maximum length, select values must match a Gateway
option, and required booleans must be affirmatively enabled. Extra fields are
rejected; multiline text permits line breaks and tabs but rejects other control
characters.

## Acceptance

`mobile/tests/inbox-controller.test.ts` covers authoritative load, expiry,
confirmation revalidation, refreshes during dispatch, duplicate and concurrent
submissions, offline behavior, form validation, deterministic rejection, durable
unknown locking, and sensitive result projection. `mobile/tests/inbox-view.test.ts`
covers filters and priority order; `mobile/tests/inbox-fixture.test.ts` keeps the
offline reconnect preview read-only.

The screen fixture validates UI states and receipts only. Transport authentication,
the real Gateway operation ledger, platform biometrics, and device acceptance are
covered by their own M13 issues and acceptance gates.
