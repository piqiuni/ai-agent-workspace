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
  timeout) requiring the `usage.read` grant. The handler fail-closes unless
  `auth.grantScopes` contains an unexpired `usage.read` scope for this request
  and `auth.gatewayId` is non-empty: the scope must bind the authenticated
  Gateway (`resource.kind === "gateway"` with matching id) or the allowed
  `usage` resource kind (`resource.kind === "usage"` with non-empty id). Missing
  scopes, empty gateway ids, expired grants, or out-of-scope resources fail
  with `forbidden`.
- request params are exactly `{ range: "today" | "7d" | "30d" | "all" }`;
  unknown/invalid params fail with `invalid_params`.

Responses are projected into the mobile `MobileUsageOverview` allowlist before
crossing the protocol boundary: owner/settings fields, timezone, daily series,
subscription windows, pricing metadata, raw errors, workspace paths, session
titles, and workspace labels are not part of the response. Free-text display
fields (`hostName`, `limitName`, `planType`, `model`) go through a positive
allowlist shared byte-for-byte with `mobile/src/features/usage/usageTextSafety.ts`:
the value is rejected if raw input contains any Unicode control/format/line/
paragraph separator (`\p{C}`, `\p{Zl}`, `\p{Zp}`); otherwise it is NFKC-normalized,
whitespace-collapsed, bounded, and accepted only if every character is a
Unicode letter/mark/number, ASCII space, or one of `. _ + - , & ' ( ) /`.
Everything else — including `:`, `@`, `\`, `%`, `?`, `#`, `~`, quotes,
brackets/braces, `=`, `;`, `$`, `^`, `*`, `|`, `!` — fails closed to fallback
(`Host`/`unknown`/`null`), covering opaque schemes, URLs/userinfo, emails and
handles, percent-encoded paths, Windows/POSIX/tilde paths, and control or
bidi/zero-width text in one rule. `/` is allowed only as a middle separator:
no leading/trailing slash or `//`, each segment must be a safe letter/mark/
number/`. _ + -` token, `.`/`..` segments and reserved system/path root names
(`workspace`, `workspaces`, `project(s)`, `home`, `users`, `user`, `etc`, `var`,
`tmp`, `opt`, `root`, `mnt`, `srv`, `private`, `app`, `usr`, `bin`, `lib`,
`proc`, `sys`, `dev`, `data`, etc.) are rejected, so names such as
`openai/gpt-4.1` and `meta-llama/Llama-3.3` survive while path-like labels do
not. Bare `localhost` labels, IPv4 literals (`127.0.0.1`), IPv6/bracket
addresses, and `host:port` are rejected (colon/brackets are not in the
allowlist); ordinary controlled host display names/domain-style labels such as
`Studio PC` or `gateway.example.com` are retained. Known secret-shaped labels
(`sk-…`, `Bearer …`, PEM markers, JWTs) remain rejected by a targeted secret
rule. Model labels with disallowed punctuation such as `qwen2.5-coder:32b` are
intentionally downgraded to `unknown`. Unsafe opaque IDs are replaced with
deterministic opaque IDs. Model costs keep
the original `nativeCostUsd` and `estimatedCostUsd`; rows containing both use
`costSource: "mixed"` without folding one source into the other. Unpriced models
remain `costSource: "unpriced"` with zero known cost and unknown cache-hit
rates remain `null`.

Budget rows must satisfy the owner math within rounding tolerance (absolute
USD tolerance based on six-decimal rounding,
`remainingUsd ≈ max(0, limit - usedUsd)`, percentage ratios, token remaining,
and the declared status threshold); contradictory rows fail closed instead of
being repaired. Sync metadata with `hostsSynced > hostsTotal` is rejected rather
than clamped. The complete response envelope (including the protocol response
wrapper) is budgeted to the 64 KiB control-message limit: when a valid
projection exceeds that budget, the larger of `byModel` and `quotas` is trimmed
deterministically from its tail (binary-searched prefix) and, if still needed,
the other array is trimmed as well; totals, `byProvider`, `byCost`, `budgets`,
and `syncMeta` are preserved. Trimming is explicit in the response via
`truncatedArrays` (subset of `["byModel", "quotas"]`), which drives the mobile
truncation warning instead of false empty-detail states. The adapter re-checks
the actual response envelope before returning it, and outputs that cannot fit
even after trimming fail closed.
Real aggregation/projection errors map to a generic `internal_error` with fixed
`mobile.error.usage_unavailable` and no owner error detail, while a range
mismatch or invalid owner overview fails closed instead of returning empty or
zero data.

