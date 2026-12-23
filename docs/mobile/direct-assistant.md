# Direct Assistant over the Windows Model Gateway

- Issue: #452 (M14 T10)
- Base: `7b5ff9e43797cb68d44a803061cb65bb462d02b5`
- Boundary: ADR 0040 and the mobile protocol v1 capability system

## Runtime Path

`mobile/app/assistant.tsx` reads the negotiated source from `useGatewaySource()` and passes it to
`useDirectAssistant()`. `createDirectAssistantClient()` has three exhaustive outcomes:

| GatewaySource mode | Client | Behavior |
| --- | --- | --- |
| `real-ready` | `createGatewayModelClient(source)` | Uses authenticated protocol requests and streams only |
| `real-not-ready` | `null` | Shows the real connection/revocation state; no data request or fixture |
| `demo` | explicit fixture client | Labeled demo simulation; never selected from a real-source failure |

`createGatewayModelClient` does not hold a model URL or credential. It sends public identifiers and
text to the Windows Gateway through `GatewaySource.request` and `GatewaySource.openStream`.

## Negotiated Methods

The Windows adapter is created by `createMobileModelReadModel(ModelChatService)` and registered by
`registerMobileModelReadModel()`.

| Method | Safety | Grant | Result |
| --- | --- | --- | --- |
| `models.catalog` | read | `models.read` | Public models and assistants only |
| `models.chat.create` | operation | `models.chat` | Receipt `resultRef: model_chat/<chatId>` |
| `models.chat.send` | operation | `models.chat` | Receipt `resultRef: model_attempt/<attemptId>` |
| `models.chat.cancel` | operation | `models.chat` | Receipt for the original attempt; creates no replacement |
| `models.chat.recover` | read | `models.chat` | Authoritative messages, attempt state, usage, and cursor |
| `models.chat.follow` | stream | `models.chat` | Replay/live stream for the original attempt |

The `models.chat` grant ID is normative. A device without `models.chat` receives no chat methods and
the phone marks catalog models unavailable. A device without `models.read` cannot load the catalog.
`models.catalog` contains only public display names, opaque endpoint/model IDs, protocol class,
availability, and truthful `supported | unsupported | unknown` capability states. It excludes
`baseUrl`, network/auth modes, credential hints or ciphertext, system prompts, generation settings,
host paths, and raw provider errors.

`models.chat.follow` uses topic `model.attempt`, target
`{ kind: "model.conversation", id: chatId }`, and a `fromCursor` whose `streamId` is the original
`attemptId`, `epoch` is the server stream epoch, and `seq` is the last acknowledged sequence.
The phone converts stream deltas into text, reasoning, usage, and terminal model events.

## Cursor, Replay, and Cancel Semantics

- The server keeps one bounded `BoundedReplayStream` per `(user, chat, attempt)`, hydrated from
  persisted `ModelAttemptEvent` rows and subscribed to `ModelChatService` for live events.
- `send` creates exactly one model attempt. The phone recovers its initial snapshot, then opens the
  stream from that cursor.
- Phone disconnect only detaches the stream subscription. Windows keeps running the same attempt.
  Reconnect with `models.chat.follow` replays persisted events after the cursor; it never calls
  `models.chat.send` again.
- Epoch changes, cursor-ahead, and pruned replay windows produce `resync_required`. The phone marks
  the attempt offline and `resume()` reads `models.chat.recover`; no write or upstream model request
  is repeated.
- `models.chat.cancel` records the cancel intent and aborts the Windows controller for that attempt.
  An unconfirmed cancel remains honest (`outcome_unknown`), is visible in UI copy, and is never
  retried automatically.
- Operation methods carry client-generated UUIDs through the durable mobile operation ledger.
  Repeating the same operation/payload returns the original receipt; a changed payload conflicts.

## Server Composition Hook

`server/src/mobile/models/index.ts` exports `registerMobileModelGateway(runtime, options)`. It creates
or accepts one `ModelChatService`, registers the mobile protocol methods on `runtime.registry`, and
returns the same service so owner HTTP routes and mobile access share state:

```ts
const modelChatService = registerMobileModelGateway(mobileRuntime, { database: db });
app.use("/api/model-gateway", createModelGatewayRouter({ chatService: modelChatService }));
```

`server/src/index.ts` and `server/src/mobile/gateway/runtime.ts` are intentionally unchanged in this
slice because they are concurrently owned by #409. The exported hook is the complete one-line
composition boundary once that integration lands.

## Deterministic Verification

The substitute boundary is an injected `DirectModelAdapter` in
`server/test/mobile-model-gateway.test.ts`. It yields fixed reasoning, text, usage, finish, and
abort behavior inside the process. The test installs a failing global `fetch` guard and uses a
dummy encrypted credential in an in-memory SQLite database, so it makes no paid or outbound model
request.

The local Gateway test exercises the real `MobileGatewayRuntime`, protocol connection, durable
operation ledger, capability negotiation, `ModelChatService`, persistence, replay stream, and
recovery. It verifies:

- grant-based hiding of `models.catalog` and `models.chat.*`;
- secret-free catalog/recovery projections;
- idempotent resend with a single substitute-provider invocation;
- reasoning, text, usage, and terminal events;
- disconnect and cursor replay without a second provider call;
- stale-epoch resync without billing another attempt;
- cancel abort and terminal state without automatic retry.

Run from the repository root in PowerShell 7:

```powershell
node --import tsx --test server/test/mobile-model-gateway.test.ts
npm --prefix mobile test -- tests/gateway-model-client.test.ts tests/model-controller.test.ts tests/gateway-source-ui-contract.test.ts
npm run typecheck
npm --prefix mobile run typecheck
npm run build
npm run check:lines
npm run check:i18n
```

External real-provider quality, paid billing behavior, physical-device connectivity, and production
Relay/SSH transport remain separate acceptance work. This slice proves the deterministic local
Gateway path and does not present substitute results as live-provider evidence.
