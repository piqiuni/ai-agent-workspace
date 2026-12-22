# Gateway mobile protocol foundation

This directory implements the transport-independent application layer for
ADR 0038. It does not open an HTTP/WebSocket listener and does not authenticate
a peer. Its caller must supply credentials already derived from ADR 0039 and
pass one of the existing transports to `receive()`.

## Feature gate

`SOVREL_MOBILE_PROTOCOL=1` is required to construct a connection. Missing, `0`,
or any other value fails closed.

## Request flow

1. Parse a raw UTF-8 message with strict JSON, or accept a transport-decoded
   object, then validate the shared `@sovrel/mobile-contracts` envelope.
2. A client sends `hello`; the Gateway selects protocol v1, resolves the
   authenticated device's grants and returns `welcome` with a capability digest.
   `welcome.extensions["sovrel.cache"]` carries a stable opaque `userScope`
   derived from the authenticated Gateway/user binding for trusted offline
   partitions; raw user identifiers and secrets are never included.
3. Only `read`, `stream`, and `operation` methods explicitly registered by a
   domain adapter are callable. Unknown methods and ungranted methods are never
   auto-exposed.
4. Reads use request correlation and optional per-method deadlines. Stream
   starts create bounded subscriptions; every snapshot/delta requires an ack.
5. Every operation requires a client `operationId`. The injected ledger must
   register the operation before dispatch and must return the original receipt
   for replay. Same ID with different canonical parameters is rejected.

## Production integration boundaries

- `InMemoryOperationLedger` is a deterministic test double (`durable: false`).
  A production connection must inject a SQLite-backed durable ledger before
  enabling the public feature flag.
- `FakeMobileSessionReadModel` is test-only fixture data. The real adapter
  should wrap the existing Gateway session application services and return
  already-authorized, path-safe projections.
- `BoundedReplayStream` stores only a bounded hot window. It is not an offline
  command queue and never replays business writes.
- A connection close aborts pending reads and streams but does not cancel
  already dispatched operations. Their immutable ledger outcome remains
  queryable.
- No listener, HTTP route, Relay registration, SSH forwarding, E2EE or model
  adapter is introduced by this foundation slice.

The deterministic contract suite lives in
`server/test/mobile-protocol-core.test.ts`.
