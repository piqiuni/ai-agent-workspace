# Mobile Production Entry Matrix

Issue `#454` makes the production mobile bundle default to the authenticated
`GatewaySource` path. Empty results, offline/error states, missing cache scope,
missing capabilities, permission failures, and unknown outcomes must remain
explicit; none may silently select fixtures or `demoData`.

## Build Gate

`SOVREL_MOBILE_DEMO_PREVIEW` is unset by default and accepts only the exact value
`1`. `mobile/app.config.js` places the resulting boolean in
`expo.extra.demoPreviewEnabled`, and `AppShellProvider` starts with demo disabled.
Both `app.config.js` and `metro.config.js` use the same
`config/demoPreviewFlag.cjs` resolver (no trim/raw mismatch). The More selector
is rendered only when the explicit flag, the development-only runtime
`available` marker, and the root shell agree; malformed values are rejected by
both config entry points and cannot enable demo.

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
| Work | `app/(tabs)/index.tsx` | Work-only `GatewaySource` (`requirement: 'work'`) | Requires only `sessions.work.snapshot` + `sessions.work.follow`; a minimal `sessions.read` Gateway works without transcript/history methods; empty/offline/cached/permission/unsupported/incompatible/unknown/error are distinct | Explicit demo build only |
| Session | `app/session/[sessionId].tsx` | Work + Session `GatewaySource` (`requirement: 'session'`) | Requires work + transcript snapshot/history/follow; preserves Work-launch permission/unsupported/incompatible/unknown codes; terminal states clear retained transcripts and hide Reconnect | Explicit demo build only |
| Composer | `app/session/[sessionId].tsx` | Negotiated `core.sessions`/`core.attachments` | Snapshot/send/interrupt only when methods are negotiated; offline writes disabled; unknown writes fenced and never replayed | Explicit demo build only |
| Inbox | `app/(tabs)/inbox.tsx` | `inbox.snapshot` / `inbox.decide` / `inbox.respond` | Authoritative receipts, scoped recovery, and distinct offline/error/permission/unsupported/unknown states | Explicit demo build only |
| Runs | `app/(tabs)/runs.tsx` | `core.runs` (`runs.snapshot`, `runs.follow`, optional `runs.artifacts`) | Authoritative empty vs unsupported/unknown capability; cached offline is read-only; no generic retry | Explicit demo build only |
| Artifacts | `src/features/runs/RunDetailModal.tsx` | `runs.artifacts` through the active Gateway handle | Task-scoped controlled diffs/media/services; unavailable, large, expired, permission, and out-of-scope failures stay explicit | Explicit demo build only |
| Direct Assistant | `app/assistant.tsx` | `core.models` + `core.direct-chat` | streaming, cancellation, recovery and unknown-send locks; catalog permission/unsupported/incompatible/offline/unknown stay distinct | Explicit demo build only |
| More | `app/(tabs)/more.tsx` | `GatewaySource`, device-local settings, and explicit unavailable rows | Connection/status and offline data management use real state; demo selector absent in production | Explicit demo build only |
| Usage | `app/usage.tsx` | `core.usage` (`usage.overview`, grant `usage.read`) through the negotiated Gateway handle | Authoritative, 64 KiB-bounded read-only `MobileUsageOverview` drives `MobileUsageController`/`UsageSummaryView`; empty/offline/permission-denied/unsupported/revoked/auth-rejected/incompatible/timeout/unknown/error stay distinct; mixed model costs stay separate; missing/unauthorized/incompatible capabilities remain explicit unavailable; no fixture fallback | Explicit demo build only |
| Templates | `app/templates.tsx` | `core.templates` (`templates.list`, grant `templates.read`) through the negotiated Gateway handle | Authoritative, 64 KiB-bounded read-only `{ templates, truncated }` catalog drives `MobileTemplateController`/`TemplateCatalogView` with draft-only local insert; empty/truncated/offline/permission-denied/unsupported/revoked/auth-rejected/incompatible/timeout/unknown/error stay distinct; terminal errors clear cached templates; no fixture fallback | Explicit demo build only |
| Settings | `app/settings.tsx` | AppShell-owned device-local `expo-secure-store` controller | Stored theme/language apply on cold AppShell start; More theme changes and Settings writes share the same persisted controller and validation; no fixture storage | Explicit demo build only |
| Compose | `app/compose.tsx` | `core.compose` (`compose.targets` with `sessions.read`, `sessions.create` with explicit `sessions.create`) | Real hosts/workspaces/assistants with per-entry grant filtering, workspace verification, explicit write-grant denial, `#453` pending journal lock (no auto-replay), `operations.status` reconciliation, draft preserved on error/`outcome_unknown` and cleared only on confirmed receipt, authoritative navigation to `/session/:id` or `/assistant?chatId=...` | Explicit demo build only |
| Services | `app/(tabs)/more.tsx` | **Unavailable** | Disabled, non-interactive row labeled pending/outside current scope; explicitly outside `#414` with no `#414` link | Not applicable |
| Diagnostics | `app/(tabs)/more.tsx` | **Unavailable** | Disabled, non-interactive row labeled pending/outside current scope; explicitly outside `#414` with no `#414` link | Not applicable |

