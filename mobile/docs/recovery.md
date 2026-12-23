# Mobile Recovery, Route Switch, and Unknown Writes

This slice implements Issue #453 within the boundaries of ADR 0022, ADR 0038,
and ADR 0039. It never queues or automatically replays a write that might have
reached the Gateway.

## 1. Server-derived scopes

`src/features/recovery/scope.ts` derives every recovery scope from values
already authenticated by the Gateway:

- `OperationRecoveryScope`: `gatewayId`, `deviceId`, and opaque `userScope`.
- `AssistantRecoveryScope`: the operation scope plus the negotiated
  `capabilitySetDigest` grant scope.
- `RouteRecoveryScope`: the assistant scope plus `routeKind` and
  `connectionEpoch`.

The UI never accepts a raw user ID, route identity, or grant from an
unauthenticated caller. Connected route-scoped data is isolated by Gateway,
device, user, grant/capability digest, route kind, and connection epoch.
Offline/reconnecting states reuse only a retained trusted cache scope;
revoked, auth-rejected, incompatible, and do-not-persist sources do not
restore a persistent route cache. `clearsRecoveryCacheOnInvalidation()` makes
revoked, auth-rejected, incompatible, switched, and replaced transitions clear
the domain's in-memory cached view. Durable unknown-write guards remain intact
so a later re-pair cannot forget a possibly dispatched write.

Missing or invalid server-derived `userScope` fails closed. Direct Assistant
does not create a controller or unscoped journal, and Inbox uses an unreadable
recovery store that blocks writes. Existing Inbox
`real:<gateway>:<device>` recovery records are migrated once into the scoped
key with read fallback; a corrupt scoped key never falls back to the legacy
record.

## 2. Durable operation journal

`src/features/recovery/operationJournal.ts` is a bounded, strict-JSON journal
stored per operation scope in the platform secure key-value store. Records
contain only stable metadata:

- domain (`composer`, `inbox`, or `model`), operation ID, method, optional
  opaque target/chat/attempt references, and a SHA-256 request fingerprint;
- pending versus `outcome_unknown` state, never prompt text, model output,
  response bodies, secrets, or absolute paths.

`begin()` persists `pending` before dispatch. Loading a journal in a new
controller or process promotes every pending record to `outcome_unknown`
before returning it. `update()` cannot downgrade an unknown record, and
`settle()` is the only removal path after an authoritative terminal receipt.
Malformed JSON, unknown fields, duplicate IDs, cross-scope data, secret-like
values, absolute paths, and capacity overflow fail closed.

Journal writes share a per-key in-process mutex, so two controllers cannot
read-then-write the same scope concurrently. Model `begin` is exclusive by
domain: any existing model operation makes a second start fail before dispatch.
`MobileModelController` also holds a synchronous single-flight send lock until
the pending record is durable. A conflicting or superseded begin result halts
that send before any Provider call. While a send is in flight, `resume()` is
rejected until dispatch settles; it cannot query and confirm the same operation
in parallel. Journal updates fail closed when the stored record is already
`outcome_unknown`, when its phase differs from the wrapper's expected phase, or
when it would move backward. A stale dispatch therefore cannot overwrite an
unknown outcome or clear a concurrently recovered state.

The Model controller uses `modelPendingJournal.ts` to journal the complete
multi-stage intent (prompt operation IDs, chat creation, and paid send) before
each phase. The rendered pending state carries no prompt content after a
restart. `operations.status` is the only recovery query: accepted/completed
results recover the authoritative attempt snapshot, rejected results settle
the journal, and in-progress/not-seen/outcome-unknown/unavailable results keep
the write locked for manual review. Status lookups use a bounded, abortable
helper, so disposal or a stalled transport cannot leave recovery hanging. A
second paid send is impossible while the journal is unresolved.

Composer keeps its existing pending-before-dispatch journal and reconciles it
against the same Gateway operation ledger. Inbox persists an outcome-unknown
guard before submit and now reconciles that guard on reconnect with the
read-only `operations.status` method. A guard confirmed by the ledger is
removed only when the authoritative snapshot also proves the item is resolved
or gone; an open item stays locked. A gateway conflict/rejection stays a
known no-op and never dispatches a replacement automatically.

Inbox guard mutations are serialized. Ledger reconciliation records decisions
against the exact `(itemId, operationId)` observed, then merges them through a
version/CAS-style mutation pass; a delayed status response cannot erase a
guard created concurrently by another submit.

## 3. Route switch and restart

`GatewayRouteManager` continues to block automatic connect/fallback and default
switching whenever a write is in flight or outcome-unknown. The explicit
user-initiated recovery path is:

```ts
manager.restoreUnknownWrites(journalOperationIds);
const result = await manager.switchTo(authorizedRouteKey, { recovery: true, strict: true });
```

The recovery switch performs a fresh authentication and route resync, never
replays a write, and retains `write_outcome_unknown` as a read-only block:
`beginWrite()` still fails, while read snapshots and `operations.status` work.
`reconcileUnknown(operationId, 'applied' | 'not_applied')` clears the block
only after authoritative evidence.

Production connection code now enters the same fence. After a connection has
been authenticated, `GatewayConnectionProvider.recoverOnRoute(routeKey)` reads
the Model `OperationRecoveryJournal`, the Composer connection-scope unknown
write aggregate, and the exact-scope Inbox recovery store for the
server-derived gateway/device/`userScope` triple. The union of outcome-unknown
or pending operation IDs from any domain blocks automatic reconnect and default
route selection; an unreadable or malformed store in any domain also fails
closed. Composer keeps its per-session guards for local blocking while
maintaining the connection-scope aggregate; each aggregate slot is keyed by the
full gateway/device/user/session digest so reloading or settling one session
never replaces another session's unknown. Inbox scoped keys are validated
before they can satisfy the fence, and a pre-upgrade
`real:<gateway>:<device>` guard is migrated through the trusted legacy
partition on the first connection-fence read. Every scope hash includes
Gateway, device, and authenticated user, so a revoked or reassigned user cannot
inherit another scope's unknowns.

