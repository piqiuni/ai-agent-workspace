# Sovrel Mobile

Native iOS/Android companion shell for the Windows Sovrel Gateway. Production
starts in `real-not-ready` and never selects fixture data automatically.
Transport, model, work, and offline slices are added behind explicit adapters
without introducing a WebView or sharing the desktop React DOM.

## Product Boundary

- **Work**: Paseo-style host → workspace/worktree → session hierarchy with a
  prominent New action.
- **Inbox**: approvals, user input, unknown outcomes, and completions. Rows
  navigate to the authoritative session instead of approving locally.
- **Runs**: desktop-aligned task states, Host reachability, and evidence
  freshness are projected as separate facts. Delegation and AGY Swarm summaries
  are read-only. There is no generic Retry.
- **More**: theme controls, device-local light Settings, explicit
  unavailable Usage/Templates rows, and disabled Services/Diagnostics entries.
  Demo-state selectors exist only in an explicit development demo build.
- **Session**: single-focus transcript, guarded Composer with compact
  Provider/model/permission selectors, attachments, share adapters, voice
  draft-only transcription, send/cancel/interrupt state handling, and
  one-at-a-time Inspector sheet for Changes, Terminal, Preview, and
  Orchestration.
- **Compose**: production shows explicit unavailable guidance because
  new-session creation is not exposed by the mobile protocol yet; CLI Session
  and Direct Assistant choices remain preview-only in an explicit demo build.

Ready, Loading, Offline, Empty, and Error fixtures are available only when
`SOVREL_MOBILE_DEMO_PREVIEW=1` is set for a development/demo build and More
selects simulation explicitly. Offline keeps a cached read-only view and
disables writes. Error is never presented as an authoritative empty result.

## Route Manager Contract

`src/transport/routes/routeManager.ts` admits one lifecycle transition at a
time. Overlapping connect, switch, or transport-recovery calls return
`transition_in_progress`; only one data session may hold an unconfirmed close
handle. A candidate is committed only while its transition token is current.
Disposal is a permanent fence shared by concurrent callers: it aborts the
pending dial signal, bounds waits and closes with `disposeTimeoutMs`, and keeps
failed close handles for an explicit retry instead of promoting a candidate.
Each session handle has one cached `close()` Promise, so timeout retries observe
the original close rather than invoking it concurrently. A connector result is
registered in that close registry immediately, before validation or resync, so
disposal can still reach it when a candidate adapter ignores cancellation.

An active route switch invalidates capability-dependent UI immediately.
`capabilityDigest`, `capabilitiesReady`, and `capabilityRevision` are published
in manager state after the session and resync snapshots agree on the digest.
Concurrent active resyncs share one request per session generation, so a late
response cannot overwrite a newer route cursor or clear its resync flag. Route
connectors and resync adapters must accept and honor the required AbortSignal;
dispose/switch cancel and observe active resync before closing the session, and
a gap that arrives during a snapshot invalidates that snapshot.
Writes marked in-flight or `outcome_unknown` continue to block automatic route
migration and never trigger replay.

## Runs Projection

`src/features/runs/` is a deterministic read-only projection over a resumable
`core.runs` read model. It validates public fields strictly, rejects secret-like
or absolute-path content, and preserves cursor ordering with one controlled
resync on a gap, epoch change, or malformed event.

- Task states match the desktop Task Center vocabulary: `queued`, `running`,
  `waiting_approval`, `cancel_requested`, `succeeded`, `failed`, `stopped`, and
  `outcome_unknown`. Unknown wire states fail closed as readable
  `outcome_unknown` rows and are never treated as complete.
- Host availability (`reachable`, `offline`, `unknown`) and source freshness
  (`live`, `recent`, `stale`, `unknown`) remain independent of task state.
