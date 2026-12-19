# Sovrel Mobile

Native iOS/Android companion shell for the Windows Sovrel Gateway. This issue
(`#400`) intentionally stops at a buildable Expo/React Native shell: every
Gateway, Provider, model, approval, and transcript shown here is deterministic
fixture data. It does not connect to SSH, Relay, Windows APIs, or a model
provider.

## Product Boundary

- **Work**: Paseo-style host → workspace/worktree → session hierarchy with a
  prominent New action.
- **Inbox**: approvals, user input, unknown outcomes, and completions. Rows
  navigate to the authoritative session instead of approving locally.
- **Runs**: task state and host reachability are displayed as separate facts.
  There is no generic Retry.
- **More**: theme, low-risk future entries, and a fixture-state selector.
- **Session**: single-focus transcript, guarded Composer with compact
  Provider/model/permission selectors, attachments, share adapters, voice
  draft-only transcription, send/cancel/interrupt state handling, and
  one-at-a-time Inspector sheet for Changes, Terminal, Preview, and
  Orchestration.
- **Compose**: CLI Session and Direct Assistant choices, workspace selection,
  offline draft wording, and a preview-only submit action.

Ready, Loading, Offline, Empty, and Error fixtures can be selected under More.
Offline keeps a cached read-only view and disables writes. Error is never
presented as an authoritative empty result.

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

## Commands

```powershell
cd mobile
npm install
npm run typecheck
npm test
npm run check:lines
npm run check:i18n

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
- strict Work snapshot/event payload validation: unknown fields, missing or
  invalid nested values, unsafe IDs, and oversized collections are rejected
  before projection; malformed events trigger a controlled resync without
  mutating cached state; Gateway provider values remain the wire values
  `codex`, `claude-code`, and `agy`, normalized explicitly for the UI;
- Ready/Loading/Offline/Empty/Error scenario semantics and write lockout;
- Paseo workspace filtering, attention ordering, and run summaries;
- guarded Composer send/cancel/interrupt/rejected/unknown states with no
  automatic write replay and no offline send queue;
- attachment and voice fixture adapters with path/secret rejection, opaque
  upload and transcription handles, limits, sharing, cancellation, and
  draft-only voice transcription;
- keyboard avoidance, bottom safe-area, `keyboardShouldPersistTaps`, and
  phone-viewport geometry contracts;
- dark/light contrast gates and absence of unsafe local retry semantics.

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

`mobile-ci.yml` is unsigned. `mobile-release.yml` is manual and defaults to a
`dry_run` that uses an ephemeral Android test key and an unsigned iOS simulator
build. Store uploads require explicit inputs and protected GitHub Environments
for `google-play` or `app-store-connect`.
