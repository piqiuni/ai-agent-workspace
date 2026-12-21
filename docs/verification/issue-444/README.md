# Issue #444 Host status remediation evidence

Tested code/test commit: `d9cf53c1faae32dcaac9562185b07b34badc50be`

Environment:

- Windows `10.0.26300.0`
- PowerShell `7.6.11`
- Node `v24.13.0`
- npm `11.6.2`
- headless Edge/Chromium through `playwright-core`

## Commands

```powershell
node --import tsx --test web/test/issue-431-host-status.test.ts
npx tsc -p web/tsconfig.json --noEmit
node scripts/check-source-lines.mjs
npm run check:i18n
git show --check HEAD
```

Results on the tested commit:

- Browser/unit test file: 3 passed, 0 failed, 0 skipped.
- Web TypeScript check: passed.
- Source-line gate: passed, 1252 files scanned, 800-line limit.
- Strict i18n gate: passed, 0 unmigrated user-facing strings.
- Commit whitespace check: passed.

## Observed behavior

- HTTP 200 telemetry responses with `stale`, `offline`, `error`, or
  `unsupported` are no longer recorded as successful jobs. The fixture's
  offline response renders the localized offline state with a retained last
  success time and visible retry/skip actions.
- HTTP 200 host probes with `ok: false` render a retryable failure. A held
  first probe can be skipped; retrying it surfaces the returned unreachable
  failure instead of success.
- HTTP 200 Provider probes with `availability: missing` and
  `cli-missing`, `cli-not-executable`, `not-configured`, or `unsupported-host`
  derive an error phase, including for cached matrix rows. Per-Provider
  retry/skip controls remain available, while an unrelated Provider and Host
  retain their own states.
- A held remote telemetry request does not block first paint, the local Host,
  host actions, or per-Provider controls.
- Long CPU model text stays clipped inside its metric tile at 390 px and does
  not grow the card.
- The browser audit covers 1440, 640, and 390 px in light and dark themes and
  asserts no page/card overflow, button containment, aligned header controls,
  and equal card heights for the two Hosts.

## Screenshots

- [nodes-1440.png](nodes-1440.png): aligned two-Host success state at 1440 px.
- [nodes-640.png](nodes-640.png): aligned two-Host success state at 640 px.
- [nodes-390.png](nodes-390.png): narrow layout at 390 px.
- [slow-loading-1440.png](slow-loading-1440.png): one Host is loading while the
  other Host and page actions remain usable.
- [skipped-390.png](skipped-390.png): skipped probe/telemetry/Provider states
  retain retry actions at 390 px.
- [timeout-390.png](timeout-390.png): a 504 telemetry timeout remains retryable
  instead of being hidden by the earlier skipped state.
- [failures-offline-640.png](failures-offline-640.png): offline telemetry,
  unreachable host probe, skipped Provider, and missing-CLI Provider states on
  one card at 640 px.
- [long-cpu-390.png](long-cpu-390.png): long CPU model text remains contained.

## Evidence boundary

The browser suite uses a local Vite server, an ephemeral loopback port, and
sanitized `/api` fixtures with fictional Host names and an `.invalid` SSH
target. It does not access real Hosts, credentials, user project data, model
providers, or paid quotas. This is V3 fixture-driven browser evidence plus
V1/V2 type and contract checks; it is not V4 real Gateway/SSH verification or
V5 installed-device acceptance.