- Task actions only survive projection for a reachable running delegation when
  the Gateway explicitly supports cancellation, the action appears in
  `allowedActions`, and evidence is fresh. The mobile projection drops HTTP
  paths, marks the action as requiring confirmation, and never renders it in the
  read-only detail sheet. Failed, stopped, offline, stale, and unknown rows expose
  no retry or cancel action.
- Delegation summaries derive the same task semantics from plan, queue, and
  runtime evidence. They contain no prompt, filesystem root, diff, or mutation
  action.
- Swarm summaries derive `live`, `ended`, or `unknown` from the owning session
  status. Inactive or unknown sessions cannot report live workers, and a full
  plan count is never promoted into task completion.
- Snapshots distinguish `unsupported`, `unknown`, non-authoritative empty, and
  authoritative empty capability results. Offline or failed refreshes keep only
  a clearly labeled cached read-only snapshot; authorization loss clears it.

Issue `#451` binds `RunsScreen` to the authenticated `GatewaySource`: only an
explicit demo selection uses fixtures, while real mode calls `runs.snapshot`,
`runs.follow`, and `runs.artifacts` through the negotiated protocol handle.
Task details reuse the controlled `ArtifactChangesPanel` and
`ArtifactPreviewPanel` for the same task, with explicit feedback for large,
binary, expired, unavailable, or out-of-scope content and no automatic open or
generic retry. See `docs/runs-artifacts.md`.

## Offline Data And Reconnect

Issue `#407` adds scoped offline foundations under `src/features/cache/` and
`src/features/drafts/`:

- Gateway/user partitions with explicit `do-not-persist` or native
  `encrypted-at-rest` policy; the JS-only shell defaults to memory-only and
  never claims encrypted persistence without a native keystore adapter.
- Bounded read-model cache and drafts with deterministic eviction, strict JSON
  validation, secret/cookie/SSH-key/absolute-path rejection, and stable errors.
- Authenticated resync that replaces a read-only snapshot only after validation
  and never sends or replays writes.
- Manual local drafts with no queued-write fields, plus durable
  `manual_recovery_required` records for unknown writes.
- Unified `OfflineDataController` with `clearScope` / `clearAll`. Compose can
  save a local draft while offline, and **More → Offline data → Clear offline
  data** clears cache, drafts, and recovery records for the active scope.

See [`docs/offline.md`](docs/offline.md) for schemas, limits, error codes, UI
boundaries, and verification details.

## Stack

Versions were checked against the official Expo SDK 58 template packages before
installation:

- Expo 58.1.4, Expo Router 58.1.1, React Native 0.88.2, React 19.3.0
- TypeScript 6.0.3
- `lucide-react-native` icons and `react-native-svg`
- Expo Development Build workflow; the production security/SSH plugins will
  require a custom native build rather than Expo Go

The app contains no WebView and does not import the existing desktop React DOM
or CSS.

## Gateway Data Source

The root provider exposes `GatewaySource` from `src/features/connect`:
`demo`, `real-not-ready(reason)`, and `real-ready(connection)`. Only the ready
handle can issue typed requests or open ACK/resync-aware streams. It carries
the full Gateway/device/connection epoch and capability method revisions and
safety, plus an explicit trusted read-only cache scope bound to the Gateway's
opaque authenticated `userScope` or `do-not-persist`. Operation methods require
an operation ID and ambiguous post-dispatch loss becomes outcome-unknown.
Unpaired idle is real-not-ready; demo requires explicit selection and the More
preview selector is unavailable while real-ready. The production export resolves
the demo runtime aliases to fixture-free stubs; see
[`../docs/mobile/production-entry-matrix.md`](../docs/mobile/production-entry-matrix.md).
Declined, revoked, incompatible, offline, and transport-failure states remain
real and never fall back to simulation. See
[`docs/gateway-source.md`](docs/gateway-source.md).

## Commands

