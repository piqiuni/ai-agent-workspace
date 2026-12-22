# Mobile Session Composer

Issue `#405` adds the guarded session Composer under
`mobile/src/features/composer/` and wires it into `app/session/[sessionId].tsx`.
It follows ADR 0022, ADR 0037, and ADR 0038. The implementation is deterministic
and fixture-backed; the native picker, microphone, share sheet, and mobile
protocol binding remain explicit adapter boundaries.

## Controller Contract

`ComposerController` validates the Gateway snapshot and every receipt before
updating UI state. Snapshot and receipt objects use exact key checks, bounded
IDs, safe display text, and reject path-like labels or unexpected fields such
as secrets, URLs, or credentials. Display labels reject expanded path and URI
forms such as `/mnt`, `/home`, `/tmp`, `../`, `~/`, `data:`, and `mailto:`
without rejecting ordinary labels such as model names or permission names.

### Write states

| State | Meaning | Draft / attachments |
| --- | --- | --- |
| `submitting` / `awaiting_receipt` | One send or interrupt operation is in flight | Locked and preserved |
| `accepted` | Gateway accepted the operation; it is not task completion | Send clears on acceptance; interrupt keeps draft |
| `completed` | Domain call returned a known synchronous result | Send clears; interrupt projects idle |
| `rejected` | Gateway proved the operation had no effect | Kept; a later user action uses a new `operationId` |
| `canceled` | `cancelPending` confirmed cancellation before dispatch | Kept; a later user action uses a new `operationId` |
| `outcome_unknown` | Transport failure, rejected-with-uncertain error, or invalid/mismatched receipt | Kept and locked; all writes blocked for the controller |

Rules enforced by the controller:

1. A send uses a new UUID `operationId` per user intent, as required by
   `mobile-protocol-v1`. The draft text is sent verbatim; no `/` or `@`
   rewriting is performed.
2. The draft and attachments clear only after an `accepted` or `completed`
   send receipt. Rejections and failures never clear input.
3. `cancelPendingOperation()` calls `cancelPending` for the current operation
   only. `not_cancelable` leaves the original operation pending until its
   authoritative receipt settles. Dispatched writes are never treated as
   canceled by a generic cancel.
4. `interrupt` is a separate operation with its own ID and receipt. `accepted`
   means Windows accepted the interrupt request, not that the session has
   stopped; `refreshSession()` reads the next authoritative snapshot.
5. Any thrown send/interrupt/cancel transport error, receipt validation
   failure, or connection loss during an in-flight write produces
   `outcome_unknown`. `unknownOperationIds` blocks send, interrupt, attachment,
   voice, and draft mutation in that controller. Refresh and reconnect never
   replay it automatically.
6. Offline mode has no queue. Local draft edits stay in memory and are disabled
   for send/attachment/voice transport until the connection is ready; reconnect
   never auto-sends.
7. Operation IDs are allocated once and never reused, including after
   rejection, cancellation, or an unknown outcome. The shared generator uses
   platform cryptographic randomness (never `Math.random`) and validates the
   complete request shape against the mobile contract. Injected generators are
   accepted only when they return an unused UUID; invalid or colliding values
   fall back to the secure generator.
8. Snapshot loads carry monotonic generations and a mutation fence. A stale
   response cannot overwrite a newer refresh or an accepted send/interrupt
   receipt. A failed refresh while a write is pending preserves the last valid
   snapshot so its authoritative receipt still settles normally. The Refresh
   button is disabled and coalesced while a request is in flight.
9. When the connection becomes ready with no snapshot, the controller loads one
   automatically. Failed loads settle into `error` rather than leaving a
   spinner, and the UI exposes explicit Retry/Reconnect actions for error and
   offline states.
10. Losing ready transport while a write is in flight converts it to
    `outcome_unknown`; a late accepted receipt from a non-ready connection is
    never treated as success. Offline/loading/error transitions also abort
    active uploads so late responses cannot mark an attachment ready.

### Selectors

The compact selector row shows Provider, model, and permission. Provider is
owned by the session and shown read-only. Model and permission choices come
only from the snapshot, require `supported` capability, and preserve the draft
when changed. `unknown` is distinct from `unsupported` and reports an
unconfirmed capability while remaining fail-closed.

### Attachments and sharing

`ComposerPlatformAdapter` returns picked or system-shared items as opaque
`sourceToken` handles plus safe name/type/size metadata. Raw local paths never
enter controller state or a Gateway request.

Validation is fail-closed for count, kind, per-file size, filename path
separators, opaque tokens, MIME types, and exact upload receipt keys. Uploads
carry an opaque `uploadId`; only accepted `attachmentId` values are included
in `send`. Failed uploads stay visible as failed items, block send, keep the
draft, and are not retried automatically. Canceling an upload aborts its
signal and ignores any late response. Leaving the ready connection aborts
active uploads and marks them canceled/failed without retry. Sharing passes only
`attachmentId`, display name, and MIME type to the system share adapter.

