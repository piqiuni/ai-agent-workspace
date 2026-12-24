# ADR 0043: Desktop Automation and Browser `@` Context Bridge

- Status: Proposed (Phase 1 MVP)
- Date: 2026-12-25
- Issue: #201
- Decision owner: user

## Context

Users working across Codex, AGY, and Claude Code frequently need to share live
context from a local browser tab, desktop window, or display without manually
copying DOM trees, stack traces, or screenshots. They also want an explicit,
auditable boundary for optional browser navigation and Windows desktop UI
actions.

Without a strict Gateway-owned broker, connecting coding agents directly to
CDP debugging ports or desktop UI automation APIs exposes severe risks:

1. **SSRF & scheme abuse**: Remote or non-loopback CDP endpoints, `file:`,
   `javascript:`, `chrome:`, or cloud metadata URLs can pivot local privileges.
2. **Unapproved side effects**: Allowing agents or prompts to click, type,
   press hotkeys, or navigate implicitly violates ADR 0018/0019 safety rules.
3. **Unbounded context & secret leakage**: Raw DOM trees, input fields,
   cookies, tokens, and personal OS home paths can silently leak into provider
   transcripts.
4. **Provider fragmentation**: Codex, AGY, and Claude Code expose different
   native attachment hooks; context pills must work consistently across all
   three.

## Decision

### 1. Gateway CDP Browser Broker

Sovrel adds a Gateway-owned CDP browser broker under `server/src/automation/`
mounted at `/api/automation`:

- **Strict loopback-only CDP endpoint**: Both the configured CDP base endpoint
  and every `webSocketDebuggerUrl` returned by `/json/list` MUST resolve to an
  explicit loopback literal (`localhost`, IPv4 loopback, or IPv6 loopback) with
  valid port (`1..65535`), no embedded credentials, and no control characters.
  Non-loopback hosts, private/link-local addresses, and redirects are rejected.
- **SSRF & scheme guard**: Navigation targets MUST use `http:` or `https:`, have
  no embedded credentials, pass numeric private/link-local/metadata/multicast
  IP blocking, and match the user's explicit host allowlist (exact host or
  strict `*.example.com` subdomain wildcard; bare `*` is forbidden). Loopback
  navigation is allowed only when explicitly listed in `allowedUrlHosts`.
- **Bounded read-only capture**:
  - Tab listing caps count (50) and strips `webSocketDebuggerUrl` before
    returning to clients.
  - DOM/AX tree inspection uses bounded node (120), depth (6), and text (8 KB)
    limits and omits password field values.
  - Optional screenshots verify PNG/JPEG magic bytes and enforce a strict byte
    cap (384 KB binary / 512 KB base64).
  - No arbitrary JavaScript evaluation from untrusted caller text.

### 2. Windows UIA / `slipwing` Desktop Bridge Boundary

Desktop window/screen inspection and UI actions sit behind an injectable
`DesktopAdapter` interface:

- **Safe read-only fallback**: When the platform is unsupported, `slipwing` is
  not installed on `PATH`, or `desktopBridgeMode` is `disabled`/`read-only`,
  inspection degrades cleanly to structured availability metadata and never
  downloads binaries, installs packages, or runs shell strings.
- **Process safety**: Runtime availability probing executes only the fixed
  binary name with `windowsHide: true`, short timeout, and zero shell
  interpolation. No external processes are terminated.
- **Hard prohibited actions**: The bridge never bypasses CAPTCHAs or anti-bot
  challenges, never reads OS credential vaults, and never executes arbitrary
  shell commands.

### 3. Explicit Approval & Fail-Closed Allowlist Policy

Each user has an isolated automation policy stored in `user_settings`
(`automation_policy_v1`) with fail-closed defaults:

- `readOnlyEnabled: true` (explicit user-triggered context resolution only;
  never background polling).
- `allowScreenshots: true` (bounded and size-capped; toggleable off).
- `actionsEnabled: false` (all mutating actions denied by default).
- `requireApproval: true` (single-use approval required by default).
- `allowedUrlHosts: []` (empty deny-all host list by default).
- `allowedActionKinds: []` (empty deny-all action list by default).
- `desktopBridgeMode: "read-only"` (`"disabled" | "read-only" | "approval-gated"`).

Action execution (`navigate`, `click`, `type`, `press_key`, `scroll`,
`focus_window`) runs through `authorizeAutomationAction` and enforces:

1. `actionsEnabled === true`.
2. `allowedActionKinds` contains the requested action kind.
3. For `navigate`, URL passes the SSRF/scheme guard and host allowlist.
4. When `requireApproval === true`, the caller supplies a valid `approvalId`
   created via `POST /api/automation/approvals`, explicitly approved by the same
   user via `POST /api/automation/approvals/:id/approve`, unexpired (max 15 min
   TTL), matching the canonical SHA-256 digest of the action request, and
   atomically transitioned from `approved` to `consumed` (preventing replay).

Approvals live in the `automation_approvals` SQLite table so state survives
Gateway restarts and remains strictly scoped by `user_id`.

### 4. Bounded & Redacted Context Resolver

`contextResolver.ts` resolves `@browser`, `@tab`, `@tab:<id>`, `@window`,
`@window:<id>`, `@screen`, and `@screen:<id>` mentions into bounded context
items (`MAX_CONTEXT_ITEMS = 6`, `MAX_ITEM_TEXT_CHARS = 3000`,
`MAX_CONTEXT_TOTAL_CHARS = 12000`).

Before returning text to the Composer or outbound agent prompt, the resolver
redacts:

- Authorization headers (`Bearer`, `Basic`), JWT-like strings, and common API
  key/token patterns.
- Secret query parameters (`key`, `token`, `api_key`, `secret`, `password`,
  `cookie`, `session`).
- Personal OS home directory paths (Windows/macOS/Linux user folders).
- Non-loopback private/link-local IPv4 literals.

Individual item failures degrade softly with structured error codes so a closed
tab or unavailable desktop adapter does not break the draft.

### 5. Unified Composer `@` Context Pills Across Providers

- `ComposerUnifiedMentionPalette` integrates `@browser`, `@tab`, `@window`, and
  `@screen` under an `Automation` tab and in `All` results, while keeping
  existing file/skill/MCP/session entries intact.
- `AutomationMentionChips` renders removable context pills with live status
  (`loading`, `ready`, `error`, `truncated`) and shared i18n copy (`zh-CN` and
  `en-US`).
- `serializeAutomationContextForPrompt` appends a clearly delimited, bounded
  `<automation-context>` block on outbound delivery for **Codex**, **AGY**,
  **Claude Code**, and cross-agent handoff, avoiding provider-specific private
  API coupling.

## Consequences

- Default installations expose zero unapproved desktop or browser mutations.
- Remote or SSRF-pivoted CDP debug URLs and navigation targets fail closed.
- Unit and HTTP integration tests stay deterministic via injectable CDP and
  desktop transports plus a local loopback mock HTTP/WS CDP server.
- Full native Windows UIA / `slipwing` action execution remains explicitly
  opt-in behind policy and per-action user approval; follow-up native smoke
  testing can verify live Chromium CDP and Windows UIA interoperability without
  relaxing these security boundaries.
