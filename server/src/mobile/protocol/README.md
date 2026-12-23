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
- `server/src/mobile/models` wraps the real `ModelChatService` for Direct
  Assistant. It exposes only grant-filtered public catalog/chat methods, chunks
  prompts and replay deltas, pages catalog/recovery responses below the shared
  string/frame limits, bounds active streams/listeners, and is attached through
  `registerMobileModelGateway(runtime, options)` by Gateway composition.
- `BoundedReplayStream` stores only a bounded hot window. It is not an offline
  command queue and never replays business writes.
- A connection close aborts pending reads and streams but does not cancel
  already dispatched operations. Their immutable ledger outcome remains
  queryable.
- No listener, HTTP route, Relay registration, SSH forwarding, E2EE or model
  adapter is introduced by this foundation slice.

## Real session read model

`GatewayMobileSessionReadModel` in `gatewaySessionReadModel.ts` is the
read-only adapter over real Gateway session data. Its default
`createGatewayMobileSessionSource()` uses the same `discoverIndexedSessions`
application index as the desktop route, then reads transcripts through the
existing Codex, Claude Code, and AGY readers. It does not call loopback HTTP or
start a provider.

The production startup composition injects this model automatically through
`createProductionMobileGatewayRuntime`, and `registerMobileSessionReadModel`
advertises and serves:

- `sessions.work.snapshot` and `sessions.work.follow` (`sessions.read`) for
  authoritative redacted Host -> Workspace -> Session snapshots and
  `session.upsert` / `session.remove` / attention deltas;
- `sessions.snapshot` and `sessions.history` (`transcripts.read`) for bounded
  chronological transcript windows and opaque backward page tokens;
- `sessions.list` and `sessions.follow` (`sessions.read` / `transcripts.read`)
  for the existing flat index and `session.transcript` stream.

Projection is fail closed: Host/Workspace names and session titles are
single-line, bounded, and redact URL, credential, secret, and absolute-path
patterns before leaving the Gateway. Work snapshots are capped at 100 hosts,
500 workspaces, 300 sessions, 100 attention items, and 48 KiB. Transcript
history is capped at 800 projected items, 80 items per response, and 48 KiB
per response so read responses remain inside the 64 KiB control-message limit.
Opaque page tokens are bound to the session and expire into
`page_token_expired` when their epoch, generation, or anchor item no longer
matches. Transcript deltas diff only the subscribed latest window; `item.upsert`
carries `beforeItemId` ordering metadata, and a missing target resyncs instead
of appending blindly. Cursor replay, epoch changes, cursor-ahead cursors, and
replay-buffer eviction use the protocol's existing `replay_then_live` /
`resync_required` contract. Provider discovery warnings with no visible
sessions surface as `unavailable` instead of an authoritative empty result.
Provider readers receive the request `AbortSignal` through host RPC or bounded
remote-process execution so cancellation stops or rejects outstanding I/O.

The production entry uses the #409-compatible startup composition:

```ts
import { createProductionMobileGatewayRuntime } from "./mobile/gateway/startup.js";

const mobileRuntimeOptions = {
  database: db,
  masterSecret: loadSecret(),
  gatewayVersion: PRODUCT_VERSION,
  enabled: mobileEnabled,
  gatewayHttpPort: env.port,
  sshMobileProtocolPort: sshDirectConfig.enabled
    ? sshDirectConfig.port
    : SSH_DIRECT_MOBILE_PROTOCOL_PORT,
};
const mobileRuntime = createProductionMobileGatewayRuntime(mobileRuntimeOptions);
```

`createProductionMobileGatewayRuntime` supplies
`sessionReadModel: new GatewayMobileSessionReadModel()` when no explicit
override is present; `MobileGatewayRuntime` already registers that option.
`server/test/mobile-gateway-production-startup.test.ts` verifies the startup
composition advertises the real session methods, and
`server/test/mobile-gateway-session-read-model.test.ts`
uses `LocalGatewaySessionFixture` with deterministic local data and no user
credentials or real provider. Physical devices/live providers remain V4/V5
acceptance work.