The focused suites are `server/test/mobile-usage-projection.test.ts`,
`server/test/mobile-usage-projection-sanitization.test.ts`,
`server/test/mobile-usage-gateway.test.ts`,
`server/test/mobile-usage-protocol.test.ts`, and
`server/test/mobile-usage-source.test.ts` (synthetic isolated ledger; no real
provider, credential, or user data).

## Real templates read-only catalog

`server/src/mobile/templates` exposes the read-only prompt template catalog
projection from discovered local plugins (`discoverLocalPlugins`) filtered by
per-user enablement preferences (`readPluginEnablement` / `pluginEnabled`).
`createProductionMobileGatewayRuntime` registers
`server/src/mobile/protocol/templatesAdapter.ts` with the default
`GatewayMobileTemplatesReadModel`, advertising:

- capability `core.templates` (revision 1, `supported`);
- read-only method `templates.list` (revision 1, safety `read`, 15 s read
  timeout) requiring the `templates.read` grant. The handler fail-closes unless
  `auth.grantScopes` contains an unexpired `templates.read` scope bound to the
  authenticated Gateway (`resource.kind === "gateway"` with matching id) and
  non-empty `auth.gatewayId`. Missing scopes, empty gateway ids, expired
  grants, or out-of-scope resources fail with `forbidden`.
- request params must be an empty object `{}`; any key fails with
  `invalid_params`.

Responses are projected into the strict 6-field `MobilePromptTemplate`
allowlist (`id`, `title`, `description`, `category`, `prompt`,
`targetProvider`) wrapped in `{ templates, truncated }`: manifest metadata,
install directories, plugin IDs, permissions, `requires`, links, workflow
presets, status widgets, and diagnostics are stripped. Opaque template IDs are
deterministic SHA-256 hashes (`tpl-<16 hex>`) salted with a domain prefix,
plugin ID, and template ID. `claude-code` normalizes to `claude`; unsupported
providers and malformed/empty-after-sanitization templates are skipped
fail-closed. Text fields are sanitized against credentials, tokens, YAML/JSON
secrets, cookies, `file://` URLs, Windows/UNC/home/POSIX paths, and control
characters. Results are deterministically sorted, capped at 200 items, and
budget-trimmed via binary search so the full JSON-RPC response envelope fits
within 64 KiB (`truncated: true` whenever capped or trimmed). The adapter
re-checks the exact response envelope size before returning. Non-protocol
failures mask internal details behind `internal_error` with fixed
`mobile.error.templates_unavailable`.

The focused suites are `server/test/mobile-templates-projection.test.ts`,
`server/test/mobile-templates-protocol.test.ts`, and
`server/test/mobile-templates-gateway.test.ts`.

## Real Compose session creation

`server/src/mobile/compose` exposes the real mobile Compose targets read model
and session-creation application service. `createProductionMobileGatewayRuntime`
registers `server/src/mobile/protocol/composeAdapter.ts`, advertising:

- capability `core.compose` (revision 1, `supported`);
- read-only method `compose.targets` (revision 1, safety `read`, 15 s read
  timeout) requiring `sessions.read` (with unexpired `grantScopes` and strict
  `gatewayId`). Hosts are filtered by `hosts.read`, workspaces by
  `projects.read` and verified via `verifiedWorkspaceScope`, and assistants
  are emitted only when `models.read` is granted and a `ModelChatService` is
  attached (`attachModelChatService` / `modelChatService` option). Labels are
  sanitized against URLs, credentials, SSH targets, IPs, control/bidi chars,
  and raw filesystem paths; responses are capped and trimmed within 64 KiB
  with explicit `truncated: boolean`.
- operation method `sessions.create` (revision 1, safety `operation`) requiring
  the explicit write capability `sessions.create` (NEVER included in
  `minimalReadOnlyGrants` or `minimalPairingGrants`). Params strictly accept
  either `mode: "cli"` (`hostId`, `workspaceId`, `provider`, optional
  `modelId`/`initialPrompt` — no arbitrary `cwd`, shell args, or env vars) or
  `mode: "assistant"` (`assistantId`, optional `endpointId`/`modelId`/
  `initialPrompt`, requiring `sessions.create` on `gateway` plus `models.chat`
  on `gateway` or matching model). Real-time device/grant revocation checks run
  against `identityRepository` before creating a session and before sending
  `initialPrompt`. Partial failures after session creation return durable
  `outcome_unknown` preserving `resultRef` (`kind: "conversation" |
  "model_chat"`) so the SQLite ledger locks against replay.

The focused suites are `server/test/mobile-compose-targets.test.ts`,
`server/test/mobile-compose-protocol.test.ts`, and
`server/test/mobile-compose-gateway.test.ts`.