### Voice

Voice is capability-gated and offline-disabled. The platform adapter owns mic
permission and records into an opaque `audioToken`. Stopping creates an
explicit transcription operation ID; the Gateway returns a strict
`completed | rejected | outcome_unknown` result. A completed transcript is
merged into the draft only and never auto-sends. Recording or transcription can
be canceled; the transcribing state labels its action as canceling
transcription, and late async results are ignored by a run counter. A platform
handle whose `cancel()` throws synchronously is caught so `cancelVoice`,
connection-loss cleanup, and `dispose` still complete. Duration and draft-length
limits, permission denial, malformed audio/transcript metadata, and transport
failures are surfaced with fixed local error codes. Manual drafts and voice
transcripts share one text rule: ordinary URLs and paths are allowed, while
secret-shaped material and unsupported control characters are rejected. No TTS,
streaming ASR, or always-on microphone behavior is included.

## Protocol Boundary

`ComposerGatewayClient` is the mobile adapter seam used by the controller:

```text
loadSnapshot(sessionId) -> validated ComposerSnapshot
send({ operationId, sessionId, text, attachmentIds, modelId, permissionId })
interrupt({ operationId, sessionId })
cancelPending({ operationId, sessionId, kind })
uploadAttachment({ uploadId, sessionId, attachment }, { signal })
transcribeVoice({ operationId, sessionId, audioToken, durationMs, sizeBytes })
```

Operation receipts contain `operationId`, terminal `state`, safe `errorCode`,
`safeToResendSameOperationId: false`, and optional opaque `resultRef`. Request
fingerprints, request IDs, and operation-ledger storage remain Gateway-owned
per ADR 0038.

## Keyboard and Safe Area

`ComposerKeyboardFrame` wraps the transcript and Composer with
`KeyboardAvoidingView`. `keyboardContract.ts` defines the tested contract:

- iOS `padding`, Android `height`, with `keyboardVerticalOffset: 8`
- bottom (`SafeAreaView` edge `bottom`) safe-area handling
- `keyboardShouldPersistTaps: "handled"`
- iOS `interactive` / Android `on-drag` keyboard dismissal
- input min height 44, max height 132, and 44+ touch targets
- geometry assertions for 568-915 pt portrait viewports with keyboards open
- compact, scrollable Composer layout for low-height/landscape viewports, with
  `resolveComposerGeometry` covering 667x375 and extreme-height cases

`ComposerPanel` uses the shared semantic theme tokens, supports dynamic font
scale, wraps context and notice rows instead of creating root horizontal
overflow, and exposes accessible labels for icon-only actions. Its root scroll
container and compact styles keep controls reachable when height is tight.
`clearsKeyboard` and `occluded` are mutually exclusive: a physically impossible
height reports `occluded: true` and `clearsKeyboard: false`, while feasible low
heights compact the Composer so it clears the keyboard safely. Inline notices
use `accessibilityRole="alert"` with a live region, and the interrupt
confirmation is a modal with `accessibilityViewIsModal` plus initial
accessibility focus on its heading.

## Verification

Run from `mobile/`:

```powershell
npm run typecheck
npm test
npm run check:lines
npm run check:i18n
npm run test:release
npx expo export --platform android --output-dir "$env:TEMP\sovrel-mobile-android"
npx expo export --platform ios --output-dir "$env:TEMP\sovrel-mobile-ios"
```

The Composer tests cover send, cancel, not-cancelable, interrupt, rejection,
outcome-unknown, refresh/load generations and coalescing, ready auto-recovery,
non-ready send isolation, offline no-queue behavior, attachment
limits/upload/share/cancel and connection-loss abort, operation-ID no-reuse
fallbacks, voice boundaries and draft-only transcription, shared URL/path/secret
draft rules, expanded label filtering, i18n parity, keyboard/safe-area geometry,
accessibility/static UI wiring, and the 800-line redline.

## Remaining Device Boundaries

- Native Expo modules for photo/file pickers, OS share intake/out, microphone
  recording, and permission dialogs are not bundled in this issue. The
  deterministic fixture adapters exercise controller/UI semantics only.
- Real Gateway transport wiring for `sessions.send`, `sessions.interrupt`,
  staged attachment upload, and voice transcription belongs to the native
  protocol integration. This change keeps the strict client seam and receipts
  ready for it.
- Persistent offline drafts/cache recovery belong to M13.21 (`#407`); this
  controller keeps draft input in memory only without creating a send queue or
  claiming device persistence.
- Real keyboard behavior, dynamic type layouts, screen readers, and Android
  IME edge-to-edge behavior require device acceptance under the mobile
  acceptance issues.