The deterministic contract suite lives in
`server/test/mobile-protocol-core.test.ts`.

## Real Composer and attachment transfer

`createProductionMobileGatewayRuntime` also registers
`server/src/mobile/protocol/composerAdapter.ts` with the real
`GatewayMobileComposerModel`. The adapter advertises:

- `sessions.input.snapshot` (`sessions.read`) with truthful per-session
  Provider/Host capabilities and limits;
- `sessions.send` (`sessions.send`) and `sessions.interrupt`
  (`sessions.interrupt`) as operations over the same shared Codex, Claude Code,
  and AGY input application service used by the HTTP routes;
- `core.attachments` (`files.upload`) with `attachments.upload.begin`,
  `attachments.upload.status`, `attachments.upload.complete`, and
  `attachments.upload.cancel`.

The registry also installs one binary transfer handler. Relay, SSH, and P2P
plaintext adapters all call the shared `mobile/composer/binaryDispatch.ts`
bridge, which accepts only ADR 0038 binary transfer frames and forwards them to
`MobileProtocolConnection.receiveBinary`. The connection enforces the 512 KiB
chunk limit and dispatches to the registered handler; no generic binary
pass-through exists.

`MobileAttachmentUploadStore` issues server-random opaque upload IDs bound to
the authenticated user/device, connection ID/epoch, session, Host/Workspace,
and begin operation. It writes only under `CODEX_HUB_DATA/mobile-uploads`,
validates monotonic offsets, chunk/total SHA-256, exact size, total cap, expiry,
cancellation, and current authorization. Completion materializes the file on
the selected local Host or configured SSH Host and records an upload-scoped
media reference. Only those verified opaque media tokens can be sent by
`sessions.send`. Unknown finalize results remain in the durable operation ledger
as `outcome_unknown` and are never replayed.

The focused suites are
`server/test/mobile-composer-protocol.test.ts` and
`server/test/mobile-composer-binary-dispatch.test.ts`.

## Real usage read-only projection

`server/src/mobile/usage` wraps the existing read-only usage aggregation
(`buildUsageOverviewAsync`) for mobile. `createProductionMobileGatewayRuntime`
registers `server/src/mobile/protocol/usageAdapter.ts` with the default
`GatewayMobileUsageReadModel`, advertising:

- capability `core.usage` (revision 1, `supported`);
- read-only method `usage.overview` (revision 1, safety `read`, 15 s read
  timeout) requiring the `usage.read` grant. The handler also checks an active
  `usage.read` grant scope bound to the authenticated Gateway when grant scopes
  are present; missing, expired, or out-of-scope grants fail with `forbidden`.
- request params are exactly `{ range: "today" | "7d" | "30d" | "all" }`;
  unknown/invalid params fail with `invalid_params`.

Responses are strictly projected into the mobile `MobileUsageOverview`
allowlist before crossing the protocol boundary: owner/settings fields,
timezone, daily series, subscription windows, pricing metadata, raw errors,
workspace paths, session titles, URLs, and secret-shaped labels never leave the
Gateway. Host/model/quota text is bounded and sanitized, unsafe opaque IDs are
replaced with deterministic opaque IDs, and the response passes the mobile
validator contract (exact keys, bounded arrays, consistent cost/budget/quota
math). Unpriced models remain `costSource: "unpriced"` with zero known cost;
unknown cache-hit rates remain `null`; real errors map to a generic
`internal_error` with fixed `mobile.error.usage_unavailable` and no owner error
detail, while a range mismatch or invalid owner overview fails closed instead
of returning empty or zero data.

The focused suites are `server/test/mobile-usage-projection.test.ts`,
`server/test/mobile-usage-gateway.test.ts`, and
`server/test/mobile-usage-source.test.ts` (synthetic isolated ledger; no real
provider, credential, or user data).
