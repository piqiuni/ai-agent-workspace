# Mobile Work And Session Stage

Issue `#404` adds the resumable session stage under
`mobile/src/features/session/` and rewires
`mobile/app/session/[sessionId].tsx` so session metadata and transcript data
come from gateway controllers rather than static `demoData`/`demoTranscripts`
imports. ADR 0037 and ADR 0038 remain authoritative for the single-focus
session stage, stream cursors, and recovery semantics.

## Source Boundary

`mobile/src/features/session/gatewaySource.ts` defines a narrow injected
consumer contract. The route uses `useMobileGatewaySource`, which requires an
injected `SessionGatewaySourceProvider`; without one it returns an explicit
`no-provider` error and never auto-selects fixtures or demo data. Demo fixtures
are available only through an explicit fixture source/provider supplied by a
caller. Feature controllers and components do not import connection,
authentication, Relay, E2EE, or low-level transport modules.

Every state record carries the identity tuple:

```text
{ mode: "fixture" | "real", gatewayId, connectionEpoch, capabilityDigest }
```

The tuple is serialized into `scopeKey`. Hooks fence state by that key and
session ID, so a changed connection, Gateway, capability digest, or session
never reuses another scope's snapshot. A `not-ready` source carries an explicit
reason. Transitional reasons (`initializing`, `connecting`, `authenticating`,
`reconnecting`, `pairing-pending`, `suspended`) render a loading/progress state
rather than an unknown error. Terminal/error reasons remain distinct
(`offline`, `revoked`, `auth-rejected`, `incompatible`, `unsupported`,
`permission-denied`, `no-provider`, or `unknown`), and none falls back to
fixture data.

`ReadyGatewaySource` exposes typed Work and session clients plus
`fixtureControls`. `fixtureControls` is forced off when
`identity.mode === "real"`. Real-ready sources also expose
`composerTransport` (negotiated JSON request plus optional binary upload send).
`#449` uses that transport to render the real Composer, while fixture-only
Inspector/artifact/terminal controls remain hidden in real mode.
`subscribeInvalidation` carries disconnect, switch, replacement, and revocation
events. Revocation clears cached state; disconnect keeps cached state visible
read-only while Composer writes remain disabled without an offline queue.

The connection slice's public `GatewaySource` is intended to be adapted into
this narrow consumer contract at the route boundary through
`mobile/src/features/session/connectGatewaySource.ts` (`adaptConnectGatewaySource`):
`demo` maps to the fixture source, `real-not-ready` maps by reason/error, and
`real-ready` maps
`connection.gatewayId`, `connectionEpoch`, and `capabilitySetDigest` into the
identity tuple with `fixtureControls: false`. Real Work snapshots use the
authoritative Gateway read models (`sessions.work.*`, `sessions.snapshot`,
`sessions.history`, and `sessions.follow`). Session follow uses the
`openStream` subscription, `ack(cursor)`, and `close()` methods. Invalidation
reasons map `revoked` and `auth-rejected` to cache clearing and other
disconnects/switches to cached read-only state. The route and feature modules do
not import connection or low-level transport implementations; binary upload is
forwarded only through the source's narrow transport contract. No-error
transitional #447 source states stay progress/loading instead of becoming
`unknown` errors.

## Controllers And Cursors

`WorkController` and `SessionController` use the full ADR stream cursor:

```text
{ streamId, epoch, seq }
```

All snapshots, fixtures, and stream events start at `seq >= 1`, and emitted
cursors validate against the mobile-contract `StreamCursor` contract.

Work snapshots use `{ streamId, epoch, seq, hosts, attention }`; session
snapshots use `{ sessionId, cursor, items, olderPageToken }`. Only a complete,
strictly validated snapshot is applied. Unknown fields, malformed rich blocks,
duplicate item IDs, unsafe IDs, oversized text/collections, and cross-session
snapshots fail closed without mutating the last confirmed state.

Subscription events use the `mobile-protocol-v1` `StreamEvent` envelope with
topic `session.transcript`. Deltas support `item.upsert` (with required
`beforeItemId` ordering metadata) and `item.remove`.
The controller applies a delta only when `streamId` and `epoch` match and
`seq === previous.seq + 1`. A duplicate cursor is ignored; a gap, epoch change,
stream change, malformed frame, or target mismatch keeps the previous snapshot
visible, leaves revision unchanged, enters `resyncing`, and closes/replaces the
subscription from a fresh snapshot.