An explicit user action may disconnect the current channel and invoke the
authorized-route recovery adapter; `GatewayConnectionController.connectRoute()`
performs a fresh identity verification, E2EE handshake, protocol handshake, and
#517 SSH credential/revocation path on the selected descriptor from the
approved record. Unknown operation IDs remain active in the provider's
automatic-connect callback, so automatic connect and transport retries stay
blocked without overwriting the selected manual recovery path. Explicit
recovery passes the three-domain union into the route fence and keeps the
resulting read-only unknown-write state.

The automatic-connect fence is never trusted as a stale in-memory snapshot.
After transport failure the controller first records an offline failure, waits
for any pending provider journal refresh, and re-reads the durable journal for
the authenticated scope before scheduling a reconnect or selecting a default
route. It performs the same fresh read again before a scheduled retry dials, so
a write that becomes `outcome_unknown` after the connection was ready prevents
the default Relay path and every automatic retry until the user explicitly
invokes authorized-route recovery.

The Connection screen exposes one recovery action for each route already stored
in the approved record. Route descriptors are never synthesized from untrusted
UI input. The server `operations.status` lookup also consumes an in-flight
request slot and participates in `maxInFlightRequests`; it cannot bypass the
per-connection active-request bound.

On a direct ready-to-ready route switch, `useRealComposer` detects the new
connection epoch, clears the old snapshot into phase `loading`, and keeps
writes disabled until the fresh authoritative snapshot completes; manual
refresh also blocks send. Inbox keeps the recovery guard across route changes
but clears its cached route view on the `replaced` invalidation and refreshes a
snapshot. Direct Assistant reuses one controller only when
gateway/device/user/grant scope is unchanged, and resumes with a fresh snapshot
on a new route or app restart.

Revoked, auth-rejected, and incompatible sources dispose or reset live domain
controllers and clear displayed cached state. Durable operation journals are
retained as safety fences; they are not read as fresh server data.

## 4. Offline drafts and manual send

Offline drafts remain encrypted-or-memory-only local data with no queued-write
fields. Restart/resync keeps the draft text and snapshots read-only; a write is
dispatched only when the user explicitly invokes Send after the real transport,
capabilities, and authoritative snapshot are ready. Reconnect alone never
sends a draft.

## 5. Verification

Focused mobile coverage:

- `tests/recovery-scope-journal.test.ts`: server-derived scope isolation,
  metadata-only journal, restart promotion to unknown, corruption/secret/capacity
  failures, stale phase/unknown update rejection, ledger status/timeout
  normalization.
- `tests/recovery-model-restart.test.ts`: pending-before-dispatch journal,
  lost-receipt restart, `operations.status` recovery, user/grant isolation,
  no second paid dispatch, same-controller/cross-controller send concurrency,
  deferred-dispatch concurrent resume/reject/complete paths, stale dispatch
  against an unknown journal, and bounded/abortable status timeout.
- `tests/recovery-inbox-route.test.ts`: user-scoped Inbox partition, route
  replacement cache clearing, legacy key migration, missing-scope fail-closed,
  delayed reconciliation CAS, ledger reconciliation without dispatch, and
  conservative unknown locking.
- `tests/recovery-route-switch.test.ts`: explicit recovery switch, blocked
  automatic switch, read-only write fence, restart restore and negative
  in-flight/invalid-ID cases, plus durable journal IDs wired to the route fence.
- `tests/recovery-connection-route.test.ts` and
  `tests/connection-controller.test.ts`: authenticated scope derivation,
  `connectRoute` fresh handshakes, automatic reconnect blocking, unreadable
  journal fail-closed behavior, explicit authorized-route recovery through the
  durable journal adapter, an in-flight write promoted to unknown then
  disconnect/retry attempt, Composer/Inbox/Model union blocking each and
  simultaneously, multi-session Composer reload/settle isolation, unmigrated
  legacy Inbox migration, scope isolation, unreadable-store failure cases, and
  Connection screen route-action wiring.
- `tests/recovery-composer-route.test.ts`: route epoch clears the old snapshot
  and blocks send until the fresh authoritative snapshot completes; refresh
  also blocks send.
- `tests/recovery-offline-manual.test.ts`: persisted offline draft survives
  restart and is sent only by explicit user intent.

Focused isolated Gateway coverage:

- `server/test/mobile-recovery-integration.test.ts`: production Composer
  model/adapter + SQLite operation ledger + lost response + fresh connection
  recovery without a second side effect.
- `server/test/mobile-inbox-real-gateway.test.ts`: production Inbox authority
  + SQLite operation ledger + lost receipt + fresh connection reconciliation
  without a second dispatch.
- `server/test/mobile-recovery-model-v4.test.ts`: production Direct Model
  protocol adapter + real mobile protocol connection + SQLite operation ledger
  + substitute Provider + lost receipt + restart/authoritative snapshot
  recovery, asserting one paid send/attempt row.

The substitutes are deterministic in-process Gateways and synthetic sessions,
routes, and approvals. Physical device keystores, real SSH/Relay/Provider
execution, installed builds, and production deployment remain outside this
engineering slice.
