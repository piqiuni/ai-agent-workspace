# Mobile Inbox

Issue #406 implements the mobile attention surface for approvals, user input,
failures, completions, and unknown outcomes. The screen reads only validated
Gateway projections through `InboxController`; it never derives an approval result
from local UI state.

## Write boundary

- Every action includes a client-generated `operationId`, the item ID, its expected
  revision, and an explicit allowed action.
- High-risk items require a separate confirmation provider. The current Expo shell
  uses a local alert confirmation; a native biometric provider can replace it
  without changing the controller or transport contract. Confirmation evidence is
  an opaque string and never replaces Gateway authorization.
- A confirmation or Gateway call reserves the local intent before awaiting, so
  concurrent taps cannot dispatch the same item twice.
- `resolved`, `rejected`, and `expired` receipts are authoritative. Repeating a
  completed operation ID is idempotent; reusing it with different parameters is
  rejected without another dispatch.
- Offline items are read-only. Dispatch failures and malformed receipts enter
  `outcome_unknown` after possible dispatch and are never automatically replayed.
- Action results contain only stable IDs and reason codes. Inbox titles, summaries,
  forms, confirmation evidence, and Gateway errors are not logged by this layer.

## User input

Forms accept only declared field IDs. Required text must be non-empty, string
inputs obey their declared maximum length, select values must match a Gateway
option, and required booleans must be affirmatively enabled. Extra fields and
control characters are rejected.

## Acceptance

`mobile/tests/inbox-controller.test.ts` covers authoritative load, expiry,
confirmation, duplicate and concurrent submissions, offline behavior, form
validation, deterministic rejection, unknown outcomes, and sensitive result
projection. `mobile/tests/inbox-view.test.ts` covers filters and priority order.

The screen fixture validates UI states and receipts only. Transport authentication,
the real Gateway operation ledger, platform biometrics, and device acceptance are
covered by their own M13 issues and acceptance gates.
