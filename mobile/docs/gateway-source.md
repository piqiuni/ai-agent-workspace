# Gateway Data Source

`src/features/connect` exposes the only data-source seam consumed by mobile
features. Work and session screens must import `useGatewaySource` and the
public types from `src/features/connect`; they must not import connection
controllers, Relay dialers, E2EE adapters, or the low-level protocol client.

## Modes

`GatewaySource` is a discriminated union:

- `demo`: explicitly labelled simulation. It has no `request` or `openStream`
  method and uses `do-not-persist`. It is available only in an explicit
  development/demo build (`SOVREL_MOBILE_DEMO_PREVIEW=1`) after explicit user
  selection; an unpaired idle production app is `real-not-ready(no-gateway)`,
  and production resolves demo runtime aliases to fixture-free stubs.
- `real-not-ready(reason, error)`: a paired Gateway, pending pairing, metadata
  failure, validation failure, offline route, authorization rejection,
  incompatibility, or revocation. It never becomes `demo`, and exposes no data
  operations.
- `real-ready(connection)`: the authenticated, protocol-v1, capability-
  negotiated handle. Only this branch exposes `request`, `openStream`, and the
  optional validated binary send used by staged attachment upload.

The ready connection carries the trusted `gatewayId`, `deviceId`,
`connectionId`, `connectionEpoch`, `capabilitySetDigest`, protocol and Gateway
versions, route kind, and authentication time. Capability entries preserve
their revision and each method's name, revision, and `read | stream |
operation` safety. The Gateway derives an opaque authenticated `userScope`
from its Gateway/user binding and sends it in a backward-compatible
`sovrel.cache` Welcome extension (`v: 1`). A ready source uses
`trusted-read-only` cache scope `{ gatewayId, userScope, deviceId,
connectionEpoch }`; `OfflineScope.userId` is always this authenticated
`userScope`, never the device ID. Missing or invalid scope data degrades to
`do-not-persist`. The previous trusted partition remains readable across a
ready-to-offline/reconnecting transition, and is cleared on revocation,
Gateway/device switch, or userScope change. The old `gw:v1:preview` /
`preview-user` scope is removed from the root provider.

## Requests, Streams, and Errors

`real-ready.request` accepts a method, params, and optional UUID operation ID.
For methods declared with `operation` safety, the UUID is mandatory and is
checked before dispatch. A deterministic pre-dispatch rejection remains
`invalid-params`/`unsupported-capability`/permission/conflict; once a write may
have been dispatched, a lost connection becomes
`operation-outcome-unknown` with `safeToRetrySameOperation: false` and is never
retried as a retry-safe transport error.
`real-ready.sendBinary` accepts only an ADR 0038 binary transfer frame after the
negotiated `attachments.upload.begin` operation is supported. It validates the
64-byte header, kind, and 512 KiB ceiling before forwarding bytes to the
encrypted transport; arbitrary payloads and server-to-client binary frames fail
closed. The real-ready session source exposes the same narrow request/binary
pair as `composerTransport` for `#449`; demo sources never expose it.
`real-ready.openStream` accepts a negotiated stream method plus handlers and
returns a subscription with `ack(cursor)` and `close()`. Stream cursors carry
`streamId`, `epoch`, and `seq`. Snapshot and delta events are delivered in
strict sequence order through one serialized queue, with asynchronous
`onEvent` handlers awaited before the next event. Duplicate cursors are
deduplicated; gaps, out-of-order cursors, and cursor mismatches fail closed.
`ack` accepts only the exact cursor whose handler has completed successfully.
Rejected callback or malformed frames cannot be ACKed. `resync-required` and
`closed` terminate the local subscription and remove it from provider
invalidation tracking; callers perform a new snapshot flow with a fresh
`openStream`.

Transport, authentication, capability, permission, incompatibility, offline,
and revocation failures normalize to `GatewaySourceError`. Relay close `4012`
and protocol error `authorization_revoked` both map to terminal `revoked`;
they do not become generic offline states or retryable failures. Any fatal
post-ready protocol/stream failure immediately leaves `real-ready` for a
general connection/transport failure, invalidates active streams/source
listeners, and requires a fresh authenticated protocol handle before returning
to ready. `subscribeInvalidation` and each stream's `onInvalidated` callback
fire when a ready connection drops, is replaced, or switches to another
Gateway/device.

## SSH Route Hook

The connection boundary accepts `SshRouteDialer` from the SSH-owned module.
Relay remains preferred when both routes exist; an SSH route carrying its fixed
`mobileProtocolPort` is selected when it is the available route, the Noise
binding records the SSH host-key fingerprint and port, and Relay credential
refresh is skipped. Runtime composition resolves
`createDefaultSshRouteDialer()` (or `createSshRouteDialer(options)`) from
`transport/ssh`; the default factory remains fail-closed until configured.
SSH close `4012` / authorization-revoked reasons are terminal `revoked`.

## Isolation and Tests

