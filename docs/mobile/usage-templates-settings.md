# Mobile Usage, Templates, and Light Settings

Issue #414 adds the mobile feature layer for read-only usage and quota
summaries, sanitized prompt templates, and lightweight device preferences. The
implementation follows ADR 0028, ADR 0037, and ADR 0040: Windows remains the
authority for usage synchronization, pricing, budgets, credentials, plugin
installation, and machine configuration.

## Feature Boundaries

### Usage and quotas

`mobile/src/features/usage/` exposes a public, read-only mobile projection:

- `MobileUsageGatewayClient` has only `readOverview(range)`. There is no mobile
  sync, pricing override, budget editor, or settings write method.
- `validateMobileUsageOverview` strictly validates the public projection,
  including cost-source consistency (including honest `mixed` model rows that
  preserve both native and estimated USD), quota window percentages, budget math
  relations within rounding tolerance, budget status thresholds, opaque IDs,
  bounded arrays, and text safe for display. Display text uses a shared positive
  allowlist: raw Unicode control/format/line separators are rejected, then NFKC
  normalization must contain only Unicode letters/marks/numbers, ASCII spaces,
  and `. _ + - , & ' ( ) /`; `/` is restricted to middle safe-token segments and
  rejects `.`/`..` plus reserved root names. This rejects raw owner fields,
  URLs/schemes/userinfo (`:`, `@`, `\`, `%`, `?`, `#`, quotes, etc.), paths,
  emails/handles, `localhost`, IPv4 literals, and control/bidi/zero-width text
  in one rule; `qwen2.5-coder:32b` style labels fail closed to `unknown` while
  normal labels like `gpt-5.2`, `openai/gpt-4.1`, `Studio PC`, `中文模型名` pass.
  Secret-shaped labels remain rejected by a targeted secret rule.
- `projectMobileUsage` keeps cost sources separate: native reported USD,
  estimated API USD, subscription API-equivalent estimate, unpriced usage, and
  mixed model rows (both native and estimated amounts preserved). Unpriced rows
  carry `amountUsd: null`; mobile UI renders them as unknown, not `$0`.
- `MobileUsageController` distinguishes `loading`, `ready`, `empty`, `stale`,
  `offline`, `error`, `permission-denied`, `unsupported`, `revoked`,
  `auth-rejected`, `incompatible`, `timeout`, and `disposed`. Malformed or
  unknown responses are never converted into empty or zero usage, and a failed
  refresh keeps the last confirmed snapshot only as explicit `stale` state.
  Request-level revoked, auth-rejected, incompatible, and deadline errors map to
  those explicit phases instead of collapsing into a generic error.
- `UsageSummaryView` shows token totals, cache-hit unknown state, honest cost
  rows, unpriced session/token warnings, mixed model-source warnings, provider
  native quota windows, monthly budgets, sync freshness, and an explicit
  read-only footer, plus distinct revoked/auth-rejected/incompatible/timeout
  states.
- The Gateway enforces the 64 KiB control-frame budget on the complete response
  envelope. Oversized valid projections deterministically trim the larger of
  `byModel`/`quotas` from the tail while preserving totals, providers, cost
  breakdown, budgets, and sync metadata; trimming is reported explicitly via
  `truncatedArrays` (`byModel`/`quotas`), and `UsageSummaryView` shows a
  truncation warning instead of claiming that unpriced/mixed/quota details are
  absent. Malformed owner data fails closed. The mobile validator requires
  `truncatedArrays` and keeps strict bounded-array limits; it never converts
  invalid payloads into empty/zero data.

The mobile public projection intentionally omits daily series, session titles,
workspace paths, synchronization controls, pricing overrides, remote pricing
URLs, speed-panel settings, and Relay quota administration. The Gateway adapter
must map owner responses into this allowlist before crossing the mobile
protocol boundary.

### Sanitized templates

`mobile/src/features/templates/` treats prompt templates as untrusted public
content:

- The public template shape is limited to `id`, `title`, `description`,
  `category`, `prompt`, and `targetProvider`.
- `sanitizeTemplateText` recursively sanitizes valid JSON containers and
  escaped JSON wrappers anywhere in mixed text with span-preserving edits,
  including nested escaped JSON, while preserving untouched prefixes, suffixes,
  keys, formatting, large integers, and exponent literals; invalid nested JSON
  fails closed and harmless escaped prose/code stays unchanged. It
  removes private-key blocks, bearer/API/token-shaped values, cookie headers
  and session-cookie values, environment-prefixed and quoted/JSON/YAML
  block-scalar credentials including lone, custom, and verbatim tags, anchors,
  and composite key names, `file://` URLs, Windows, UNC, home, tilde-user, and
  common or normalized/rooted POSIX paths including `/workspace`, `/projects`,
  and `/app`. Only safe POSIX `/...` HTTP routes are retained with quotes,
  backticks, bracketed query keys, fragments, and `{param}` segments; prefixed
  absolute paths and sensitive route segments still redact fail-closed.
  Quote-bearing and Unicode-delimited paths are consumed fully with terminal
  punctuation, ordinary prose, URLs, and relative paths preserved. Sanitization
  is idempotent and applied to every text field. Templates remain untrusted
  prose sanitized on a best-effort basis rather than a complete DLP guarantee;
  raw manifests, paths, and credentials remain Windows-only.
- `validateMobilePromptTemplates` rejects extra fields, malformed or duplicate
  IDs, oversized lists/content, and control characters while enforcing bounded
  lengths and deterministic ordering.
- `MobileTemplateController` exposes `load`, `refresh`, and
  `selectForDraft`. Selecting a template only returns sanitized text for a
  local Composer draft; there is no send, install, apply, or automatic submission
  API.
- `TemplateCatalogView` provides provider/category filters, search, offline and
  permission states, and an explicit draft-only action. Raw plugin manifests,
  source directories, and installation permissions never reach the view.

### Light settings

`mobile/src/features/settings/` defines the complete mobile-safe preference
surface:

- Allowed top-level preferences are only `theme` (`system`, `light`, `dark`),
  `language` (`system`, `en`, `zh`), and opaque connection preferences
  (`gatewayId` plus `preferredRoute`: `auto`, `relay`, `ssh`).
- The selected Gateway is an opaque identifier. Hostnames, ports, usernames,
  Host Keys, Relay origins, route IDs, endpoint URLs, and filesystem paths are
  not accepted.
- `validatePreferencePatch` and `MobileSettingsController.update(patch)` are
  runtime gates. They explicitly reject model/provider API keys, cookies,
  tokens, passwords, SSH private keys, arbitrary/key paths, raw connection
  details, endpoint URLs, plugin/system configuration, and unknown fields.
  Rejections return stable codes without echoing submitted values.
- `validateMobilePreferences` and `serializeMobilePreferences` allowlist the
  stored JSON shape. Corrupt or legacy stored data fails closed to safe
  defaults while reporting `preferences_invalid` and leaving stored bytes
  untouched until the user explicitly saves or resets.
- Writes are serialized. A failed or in-flight write never becomes an optimistic
  success, and local preferences contain no secrets or absolute paths.
- `LightSettingsView` renders only radio choices and approved Gateway options.
  It contains no free-form inputs and includes a persistent Windows-only
  boundary notice.

These constraints match desktop/mobile ownership in ADR 0037 and ADR 0040.
Model endpoint URLs and API Keys, cookies, Provider login credentials, SSH
Host/private key material, SecretBundles, plugin permissions, and arbitrary
paths remain Windows-only.

## Integration Contract

The three feature directories export controllers, validators, projections,
fixture-only hooks for explicit demo builds, and mobile views. The More tab
opens direct Expo routes for usage (`/usage`), templates (`/templates`), and
light settings (`/settings`). Issue `#526` wires production Usage to the
Gateway: `resolveUsageGatewayEntry` / `useGatewayUsage` negotiate `core.usage`
and the read-only `usage.overview` method (grant `usage.read`) from the active
`GatewaySource` handle, then `createRealUsageGatewayClient` drives the existing
`MobileUsageController` and `UsageSummaryView` through
`GatewayUsageSession`. Real-ready with an unsupported, unauthorized, missing,
unknown, or incompatible capability remains an explicit unavailable state; empty
data, offline, permission-denied, unsupported, revoked, auth-rejected,
incompatible, timeout, unknown, and generic errors stay distinct, and no fixture
or `demoData` is loaded. `app/usage.tsx` still uses `demoRuntime.useDemoUsage`
only when the explicit `SOVREL_MOBILE_DEMO_PREVIEW=1` demo path is active.

Issue `#527` wires production Templates to the Gateway:
`resolveTemplatesGatewayEntry` / `useGatewayTemplates` negotiate
`core.templates` and the read-only `templates.list` method (grant
`templates.read`, empty params `{}`) from the active `GatewaySource` handle,
then `createRealTemplatesGatewayClient` validates the exact
`{ templates, truncated }` envelope and drives the existing
`MobileTemplateController` and `TemplateCatalogView` through
`GatewayTemplatesSession`. Real-ready with an unsupported, unauthorized,
missing, unknown, or incompatible capability remains explicit; empty data,
truncated results, offline, permission-denied, unsupported, revoked,
auth-rejected, incompatible, timeout, invalid, unknown, and generic errors stay
distinct; terminal auth/capability failures clear cached templates and block
`selectForDraft`; and no fixture or `demoData` is loaded. `app/templates.tsx`
still uses `demoRuntime.useDemoTemplates` only when the explicit
`SOVREL_MOBILE_DEMO_PREVIEW=1` demo path is active.

Services and Diagnostics remain disabled, pending, outside the current `#414`
scope.

Each route renders its existing `ScreenContainer` view with the shared back
action. Settings uses `expo-secure-store` device-local storage and passes
approved paired-Gateway choices into `LightSettingsView`; accepted theme and
language changes apply to the app shell. Templates wires `onInsertDraft` to the
local draft store (on the real path it strictly requires
`real.selectForDraft(templateId)`); failed draft persistence is shown instead
of claiming success. No feature layer performs an automatic send or remote write
after selection.

The optional fixture gateways use the existing deterministic Ready, Loading,
Offline, Empty, and Error preview states only when the explicit
`SOVREL_MOBILE_DEMO_PREVIEW=1` demo build is combined with More-page selection.
They are development/test data only, not live Gateway evidence. Production
exports resolve the demo aliases to fixture-free stubs and are checked by
`npm run check:production-bundle`.

## Deterministic Verification

The test suites are:

- `mobile/tests/usage-summary.test.ts`: read-only client shape, honest cost
  projection, unpriced/unknown/mixed sentinels, phase matrix including
  revoked/auth-rejected/incompatible/timeout, stale refresh, malformed
  projection negatives, range mismatch, strict URL/path/identity/control text
  negatives, budget math negatives, and deterministic formatting.
- `mobile/tests/usage-real-gateway.test.ts`: negotiated `core.usage` /
  `usage.overview` Gateway client wiring, allowlisted response handling,
  empty/invalid/permission/unsupported/revoked/auth-rejected/incompatible/
  timeout/unknown/generic-error/offline states, capability negotiation
  failures, `GatewayUsageSession` lifecycle/fencing, and the inert production
  demo runtime.
- `mobile/tests/template-catalog.test.ts`: draft-only selection, sorting and
  filtering, credential/path sanitization, extra-field/duplicate/size negatives,
  and failure state mapping.
- `mobile/tests/templates-real-gateway.test.ts`: negotiated `core.templates` /
  `templates.list` Gateway client wiring, strict `{ templates, truncated }`
  envelope validation, error mapping including revoked/auth-rejected/
  incompatible/timeout, terminal cache clearing and draft-selection blocking,
  `GatewayTemplatesSession` lifecycle/fencing, and inert production demo
  runtime.
- `mobile/tests/mobile-settings.test.ts`: allowlisted persistence, locale and
  route preferences, explicit secret/cookie/key/path/desktop-only rejections,
  corrupt storage fail-closed behavior, failed writes, and concurrent-write
  fencing.
- `mobile/tests/more-routes.test.ts`: More-page action wiring, Expo route
  consumers and back actions, pending Services/Diagnostics boundaries, honest
  ready/empty/error/offline states, safe settings choices, and bilingual
  subscription budget billing qualification.

Run from the repository root:

```powershell
Push-Location mobile
npm run typecheck
npm test
Pop-Location
npm run check:lines
npm run check:i18n
npm run build
node scripts/check-source-lines.mjs --roots mobile/src
```

Live Gateway transport, device secure storage adapters, real native rendering,
and real iOS/Android acceptance remain separate M13 integration/acceptance
scope.
