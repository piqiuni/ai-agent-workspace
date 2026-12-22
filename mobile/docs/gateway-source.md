# Gateway Data Source

`src/features/connect` exposes the only data-source seam consumed by mobile
features. Work and session screens must import `useGatewaySource` and the
public types from `src/features/connect`; they must not import connection
controllers, Relay dialers, E2EE adapters, or the low-level protocol client.

## Modes

`GatewaySource` is a discriminated union:

- `demo`: explicitly labelled simulation. It has no `request` or `openStream`
  method and uses `do-not-persist`.
- `real-not-ready(reason, error)`: a paired Gateway, pending pairing, metadata
  failure, validation failure, offline route, authorization rejection,
  incompatibility, or revocation. It never becomes `demo`, and exposes no data
  operations.
- `real-ready(connection)`: the authenticated, protocol-v1, capability-
  negotiated handle. Only this branch exposes `request` and `openStream`.

The ready connection carries the trusted `gatewayId`, `deviceId`,
`connectionId`, `connectionEpoch`, `capabilitySetDigest`, protocol and Gateway
versions, route kind, and authentication time. Capability entries preserve
their revision and each method's name, revision, and `read | stream |
operation` safety. A ready source uses `trusted-read-only` cache scope bound to
the Gateway, device, and connection epoch. Demo and all not-ready states use
explicit `do-not-persist`; the old `gw:v1:preview` / `preview-user` scope is
removed from the root provider.

## Requests, Streams, and Errors

`real-ready.request` accepts a method, params, and optional UUID operation ID.
`real-ready.openStream` accepts a negotiated stream method plus handlers and
returns a subscription with `ack(cursor)` and `close()`. Stream cursors carry
`streamId`, `epoch`, and `seq`. Snapshot and delta events are delivered in
order; `ack` is only accepted for a cursor already delivered on that
subscription. `resync-required` and `closed` terminate the local subscription;
callers perform a new snapshot flow with a fresh `openStream`.

Transport, authentication, capability, permission, incompatibility, offline,
and revocation failures normalize to `GatewaySourceError`. Relay close `4012`
and protocol error `authorization_revoked` both map to terminal `revoked`;
they do not become generic offline states or retryable failures.
`subscribeInvalidation` and each stream's `onInvalidated` callback fire when a
ready connection drops, is replaced, or switches to another Gateway/device.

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
explicitly labelled as a simulation.

Deterministic coverage lives in `tests/gateway-data-source.test.ts`,
`tests/mobile-protocol-client.test.ts`, and `tests/connection-controller.test.ts`.
The Gateway runtime accepts an injected `MobileSessionReadModel` and registers
`sessions.list` / `sessions.follow` through `registerMobileSessionReadModel`;
`server/test/mobile-gateway-session-registration.test.ts` verifies that capability
registration and absence when no model is supplied. Its Noise authorization
boundary delegates SSH bindings to the #409 SSH authorization module when
present and supports attaching the SSH ingress for explicit device revocation.
Tests use simulated Gateway/transport doubles only; physical-device and
live-provider behavior remain V4/V5 acceptance work.