The root layout wraps navigation with `GatewaySourceProvider`. In real modes,
feature code must branch on `source.mode`; it must not call fixture hooks or
substitute an empty snapshot for a failed real request. Demo state must be
explicitly labelled as a simulation. `mobile/tests/production-entry-matrix.test.ts`
exercises the production route factories and state boundaries, while
`mobile/scripts/check-production-bundle.mjs` reads the external Metro source
maps from real exports and validates the resolved dependency graph structurally
(including `require` and dynamic imports).

Deterministic coverage lives in `tests/gateway-data-source.test.ts`,
`tests/mobile-protocol-client.test.ts`, and `tests/connection-controller.test.ts`.
The Gateway runtime accepts an injected `MobileSessionReadModel` and registers
`sessions.list` / `sessions.follow` through `registerMobileSessionReadModel`;
`server/test/mobile-gateway-session-registration.test.ts` verifies that capability
registration and absence when no model is supplied. Its Noise authorization
boundary delegates SSH bindings to the #409 SSH authorization module when
present and supports attaching the SSH ingress for explicit device revocation.
`server/test/mobile-user-scope.test.ts` verifies the Welcome extension is
stable for same-user re-pairing and isolated across users/Gateways without
exposing the raw user identifier. Live session-read-model/server startup and
device consumers remain external to this slice. Tests use simulated
Gateway/transport doubles only; physical-device and live-provider behavior
remain V4/V5 acceptance work.

## Work and Session Binding

The Work and Session routes read the root connection slice directly through
`useGatewaySource()`. `createMobileGatewaySource(connectSource, scenarioId)`
maps that source once:

- explicit `demo` remains the only path to fixture clients;
- every `real-not-ready` reason stays non-ready, with no fixture fallback;
- `real-ready` creates `createRealWorkGatewayClient` and
  `createRealSessionGatewayClient`, which call the negotiated
  `sessions.work.snapshot`, `sessions.work.follow`, `sessions.snapshot`,
  `sessions.history`, and `sessions.follow` methods, and forwards the negotiated
  Composer JSON/binary transport without importing transport internals.

`WorkController` consumes Host -> Workspace -> Session snapshots, ordered
session/attention deltas, ACK, cursor gaps, epoch replacement, and server
`resync_required`. `SessionController` consumes the same stream contract for
the session transcript, including the bounded latest window, backward
`olderPageToken` pages, live `item.upsert` / `item.remove` deltas, and epoch
replacement. `item.upsert` carries `beforeItemId` ordering metadata; a missing
target triggers a controlled resync instead of appending blindly. Backward page
tokens bind session, epoch, generation, and an item anchor, so appends do not
shift or duplicate history pages. Server `resync-required` events trigger a
fresh snapshot fetch through the existing controllers instead of guessing
missing events.

Real clients defer ACK transmission until the controller's event callback has
returned and the protocol stream runtime has accepted that cursor. Callback
failure rejects the pending ACK and keeps the stream fail-closed.

The Work screen distinguishes loading, authoritative empty, offline cached,
revoked, permission-denied, unsupported, incompatible, no-Gateway, and error
states. A ready connection that drops preserves cached Host/Session metadata
and transcript items as read-only while offline; revocation clears them.
Work/Session routes do not import `demoData`, `demoTranscripts`,
`useFixtureWork`, or low-level transport controllers.

Deterministic coverage lives in
`tests/gateway-source-work-session-binding.test.ts`,
`tests/session-stage-render.test.ts`, and the existing Work/Session controller
suites. It uses local in-memory Gateway doubles and never reads user data or a
real provider.

## Direct Assistant

`app/assistant.tsx` consumes `useGatewaySource()` through `useDirectAssistant()`.
Ownership lives in `DirectAssistantProvider` above the Expo Router stack, so
navigating away from the route does not dispose an active attempt or its send
journal. `DirectAssistantSession` keeps the controller, chat/attempt cursor, and
send journal across `real-ready` <-> `real-not-ready`/reconnecting transitions
for the same Gateway/device scope, swapping only the authenticated client
binding.
The send journal resolves ambiguous operations through `operations.status` and
`models.chat.recover`; reconnect never automatically repeats a billable send.
A first real-not-ready source renders the connection state without a client;
only an explicitly selected `demo` source uses the local fixture.
Terminal `revoked`, `auth-rejected`, and `incompatible` sources dispose the
controller, stop recovery polling, and render terminal guidance without a
Resume action.

The phone sees public model/assistant names, opaque endpoint/model identifiers,
availability, and capability states. It never receives endpoint URLs, auth
configuration, credential material, system prompts, or raw upstream errors.
Prompts and stream deltas are chunked, while catalog and recovery responses are
paged, so every frame stays below the shared 16 KiB string and 64 KiB control
limits. Replay streams have explicit active/listener capacity and resynchronize
through recovery when their bounded window expires. Reconnect and resync use
the original attempt plus `models.chat.recover`, never a replacement send. See
`docs/mobile/direct-assistant.md` for the full method, replay, cancellation,
and composition contract.
