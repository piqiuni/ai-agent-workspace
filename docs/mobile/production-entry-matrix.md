# Mobile Production Entry Matrix

Issue `#454` makes the production mobile bundle default to the authenticated
`GatewaySource` path. Empty results, offline/error states, missing cache scope,
missing capabilities, permission failures, and unknown outcomes must remain
explicit; none may silently select fixtures or `demoData`.

## Build Gate

`SOVREL_MOBILE_DEMO_PREVIEW` is unset by default and accepts only the exact value
`1`. `mobile/app.config.js` places the resulting boolean in
`expo.extra.demoPreviewEnabled`, and `AppShellProvider` starts with demo disabled.
The More selector is rendered only when both the explicit demo build flag and the
development-only runtime are present.

`mobile/metro.config.js` resolves two aliases:

- `@sovrel-mobile-demo/runtime`
- `@sovrel-mobile-demo/ui`

In a normal production export they resolve to `productionRuntime.ts` and
`uiProductionRuntime.ts`, which contain no fixture imports and return no demo
data. Setting `SOVREL_MOBILE_DEMO_PREVIEW=1` explicitly selects `runtime.ts` and
`uiRuntime.ts` for a development/demo build. A missing, malformed, or unexpected
flag cannot enable demo data.

## Entry Matrix

| Entry | Route / module | Production backend | Real-mode behavior | Dev demo boundary |
| --- | --- | --- | --- | --- |
| Connect | `app/connect.tsx` | Gateway pairing/connection | Connection metadata, pairing, and route state remain real; revocation never falls back | Not applicable |
| Work | `app/(tabs)/index.tsx` | `GatewaySource` via `createMobileGatewaySource` | `sessions.work.snapshot` + `sessions.work.follow`; empty/offline/cached/permission/unsupported/incompatible/unknown/error are distinct | Explicit demo build only |
| Session | `app/session/[sessionId].tsx` | Work + Session `GatewaySource` | Work/transcript snapshots, history, ACK/resync; missing methods fail closed as unsupported/incompatible | Explicit demo build only |
| Composer | `app/session/[sessionId].tsx` | Negotiated `core.sessions`/`core.attachments` | Snapshot/send/interrupt only when methods are negotiated; offline writes disabled; unknown writes fenced and never replayed | Explicit demo build only |
| Inbox | `app/(tabs)/inbox.tsx` | `inbox.snapshot` / `inbox.decide` / `inbox.respond` | Authoritative receipts, scoped recovery, and distinct offline/error/permission/unsupported/unknown states | Explicit demo build only |
| Runs | `app/(tabs)/runs.tsx` | `core.runs` (`runs.snapshot`, `runs.follow`, optional `runs.artifacts`) | Authoritative empty vs unsupported/unknown capability; cached offline is read-only; no generic retry | Explicit demo build only |
| Artifacts | `src/features/runs/RunDetailModal.tsx` | `runs.artifacts` through the active Gateway handle | Task-scoped controlled diffs/media/services; unavailable, large, expired, permission, and out-of-scope failures stay explicit | Explicit demo build only |
| Direct Assistant | `app/assistant.tsx` | `core.models` + `core.direct-chat` | streaming, cancellation, recovery and unknown-send locks; catalog permission/unsupported/incompatible/offline/unknown stay distinct | Explicit demo build only |
| More | `app/(tabs)/more.tsx` | `GatewaySource`, device-local settings, and explicit unavailable rows | Connection/status and offline data management use real state; demo selector absent in production | Explicit demo build only |
| Usage | `app/usage.tsx` | **Unavailable in production** | `ProductionEntryState` explicitly says no production adapter exists; no empty/success rendering; tracks `#414` | Explicit demo build only |
| Templates | `app/templates.tsx` | **Unavailable in production** | `ProductionEntryState` explicitly says no production adapter exists; no sample list or draft target; tracks `#414` | Explicit demo build only |
| Settings | `app/settings.tsx` | Device-local `expo-secure-store` | Theme/language/route preferences use real device storage and existing secret/path/desktop-only validation; no fixture storage | Explicit demo build only |
| Compose | `app/compose.tsx` | **Unavailable in production** | New-session creation has no production mobile protocol yet, so real mode shows explicit unavailable guidance and no `demoData` targets | Explicit demo build only |
| Services | `app/(tabs)/more.tsx` | **Unavailable** | Disabled, non-interactive row labeled pending/outside current scope; tracks `#414` | Not applicable |
| Diagnostics | `app/(tabs)/more.tsx` | **Unavailable** | Disabled, non-interactive row labeled pending/outside current scope; tracks `#414` | Not applicable |

Usage, Templates, Compose, Services, and Diagnostics never render an empty or
success state in production. The `#414` rows retain the original ticket
reference in the matrix and in the unavailable state, while Services and
Diagnostics remain outside the current `#414` scope.

## State Rules

- `real-ready` is accepted only after protocol identity and capability validation.
  Missing work/session methods return `not-ready(unsupported)`; revision or
  safety mismatches return `not-ready(incompatible)`.
- Authoritative empty data renders an empty state. Request failures, malformed
  responses, and dropped streams never become empty or fixture data.
- Missing or invalid `userScope` degrades cache policy to `do-not-persist`; it
  does not alter the selected data source.
- Permission-denied, unsupported, incompatible, offline, revoked/auth-rejected,
  unknown, and generic error outcomes have distinct screen presentation and
  recovery actions.
- Write paths retain `#517`, `#521`, `#522`, and `#524` fencing: operation IDs,
  scope partitions, unknown-write locks, and no automatic replay remain intact.

## Automated Evidence (V1–V4 substitute boundary)

`mobile/tests/production-entry-matrix.test.ts` covers:

- every row in the executable matrix and every production app route;
- recursive production import-graph traversal with Metro aliases mapped to the
  fixture-free runtime, asserting no `demoData`/fixture module enters the graph;
- default-off and invalid demo flag handling;
- inert production demo runtime for Gateway, Runs, Inbox, Direct Assistant, and
  Compose;
- isolated Gateway connection through fake native/Relay/E2EE/protocol adapters
  with controlled Host/Provider responses for Work, Session, Inbox, Runs,
  Artifacts, and Direct Assistant;
- empty, offline, unknown/error, permission-denied, unsupported capability, and
  missing-scope outcomes;
- explicit unavailable Usage/Templates/Compose states and device-local Settings.

The production bundle gate is `mobile/scripts/check-production-bundle.mjs`
(`npm run check:production-bundle -- <dir...>`). It scans every file in an Expo
export and fails on fixture identifiers or sample Host/session markers. The
mobile CI workflow runs it after Android and iOS exports.

## Reproduction

```powershell
Set-Location mobile
npm ci
npm run typecheck
npm test
npm run test:release
npm run check:lines
npm run check:i18n
npx expo export --platform android --output-dir dist-ci/android
npx expo export --platform ios --output-dir dist-ci/ios
npm run check:production-bundle -- dist-ci/android dist-ci/ios
```

This evidence is V1–V4 substitute evidence only: no physical Android/iOS
device, installed signed build, real paid Provider, personal credential, live
deployment, or real Windows Host was used. Those V5 checks remain separate
acceptance/deployment work.
