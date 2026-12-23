# Direct Assistant over the Windows Model Gateway

- Issue: #452 (M14 T10)
- Initial base: `7b5ff9e43797cb68d44a803061cb65bb462d02b5`
- Boundary: ADR 0040, ADR 0038, ADR 0039, and the mobile protocol v1 limits

## Runtime Path and Stable Session

`mobile/app/assistant.tsx` consumes `useGatewaySource()` through
`useDirectAssistant()`. `DirectAssistantSession` keeps one model controller for the same
Gateway/device scope while `GatewayModelClientBinding` swaps the authenticated ready source.
The session is owned by `DirectAssistantProvider` above the Expo Router stack, so route
unmount/remount preserves an active attempt and pending journal without a duplicate send;
process restart reconciliation remains a separate durable-ledger boundary.

| GatewaySource transition | Behavior |
| --- | --- |
| Initial `real-ready` | Create one controller and load the public catalog |
| `real-ready` -> `real-not-ready` / reconnecting | Keep the controller, `chatId`, messages, attempt cursor, and pending operation journal; clear only the transport binding |
| New epoch for the same Gateway/device | Bind the new authenticated source and call `resume()`; no new controller or resend |
| Different Gateway/device | Dispose the old controller and start a clean scope |
| Terminal `revoked`, `auth-rejected`, or `incompatible` source | Dispose the controller, abort status polling, and show terminal guidance with no Resume action |
| `real-not-ready` without a prior live scope | Render the real connection state; construct no fixture or client |
| Explicit `demo` | Construct the labeled local fixture; never selected from a real failure |

## Send Journal and Ambiguous Outcomes

Before any write, the controller creates a durable-in-memory send journal with the user
operation ID, prompt ID, per-chunk operation IDs, optional chat-create operation ID, and current
chat/attempt IDs. The journal transitions through `prompt`, `create_chat`, and `send`.

- A connection loss or ambiguous send receipt preserves the journal and blocks another send.
- `resume()` queries the protocol's built-in `operations.status` with the original operation ID.
  If the ledger has an accepted/completed receipt, `models.chat.recover` loads that exact attempt
  and the stream resumes at its cursor. No second `models.chat.send` is dispatched.
- `in_progress` is polled with a bounded capped backoff. Exhausting the poll budget exits the
  loading spinner into a locked error state with a manual `Check status` action, a retained
  journal, and no automatic or silent resend. Disposal aborts an active poll.
- A SQLite ledger row left `in_progress` by a previous Gateway process is reconciled to
  `outcome_unknown` when the ledger opens or observes that no live handler owns it. Reusing that
  operation ID returns the terminal receipt and never dispatches it again.
- `not_seen` is never auto-dispatched. It clears only the journal so a later user action may
  create a new operation ID. `outcome_unknown` and expired history remain pending and keep the
  send UI blocked.
- Provably pre-dispatch validation, admission, capacity, and conflict failures (for example
  `chat_busy`, an unavailable model, or prompt staging conflict) finish the operation ledger as
  deterministic `rejected` receipts. The controller clears the pending journal, returns to the
  ready/editable state, and shows a visible rejected-send notice so the next send requires a new
  explicit user action and operation ID; only uncertain post-dispatch outcomes remain
  `outcome_unknown`.
- An ambiguous chat-create receipt resolves its chat ID without sending a message. A conversation
  already in progress preserves its `chatId`; a reconnected active attempt recovers by its stored
  `(chatId, attemptId, cursor)`.
- The screen clears a submitted draft only when that exact operation ID is confirmed, preventing
  an ambiguous reconnect from turning into a second billable attempt.

## Negotiated Methods

The Windows adapter wraps the real `ModelChatService`. The dedicated composition hook
`registerMobileModelGateway(runtime, options)` registers the following methods on the mobile
protocol registry and returns the same service for owner HTTP routes.