```powershell
cd mobile
npm install
npm run typecheck
npm test
npm run check:lines
npm run check:i18n
npx expo export --platform android --output-dir dist-ci/android --source-maps external
npx expo export --platform ios --output-dir dist-ci/ios --source-maps external
npm run check:production-bundle -- dist-ci/android dist-ci/ios

# Native development; requires local Android/iOS toolchains.
npm run prebuild
npm run android
npm run ios
```

`npm run start` starts Metro for an installed Development Build. `npm run
start:go` is useful only for JS-only shell review.

## Verification Scope

The deterministic tests cover:

- four durable root destinations and session route validation;
- More-page route reachability and back behavior for read-only Usage, draft-only
  Templates, and allowlisted Settings, while Services/Diagnostics remain
  explicitly pending;
- strict Work snapshot/event payload validation: unknown fields, missing or
  invalid nested values, unsafe IDs, and oversized collections are rejected
  before projection; malformed events trigger a controlled resync without
  mutating cached state; Gateway provider values remain the wire values
  `codex`, `claude-code`, and `agy`, normalized explicitly for the UI;
- real Gateway-backed Work tree and session bindings over negotiated
  `sessions.work.*` / `sessions.*` methods, including authoritative empty,
  offline cached, revoked, cursor replay, epoch/resync, and backward transcript
  paging states;
- Ready/Loading/Offline/Empty/Error scenario semantics and write lockout;
- Paseo workspace filtering, attention ordering, and run summaries;
- guarded Composer send/cancel/interrupt/rejected/unknown states with no
  automatic write replay and no offline send queue;
- real-ready Composer snapshot, send, interrupt, incremental SHA-256, staged
  ADR 0038 binary attachment frames, range/status verification, capability
  truth, and unknown-finalize lockout through the negotiated Gateway transport;
- attachment and voice fixture adapters with path/secret rejection, opaque
  upload and transcription handles, limits, sharing, cancellation, and
  draft-only voice transcription;
- keyboard avoidance, bottom safe-area, `keyboardShouldPersistTaps`, and
  phone-viewport geometry contracts;
- Runs snapshot validation, task/delegation/Swarm projection semantics, safe
  action gating, unknown-state handling, cursor resync, cached offline recovery,
  capability/error states, and real Gateway `runs.snapshot` / `runs.follow`
  plus optional advertised `runs.artifacts` binding with task-scoped controlled
  previews;
- dark/light contrast gates and absence of unsafe local retry semantics;
- offline partitions, injected encrypted-storage persistence, encryption
  boundary, resync,
  cache/draft limits, scoped clearing, manual recovery, and no-auto-send flows.

Read-only usage/quota projection, sanitized template selection, and allowlisted
light settings are documented in
[`../docs/mobile/usage-templates-settings.md`](../docs/mobile/usage-templates-settings.md).
Their deterministic tests cover honest native/estimated/unpriced states,
secret/path rejection, draft-only template selection, and persisted preference
boundaries.

This issue does not verify real iOS/Android rendering, device storage, APNs/FCM,
SSH, E2EE, native picker/microphone/share permissions, accessibility readers,
or store packaging. Those belong to the dedicated acceptance Issues after the
transport and protocol foundations land.

The mobile Composer contract, protocol seam, and remaining device boundaries
are documented in [`docs/composer.md`](docs/composer.md).

## Release Engineering

Release metadata, signing, APK/AAB/IPA checksum and manual store-upload
boundaries are documented in [`../docs/mobile/release.md`](../docs/mobile/release.md).

```powershell
npm run test:release
npm run release:metadata -- --build-number 42
```

`mobile-ci` is unsigned and validates release metadata in preview mode without
release monotonicity. Manual `mobile-release` defaults to `dry_run=true` and
builds unsigned Android APK/AAB test artifacts plus an unsigned iOS simulator
archive without signing secrets. Signed candidates require `dry_run=false`,
protected `android-release-signing` / `ios-release-signing` environments,
pinned certificate digests, and durable `mobile/scripts/release-lineage.json`.
Store uploads require explicit publish inputs and protected `google-play` /
`app-store-connect` environments.