Snapshot events may be paginated with `final: false`. Every page is validated
and buffered by `{ streamId, epoch }`; every subsequent page must advance
`seq` contiguously from the initial page (`seq === previous.seq + 1`). Duplicate
or gapped page cursors are rejected. The confirmed UI state changes atomically
only when the matching `final: true` page completes the snapshot, concatenating
all pages and committing the final page's cursor. A corrupt, duplicate,
out-of-order, or oversized later page discards the buffer and triggers resync
without exposing partial items or mutating revision.

`ack(cursor)` is called only after a validated complete snapshot or contiguous
delta is applied. The real mobile clients defer that ACK until the synchronous
controller callback returns, so the protocol stream runtime accepts the cursor
before transmitting the ACK. Buffered non-final snapshot pages are not acknowledged until
their `final: true` page completes and validates the snapshot. ACK is never
called for malformed, out-of-order, wrong-epoch, missing-target, or corrupt
snapshot-page frames. Work and session subscriptions require `ack`. Missing,
throwing, or rejected ACKs are caught and converted into one controlled resync
without an unhandled rejection.

## State Matrix

| Phase | Meaning | Visible data |
| --- | --- | --- |
| `loading` | Waiting for session metadata or first snapshot | Spinner; not empty |
| `ready` | Live transcript snapshot/subscription | Live items |
| `empty` | Authoritative successful empty transcript | Empty-transcript state |
| `offline` | Transport/subscription disconnect or cached failure | Last complete cache, read-only |
| `resyncing` | Controlled recovery after gap/epoch/invalid frame | Last confirmed cache + notice |
| `error` | Initial snapshot/validation failure | Error state; never empty |
| `revoked` | Authorization revoked | Cache cleared; explicit revoked state |

An empty result is shown only after a successful authoritative snapshot with
zero items. A failed snapshot, missing metadata, or disconnected empty cache is
kept in its distinct offline/error phase.

## Long Sessions And Rich Content

Session snapshots carry only the latest window (at most 200 validated items).
Earlier history is loaded through an opaque `olderPageToken`, never through the
live cursor. `loadOlder()` prepends deduplicated items without changing the
cursor and stops at the bounded 800-item retained window. History failures keep
the current transcript unchanged and display a clear notice.

`SessionTranscriptView` uses a virtualized `FlatList` with
`initialNumToRender=16`, `maxToRenderPerBatch=12`, `windowSize=5`, and
`maintainVisibleContentPosition` so incremental updates and backward paging do
not rewrite scroll position. A jump-to-latest control appears when the user
scrolls away from the tail.

Transcript items support:

- user, assistant, and system messages;
- reasoning summaries;
- collapsible tool calls (collapsed by default, local vertical scroll when
  expanded);
- rich text, code, diff, and opaque media-reference blocks;
- inline notices.

Code and diff blocks scroll horizontally inside their own containers, preventing
root-level horizontal overflow. Tool, reasoning, and diff output use local
bounded scrolling.

## Verification

Deterministic coverage lives in:

- `mobile/tests/work-controller.test.ts` and
  `mobile/tests/work-validation.test.ts`: Work snapshot/event validation,
  projection, gap/epoch resync, offline cache, caps, and long workspaces;
- `mobile/tests/work-resumable-contract.test.ts`: full cursor, identity,
  accepted-frame ACKs, stream mismatch, ACK failure, disconnect/revoke;
- `mobile/tests/session-controller.test.ts`: incremental projection, atomic
  gap/epoch/malformed rejection, ACK-only-accepted, offline cache, empty/error
  distinction, revocation, multi-page snapshot buffering, corrupt later-page
  rollback, and bounded long-session paging;
- `mobile/tests/session-validation.test.ts`: strict snapshot, history, delta,
  rich-block, and stream-event validation;
- `mobile/tests/session-fixture.test.ts`: fixture Gateway integration, source
  identity, demo/real separation, notices, and bilingual copy parity;
- `mobile/tests/connect-gateway-source-adapter.test.ts`: structural mapping
  from the connection slice's `demo`/`real-not-ready`/`real-ready` union,
  identity projection, composer transport passthrough, fixture-control lockout,
  and invalidation forwarding;
- `mobile/tests/session-stage-render.test.ts`: actual component rendering with
  React, collapsed/expanded tools, cached/empty/resync/revoked states, real-ready
  Composer wiring, read-only fallback, and virtualized long-session props.
- `mobile/tests/session-long-session-render.test.ts`: real `react-native-web`
  `FlatList` rendering over 400 items, proving only a bounded initial window is
  emitted while earlier history remains reachable.

Run from `mobile/`:

```powershell
npm run typecheck
npm test
npm run check:lines
npm run check:i18n
```

Real device keyboard, background lifecycle, accessibility readers, native
keystores, and live Provider sessions remain V4/V5 device acceptance work.