Services and Diagnostics never render an empty or success state in production
and remain pending outside the current `#414` scope without pointing to that
issue. Usage, Templates, and Compose are no longer unavailable placeholders: in
`real-ready`, Usage requires `core.usage` / `usage.overview` (`usage.read`),
Templates requires `core.templates` / `templates.list` (`templates.read`), and
Compose requires `core.compose` / `compose.targets` (`sessions.read`) plus
explicit `sessions.create` grant for creation (never requested in default
pairing grants), rejecting fixture/demo data unless the explicit demo build flag
is enabled.

## State Rules

- `real-ready` is accepted only after protocol identity and capability validation.
  Missing methods return `not-ready(unsupported)`; revision/safety mismatches
  return `not-ready(incompatible)`; `support: 'unknown'` returns
  `not-ready(unknown)` in both Session and Runs instead of being collapsed into
  unsupported.
- Authoritative empty data renders an empty state. Request failures, malformed
  responses, and dropped streams never become empty or fixture data.
- Missing or invalid `userScope` degrades cache policy to `do-not-persist`; it
  does not alter the selected data source.
- Permission-denied, unsupported, incompatible, offline, revoked/auth-rejected,
  unknown, and generic error outcomes have distinct screen presentation and
  recovery actions.
- Usage accepts only the allowlisted `MobileUsageOverview` projection from
  `usage.overview`; missing `core.usage`, missing `usage.overview` without a
  grant, wrong revision/safety, `support: 'unknown'`, permission failures,
  forbidden/expired/missing grant scopes, request-level revoked/auth-rejected/
  incompatible/deadline failures, and invalid payloads never become empty/zero
  or fixture data. Authoritative empty data alone renders the empty state. The
  Gateway budget-trims oversized valid arrays deterministically to keep the
  complete response inside the 64 KiB control limit and reports the trimmed
  arrays through `truncatedArrays` so the mobile view warns about missing
  detail instead of showing a false empty-detail state; it rejects inconsistent
  budget math or `hostsSynced > hostsTotal` instead of repairing owner data.
  Free-text fields use a shared positive allowlist (NFKC-normalized Unicode
  letters/marks/numbers, spaces, limited safe punctuation and restricted `/`
  segments; no `:`, `@`, `\`, `%`, `?`, `#`, quotes, controls, endpoint
  literals, or reserved path roots) and fall back to `Host`/`unknown`/`null`
  when disallowed; mobile validator rejects raw values and accepts the fallback.
- Terminal Session failures from Work launch or transcript requests clear
  retained transcript rows and do not expose Reconnect; Runs preserves
  `GatewaySourceError(code='unknown')` as phase `unknown` with `source_unknown`.
- Write paths retain `#517`, `#521`, `#522`, and `#524` fencing: operation IDs,
  scope partitions, unknown-write locks, and no automatic replay remain intact.

## Automated Evidence (V1–V4 substitute boundary)

`mobile/tests/production-entry-matrix.test.ts` covers:

- every row in the executable matrix and every production app route;
- recursive production import-graph traversal with Metro aliases mapped to the
  fixture-free runtime, asserting no `demoData`/fixture module enters the graph;
- default-off and invalid demo flag handling, shared app/Metro normalization
  (`" 1 "` rejected by both), and runtime availability agreement between More
  demo UI and production Metro aliases;
- inert production demo runtime for Gateway, Runs, Inbox, Direct Assistant, and
  Compose;
- isolated Gateway connection through fake native/Relay/E2EE/protocol adapters
  with controlled Host/Provider responses for Work, Session, Inbox, Runs,
  Artifacts, Direct Assistant, and Usage;
- Work-only minimal `sessions.read` capability versus Session full requirement;
- empty, offline, unknown/error, permission-denied, unsupported capability,
  `support: 'unknown'`, and missing-scope outcomes;
- Session Work-launch error preservation, terminal transcript clearing, and
  no-Reconnect terminal presentation; Runs unknown error preservation;
- SecureStore controller cold-start preference application and shared
  More/Settings persistence;
- explicit device-local Settings;
- `mobile/tests/compose-real-gateway.test.ts` covers `core.compose` capability
  negotiation (separate read vs write grant denial), all error/empty/truncated/
  offline/revoked/auth-rejected/timeout/unknown states, `#453` pending journal
  hydration blocking auto-replay, read-only `operations.status` reconciliation,
  draft preservation on error/`outcome_unknown` and clearing only on confirmed
  `completed`, explicit dismiss issuing a new `operationId`, authoritative
  navigation formatting, and zero fixture imports in production runtime.
  Server compose suites cover per-user isolation, per-entry grant filtering,
  workspace verification, label sanitization, 64 KiB budget truncation, strict
  params validation, live revocation, durable idempotent replay, fingerprint
  mismatch, and partial-failure `outcome_unknown` preserving `resultRef`.
- `mobile/tests/templates-real-gateway.test.ts` covers the negotiated
  `core.templates` capability, `templates.list` empty-params request, strict
  envelope validation, real client error mapping including
  revoked/auth-rejected/incompatible/timeout, terminal cache clearing and
  draft-selection blocking, `truncated` notices, `GatewayTemplatesSession`
  lifecycle/fencing, draft-only insert, and inert production demo runtime.
  Server template suites additionally cover per-user enablement isolation,
  opaque deterministic IDs, secret/path sanitization, 200-item and 64 KiB
  envelope truncation, grant-scope fail-closed behavior, abort handling, and
  device revocation.
- `mobile/tests/usage-real-gateway.test.ts` covers the negotiated `core.usage`
  capability, `usage.overview` request/range handling, real client error
  mapping including revoked/auth-rejected/incompatible/timeout,
  empty/invalid/permission/unsupported/unknown/generic-error/offline
  distinction, `GatewayUsageSession` lifecycle/fencing, and inert production
  demo runtime for Usage. Server usage suites additionally cover strict text
  redaction variants, the 64 KiB envelope budget, mixed model cost sources,
  invalid budget/sync metadata, grant-scope fail-closed behavior, concurrent
  calls, and cancellation.

The production bundle gate is `mobile/scripts/check-production-bundle.mjs`
(`npm run check:production-bundle -- <dir...>`). It requires external Metro
source maps, inspects the actual resolved module graph (covering static imports,
`require`, and dynamic imports) with structural demo/fixture path rejection, and
also scans bundle files for fixture identifiers or sample markers. The mobile
CI workflow exports Android/iOS with `--source-maps external` and runs the gate
after both exports.

## Reproduction

```powershell
Set-Location mobile
npm ci
npm run typecheck
npm test
npm run test:release
npm run check:lines
npm run check:i18n
npx expo export --platform android --output-dir dist-ci/android --source-maps external
npx expo export --platform ios --output-dir dist-ci/ios --source-maps external
npm run check:production-bundle -- dist-ci/android dist-ci/ios
```

This evidence is V1–V4 substitute evidence only: no physical Android/iOS
device, installed signed build, real paid Provider, personal credential, live
deployment, or real Windows Host was used. Those V5 checks remain separate
acceptance/deployment work.