| Method | Revision / safety | Grant | Result |
| --- | --- | --- | --- |
| `models.catalog` | 2 / read | `models.read` | One bounded public catalog page |
| `models.chat.prompt` | 1 / operation | `models.chat` | Receipt `resultRef: model_prompt/<promptId>` |
| `models.chat.create` | 1 / operation | `models.chat` | Receipt `resultRef: model_chat/<chatId>` |
| `models.chat.send` | 2 / operation | `models.chat` | Receipt `resultRef: model_attempt/<attemptId>` |
| `models.chat.cancel` | 1 / operation | `models.chat` | Receipt for the original attempt; creates no replacement |
| `models.chat.recover` | 2 / read | `models.chat` | One bounded recovery page |
| `models.chat.follow` | 1 / stream | `models.chat` | Replay/live stream for the original attempt |

`models.chat` is the sole normative chat grant. A device without it sees no chat methods and the
phone marks catalog models unavailable. A device without `models.read` cannot request the catalog.
The client requires each negotiated method's exact revision, not only its name and safety class.
`MobileAuthContext` retains each active grant's resource kind, resource ID, and constraints.
Gateway-scoped `models.read`/`models.chat` grants authorize the full gateway catalog and chats;
model-scoped grants authorize only their canonical `endpointId::modelId` target, and
conversation-scoped grants authorize only their exact conversation. Narrow grants fail closed
when target ownership cannot be proved, catalog projection filters to granted models, and a
grant for another user or resource cannot list, send, cancel, recover, or follow it.
`models.catalog` contains only public display names, opaque endpoint/model IDs, protocol class,
availability, and truthful `supported | unsupported | unknown` capability states. It excludes
`baseUrl`, network/auth modes, credential hints or ciphertext, system prompts, generation settings,
host paths, and raw provider errors.

## Chunking and Paging Under Shared Protocol Limits

Every wire string stays below the shared 16 KiB JSON-string cap and every envelope stays below the
64 KiB control-frame cap:

- **Prompt upload:** the phone splices user text on code-point boundaries into at most eight
  8,192-code-unit chunks. That bound leaves enough headroom for an eight-chunk partition of the
  documented 64,000-unit maximum even when a surrogate pair crosses a nominal boundary. Each chunk
  is an idempotent `models.chat.prompt` operation with its own operation ID. Splitting never emits a
  lone surrogate. A maximum chunk stays below the shared 16 KiB string cap and, even under worst
  UTF-8/JSON escaping, below the 64 KiB control-frame cap. `models.chat.send` carries only
  `promptId`, never the prompt body. The server assembles at most 64,000 characters in a bounded
  staging store and removes it after the attempt is created.
- **Catalog:** `models.catalog` pages at most 24 models and 24 assistants per response under a
  44 KiB JSON budget. The client loops on opaque page tokens and validates the reassembled
  catalog with the existing 200-item/secret-free schema.
- **Recovery:** messages are encoded as ordered `content`/`reasoning` parts of at most 8,192
  characters. A page contains at most 64 parts and stays under the 44 KiB JSON budget. The client
  reassembles bounded messages with contiguous part indexes and validates the final snapshot
  before display. Recovery page tokens bind `chatId`, `attemptId`, a bounded snapshot ID, and the
  part offset; the server retains at most four 60-second snapshots (8M cached characters) per
  authenticated user so a delayed provider cannot change message content between pages.
- **Streaming:** large upstream reasoning/text deltas are split into 8,192-code-unit protocol
  deltas before entering the bounded per-attempt replay stream. Each cursor still advances by one
  per delivered delta.

## Replay, Capacity, and Cancellation Policy

- The server keeps at most 64 replay relays per user by default (`maxTrackedStreams`) and at most
  four subscriber reservations per relay (`maxSubscribersPerStream`). Completed relays with no active
  listeners are the only eviction candidates, oldest first. If all slots are active or listening,
  new sends are refused before `ModelChatService` creates an attempt, and recover/follow fail
  explicitly with `busy`; active streams and listeners are never silently evicted, and one user's
  quota cannot evict another user's relays or recovery snapshots.
- Each relay has a 200-event/1 MiB replay window. Unacknowledged historical entries expire into a
  `resync_required` response; the phone then reads fresh recovery pages and resumes with no new
  model call.
- Unbound subscriber reservations expire after two seconds. Prompt staging allows 16 prompts per
  user (256 globally), expires after ten minutes, and explicitly refuses overflow or conflicting
  chunk contents.
- Phone disconnect only detaches the stream subscription. Reconnect replays persisted events after
  the cursor or recovers the authoritative snapshot; it never repeats `models.chat.send`.
- `models.chat.cancel` records cancel intent and aborts the Windows controller for the original
  attempt. An unconfirmed cancel remains `outcome_unknown`, is visible in UI copy, and is never
  retried automatically.

## Pairing Grants

The default pairing request now starts from `minimalPairingGrants(gatewayId)`: the existing
gateway-scoped read-only capabilities plus one `models.chat` grant. Read-only capabilities carry
`readOnly: true`; `models.chat` carries no read-only constraint. Unknown capabilities, wildcard
resources, and unsupported resource/constraint combinations are rejected before native enrollment.
The server capability table accepts the matching gateway-scoped `models.read` and `models.chat`
grant shapes and rejects unknown model capability IDs.

## Composition and Verification Boundary

`server/src/mobile/models/index.ts` exports `registerMobileModelGateway(runtime, options)`. It
creates or accepts one `ModelChatService`, registers the mobile protocol methods on
`runtime.registry`, and returns that same service for owner HTTP routes:

```ts
const modelChatService = registerMobileModelGateway(mobileRuntime, { database: db });
app.use("/api/model-gateway", createModelGatewayRouter({ chatService: modelChatService }));
```

`server/src/index.ts` performs that call immediately after constructing the production mobile
runtime and passes the returned service to the owner HTTP router, so both mobile protocol methods
and loopback owner routes share one `ModelChatService` and event hub. `gateway/runtime.ts`
supplies the server-derived gateway ID, identity resource authorizer, and disposer registry without
owning any model-specific parsing.
The hook registers its anonymous read-model adapter with the runtime disposer chain, so
`mobileRuntime.close()` releases replay relays, event subscriptions, recovery snapshots, and
prompt buffers.

The substitute boundary is an injected `DirectModelAdapter` in the server tests. It yields fixed
reasoning, text, usage, finish, and abort behavior inside the process; tests install a failing
global `fetch` guard and use dummy encrypted credentials in an in-memory SQLite database. No paid
or outbound model request is made.

Verification covers:

- paged catalog aggregation above 64 KiB, paged recovery above 64 KiB, prompt upload above 64 KiB
  and 16 KiB per-string limits, and chunked reasoning/text streaming above 16 KiB per upstream
  string;
- capability hiding by `models.read`/`models.chat`, narrow model/conversation/user/expiry scope
  denial, gateway-scoped positive access, secret-free responses, and the production registration
  hook with the shared service and close-time read-model disposal;
- duplicate operation dedupe, bounded `in_progress` polling, crash-interrupted ledger
  reconciliation to `outcome_unknown`, delayed-provider disconnect/resume, cursor replay/resync,
  and cancel without automatic billing retry;
- deterministic pre-dispatch receipt rejection (`chat_busy`) versus post-dispatch unknown, plus
  zero/single/maximum prompt inputs and surrogate-pair positions across every chunk boundary;
- route unmount/remount journal retention, terminal authorization disposal, negotiated revision
  mismatch refusal, active stream refusal, per-user terminal-relay eviction, listener
  reservation/release, prompt staging bounds, and per-user snapshot/page limits.

Run from the repository root in PowerShell 7:

```powershell
node --import tsx --test server/test/mobile-model-gateway.test.ts server/test/mobile-model-limits.test.ts server/test/mobile-model-production-hook.test.ts server/test/mobile-operation-ledger.test.ts
npm --prefix mobile test -- tests/gateway-model-client.test.ts tests/model-controller.test.ts tests/direct-assistant-session.test.ts tests/assistant-screen-model.test.ts
npm run typecheck
npm --prefix mobile run typecheck
npm run build
npm run check:lines
npm --prefix mobile run check:lines
npm run check:i18n
```

Real external-provider calls, paid billing behavior, physical devices, and production Relay/SSH
transport remain separate acceptance work. Substitute results are not presented as live-provider
evidence.
