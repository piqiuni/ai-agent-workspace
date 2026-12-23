# Web UI spec

> **Sovrel UI v2 架构蓝图（权威真源：[ADR 0023](adr/0023-sovrel-ui-v2-activity-bar-paseo-and-split-stage.md)）**
>
> Sovrel UI v2 在本规范基础上确立六项核心架构演进（按 Wave A → B → C 增量落地）：
>
> 1. **壳层与 48px Activity Bar**：`>= 768px` 最左侧固定 48px 功能图标栏（由 `ActivityRegistry` 驱动）——①原生会话（常驻保活）、②规划编排全画布（委派/WP8.9/Worker/Swarm 总览/任务/记忆）、③远程与监控全画布（多机 CPU/GPU/内存/硬盘遥测、Host 管理、手机/PWA 配对、服务映射）、④扩展槽位（插件与协作聊天室留待后续专属 ADR，严守 ADR 0017）；底部固定 `审批 Inbox`（红点）与 `⚙ 设置`（纯设置）；`< 768px` 自动转为底部原生 Tab Bar。
> 2. **Windows 无边框一体化顶栏**：Tauri 桌面端启用 `decorations: false`，40px `WorkspaceHeader` 融合拖拽区与右侧 `[─][□][×]` 窗口控制（兼顾 Win11 Snap、阴影与 ADR 0004 关闭隐藏至托盘），Web/PWA 自动隐藏窗口控制按钮。
> 3. **Paseo 纯净工作空间导航**：左二栏一级 Host（在线灯）→ 二级工作空间/Worktree（聚合徽标），废除 `RailModeTabs`，各 Host 保留 `+ 添加工作空间` 与折叠「未纳管目录」；`workspaceTabs` 升级 v2 按 `workspaceKey (hostId + normalizedCwd)` 分桶持久化并兼容 v1 迁移；顶栏右侧提供「历史/归档会话下拉」。
> 4. **顶栏减噪与四合一右侧 Inspector**：40px 顶栏移除 Inbox / 任务 / 独立 Worker / 设置重复入口，右侧收敛为会话动作 + 四合一 Inspector 开关（`变更 | 终端 | 预览 | 编排`，其中 `编排` 智能适配 AGY Swarm / Codex Worker，并提供顶部「AGY Swarm / Codex Worker」轻量互切；主对话在 `swarm_wait` 静默期展示紧凑 `SwarmStatusBanner` 状态条，Transcript 中的 `swarm` / `post_message` / `read_board` / `swarm_wait` / `invoke_subagent` 工具调用折叠为可一键唤起看板的结构化摘要行，左栏 Paseo 工作空间与 Tab 栏展示活跃 Swarm 成员数徽章）+ 桌面窗口控制。
> 5. **主舞台轻量左右双分屏**：支持 Primary / Secondary 最多 2 栏焦点分屏，共享工作空间 Tab 栏，`Ctrl+\` / 分屏按钮触发，中线拖拽调宽，右侧 Inspector 跟随焦点栏，`< 1100px` 自动退化单栏。
> 6. **Sovrel 蓝青冷静工业风**：对标 Linear / Zed / Paseo，呼应 Sovrel 蓝青双轨图标，深浅双主题共享 `theme.css` 语义 Token。
>
> **组件层次摘要（v2 目标骨架）**：
> `App` → `ActivityShell`（`ActivityBar` / `MobileTabBar` + 域容器）→
> - `sessions`（常驻保活）：`PaseoRail` + `WorkspaceHeader`（含 `WindowControls` / `SessionHistoryDropdown` / 四合一 `InspectorSwitch`）+ `WorkspaceTabBar`（v2 分桶）+ `SplitStage`（Primary/Secondary）+ `ConsoleArtifacts`（四合一 Inspector）
> - `orchestrate`（全画布）：`OrchestrateWorkspace`（委派 / Worker / Swarm 总览 / 任务 / 记忆）
> - `nodes`（全画布）：`NodesWorkspace`（多机遥测 / Host 管理 / 手机与 PWA 配对 / 服务映射）
> - 全局浮层：`ApprovalInboxDialog` + `SettingsDrawer`（纯设置）
>
> 下文保留既有交互细则、可访问性、状态规则与验证基线；凡与 v2 架构冲突之处，以 [ADR 0023](adr/0023-sovrel-ui-v2-activity-bar-paseo-and-split-stage.md) 为准。

---

## Mobile visual study (Issue #488)

[`docs/ui/xecho-mobile-visual-study.md`](ui/xecho-mobile-visual-study.md) records the
2026-12-23 Xecho mobile visual study and turns it into a Sovrel Mobile design
baseline. It is reference-only: it does not authorize copying Xecho logos,
mascots, artwork, copy, icon assets or pixel layout, and it does not replace
[ADR 0037](adr/0037-mobile-companion-product-boundary-and-paseo-ia.md) or the
four-destination single-focus mobile architecture. Existing semantic tokens,
contrast gates, 44px touch minimums, safe-area/keyboard behavior and honest
Gateway state semantics remain authoritative.

---

Stack: React 19 + Vite + TypeScript + plain CSS (no Tailwind). Icons from
`lucide-react`. No router library; a tiny view state inside `App.tsx` is fine.

Visual target: the native Codex desktop app. Quiet, utilitarian, dark-first.
Neutral greys with a single blue accent. Dense information, small type,
8px or smaller radii. No marketing copy, no hero section, no explanatory
paragraphs about the product inside the app.

Layout:

- Desktop (>= 1024px): three columns. Left rail 280px (`hosts` switcher at top,
  search, session list grouped by logical project with Host/Provider shown per
  row, footer with host status and settings),
  center transcript (fluid), right panel 320px for artifacts/diffs/approvals
  detail, collapsible.
- Tablet / narrow desktop (640-1023px): rail collapses to an icon strip; right
  panel becomes a slide-over.
- Mobile (< 640px): the rail is completely hidden behind a hamburger drawer,
  transcript is full width, the composer docks to the bottom, safe-area aware
  (`100dvh`, `env(safe-area-inset-bottom)`), input font-size 16px to stop iOS
  zoom-on-focus.

Header actions (session selected):

- Desktop keeps direct artifact and terminal icon buttons in the session
  header; each opens the right inspector in its own mode. Claude has no
  artifacts toggle, and its terminal toggle appears only in a verified
  terminal mode.
- Secondary session actions live in one icon-only `More session actions`
  disclosure, not as extra header buttons. It is an ordinary disclosure with
  `aria-expanded` and `aria-controls="session-actions-menu"`, not a
  `role="menu"` popup. The panel holds fork details/conversation where the
  Provider supports it; Codex/AGY also expose Web services and the activity
  toggle there. `Escape` closes it and returns focus to the trigger; a pointer
  press outside the control also closes it.

Side chat entry:

- `More session actions` includes an icon+text `Side chat` action for Codex,
  Claude, and AGY. It opens a compact dialog in the current parent context,
  never a global new-session form.
- The dialog exposes storage, model, and effort. Claude also exposes the required
  first message; Codex and AGY create the child before the composer opens.
- Existing relations show storage, downgrade state, parent/child status, and
  open/close controls. A temporary close requires an inline confirmation before
  the Provider thread is discarded. Persistent closed chats can be reopened;
  temporary closed chats remain closed with an explicit error.
- The created child opens in the existing SplitStage beside the parent. Its
  title starts with `Side ·` and its metadata carries the read-only boundary.
- The relation list stays inside the dialog at 1440/820/390 widths. Status,
  storage, and error text truncate inside their row instead of pushing the
  open/close actions out of the panel.

## System notifications

Settings separates `Tray alerts` from the opt-in `System notifications`
section. OS notifications default off and can independently enable approvals,
failures and completions; `Show Host name` suppresses the Host display label in
the notification body. The same settings projection drives the desktop Tauri
notification plugin and the page-lived browser `Notification` API.

Native toast actions are navigation intents only. A click focuses the main
window and validates the target Host/session/pending request before selecting
the session. An expired, offline or removed target opens the Approval Inbox with
an explicit notice. A notification never approves, retries, sends or executes a
Provider operation. Windows Focus Assist / macOS notification settings can still
suppress the toast; the tray attention badge remains the fallback.

With no session selected, the header title reads `Projects` and the meta line
carries the Host scope. The rail's `New session` control is secondary (solid)
while the center empty panel shows the accent CTA; it becomes the accent
control only when a session is selected.

Screens:

1. `LoginView`: username + password, inline error, submit disabled while busy.
   Only this view when `GET /api/me` is 401.
2. `ConsoleView`: rail + transcript + composer.
3. `HostDialog`: add/edit a host (`local` / `ssh` / `ws`), probe result badge.
   Provider detection includes Codex, Claude, and AGY switches backed by
   `Host.providers`; unsupported Host-kind combinations stay visible but
   disabled with an explanation.
4. `SettingsDrawer`: account, sign out, admin user management when role=admin.

Transcript items (from `Item.type`):

- `userMessage`: right-aligned bubble, muted surface.
- `agentMessage`: markdown-ish rendering (paragraphs, inline code, fenced code,
  links, tables). Streaming text must not re-render the whole list on every
  token: keyed by item id, text node updates only.
- `reasoning`: collapsed by default, one line summary + expand chevron.
- `commandExecution`: monospace command, exit code chip, collapsible output,
  copy button.
- `fileChange`: file path list + diff, collapsible per file.
- `mcpToolCall`: tool name + collapsed args/result.
- media (`image`/`video`/`audio`): inline. `<img>` for images, `<video controls
  preload="metadata">` for video with a download action, `<audio controls>`.
  Show filename and byte size. Never break layout for portrait or wide media.
- approvals: action row with Allow / Allow for session / Deny / Deny + stop.
- Agent user-input requests render as a compact, non-approval panel at the end
  of the owning transcript. It supports confirm, single-select, multi-select,
  bounded text, and multi-field elicitation forms. Submit and cancel are
  session-bound; unsupported schemas and external URLs show the explicit
  fail-closed state instead of a guessed form. The Approval Inbox keeps a
  read-only navigation row, and pending request identity is the Hub request ID.

Composer behaviour:

- While the session is idle, Send starts a new turn.
- While running, Send queues the message (shown as a pending row above the
  composer with `Steer` and dismiss actions).
- Explicit `Interrupt` button only while running; confirm it targets the
  displayed turn.
- Attachments: images via file picker, sent as `localImage` when the path is on
  the host, otherwise uploaded to the hub first.
- The composer is not mounted when no Host/session is selected. The start
  panel owns the primary action instead of leaving a disabled composer.

Blank new conversations expose Provider, model, reasoning effort, permission,
and AGY mode inline in the Composer. The Provider/model control opens the same
anchored searchable popover used by selected sessions, grouped by enabled
Provider. Disabled, missing, or unsupported Providers remain visible in menus
with a fixed explanation but never expose selectable models. The new-session
draft text and options are stored locally and survive remounts, reloads, and
option changes until the first send succeeds. Escape closes every picker.

State rules:

- The session list shows a live dot and an elapsed timer only when the server
  says a turn is running; never infer running state from the local clock alone.
- The running mark is a terminal condition, not a decoration: when the server
  reports the turn finished, failed or unknown, the dot and timer leave with
  it. AGY sessions in particular should not keep a blue running dot after their
  stream goes idle; this is an unverified status-model requirement, not a
  behavior changed by the UI-only slice. An `unknown` state is neutral, never a
  spinner.
- Unread dots are client-side `localStorage`, cleared when a session is opened.
- A dropped session SSE connection shows a bounded retry chip with the latest
  failure reason, retry count, manual Retry now and Cancel actions. Session
  streams stop after four automatic attempts and settle into a retryable error;
  observer/speed streams keep their lifetime reconnect behavior. A successful
  `live` transition clears the old retry text, and `Last-Event-ID` resumes the
  transcript without blanking it.
- Workspace expansion state is keyed by the immutable
  `hostId::normalizedCwd` identity. Auto-expansion happens only when the active
  selection transitions, so a manual collapse stays collapsed. Unverified
  Workspaces show a bounded, metadata-only directory preview inside the
  expanded rail node; the preview is not path verification and never enables
  sessions, terminals, media reads or writes.
- Every managed Workspace row carries an explicit Host badge so same-named
  roots on different Hosts remain distinguishable. The rail, preview,
  Settings, new-session dialog, draft composer and delegation selectors share
  one server-backed verification state: Verify path refreshes
  `GET /api/workspaces`, while Refresh re-reads both the Workspace list and the
  Host directory preview. Missing paths, cross-Host verification, offline
  Hosts, mapping conflicts, in-progress checks and success use distinct
  localized states; raw server scope strings are never rendered.
- The unverified path warning can be hidden per Host + Workspace identity in
  Settings, and restored from the same card. Ignoring the warning does not
  change `PathMapping.state`, grant path authority, or remove the restricted
  notice and Verify action; every write entry point remains disabled.
- Empty states are one start panel in the main pane, not a session list. It
  carries a scope line (`Projects` · the scoped Host, or `No active host`), one
  heading, one explanatory line and exactly one accent CTA: `Set up this
  computer` when no Host is configured or none is enabled, `New session` when
  sessions exist but none is open, `Clear search` while a search is active, or
  `Clear filters` when only filters hide every row. The pane never repeats
  Recent sessions and does not put a second `Add host` action beside the setup
  CTA. The rail stays usable.
- When search or filters produce no rows, the heading is `No matching sessions`
  and the detail reports `0 sessions match the current search and filters
  across N loaded hosts`; the copy does not blame an empty project. The mobile
  drawer keeps its own `Clear search` action for a search with no results.

Accessibility:

- Every icon-only button has `aria-label` and a `title`.
- Focus ring visible on keyboard focus for all interactive controls.
- Normal text tokens target >= 4.5:1 on the surfaces where they are used.
  `--faint` is `#858585`, measured at 4.54:1 on `--surface-hover` and 4.78:1
  on `--surface-raised`; `--muted` is at least 4.91:1 there. Browser smoke does
  not measure rendered pixels.

## Session rows (WP2.4 follow-up)

- A session row is a title and one muted metadata line: provider, host, state
  and relative activity time. Do not stack a second badge block under the
  title. When the rail is narrow, drop the host label before wrapping the
  metadata onto another line; the row keeps a stable height.
- Unread and running marks stay inside that metadata line, next to the time.
  They are status, not navigation: they must not displace the title or change
  the row's hit target.
- Archived rows remain selectable and keep the same metadata line. The archive
  view uses the same row component as the active list, including the action.

Filters:

- Filters are a disclosure, closed on first render even when a query already
  carries an active filter. The trigger is an icon-only button with
  `aria-label`/`title` "Session filters", `aria-expanded`, and a visible
  active-count badge; opening it must not scroll the list or change selection.
- `Escape` closes the open filter disclosure. The drawer closes through its own
  close control; it is not closed by the same shortcut.
- Search is the primary control; filters refine it. A filter change keeps the
  current selection unless that session is filtered out; then the transcript
  shows the neutral empty state rather than an error.

Archive action:

- Archive/unarchive is revealed on desktop when the row is hovered or holds
  focus (`focus-within`), and is always visible on coarse-pointer/touch
  layouts. Selection alone does not reveal it. It is never hover-only on touch:
  a phone user must be able to archive without a desktop pointer.
- The action is icon-only with `aria-label` and `title` naming the session and
  the direction. It sends only Hub metadata; it never sends an archive command
  to a CLI and never claims remote success while the Host is offline.

## Inspector

- The right inspector is closed on initial load and after switching sessions.
  It opens only from an explicit artifacts or terminal action, and opening one
  mode replaces the other rather than stacking panels.
- Streaming text, media arrival, approvals and observer events do not force it
  open. Those surfaces live in the transcript; the inspector is opt-in.
- Closing the inspector is not a session mutation. It must not interrupt a
  turn, clear unread state or discard a draft.

## Keyboard

- `Ctrl+K` / `Cmd+K` is handled once at the workbench level, so it works at
  every width. With the rail mounted it focuses the rail search; with the rail
  collapsed into a drawer it opens the drawer and focuses that search.
- `Escape` closes the open filter disclosure, not the drawer. Neither shortcut
  sends a message or changes the selected session.

## Composer capability warnings

- A slash or capability warning is derived from the current draft text plus the
  selected Provider/Host descriptor. It is not an accumulated event: editing
  the draft so it no longer matches, or changing capability by switching
  session, clears the warning.
- A rejected slash send leaves an inline explanation for that attempt only. The
  next valid edit or send starts without the old error, and the warning never
  outlives the capability state that produced it.

## Quiet workbench pass

- Shared surface and text contrast tokens: `--surface`, `--surface-raised`,
  `--surface-hover`, `--line-strong`, `--line-accent`, `--text-soft` and
  `--danger-text`. Composer surfaces, selected session rows, workbench error
  text and inspector hierarchy consume these tokens instead of local hex
  values. Existing accent blue remains the only action accent.
- The rail keeps the top header divider, the search band divider and the footer
  boundary. Provider tabs and the filter disclosure drop their stacked rules;
  spacing and hover/active surfaces keep those sections distinct.
- Composer chips (permission, model and effort) are transparent low-emphasis
  controls with a border only on hover/focus. Send remains the single filled
  accent control; pending `Steer` is a ghost button. No send, queue, interrupt
  or capability behavior changed. The default permission chip reads `Default`;
  its menu row keeps the explanatory hint about the session's existing policy.
- Inspector labels use one hierarchy: sentence-case section labels in muted
  text, a stronger session title, and sentence-case 12px/500 detail labels.
  Counts and metadata stay muted. This is a visual grouping change only.
- Session titles are 13px/400 in the rail and 500 when selected. Selection uses
  the `surface-raised` background and `line-strong` border without an accent
  inset stripe; the row hit target is unchanged.
- The 390px drawer/composer structure and shared breakpoints are unchanged, but
  coarse-pointer geometry is larger: composer toolbar icon buttons and
  permission/model/effort chips are 44px high with at least a 44px hit width;
  archive actions are also 44px. The 820px touch smoke must remain clean.
- Picker paths, empty text, placeholders, menu hints and effort labels consume
  the shared muted/faint tokens instead of low-contrast local hex values.

## Reference notes (visual inspiration only)

These are grounded observations from the upstream primary docs, not product
requirements and not copied behavior. The docs were read only; neither
project was built or launched for this slice.

- T3 Code separates Active from a Working section, treats archive as an
  explicit lifecycle (archived threads leave sidebar and search), and exposes
  one command palette for threads and environments. Its thread sidebar and
  composer docs also describe queue/steer as a per-client default.
  https://github.com/pingdotgg/t3code/blob/main/docs/user/thread-sidebar.md
  https://github.com/pingdotgg/t3code/blob/main/docs/user/composer.md
- T3 Code's Diff pane treats diff source selection (turn, uncommitted, branch,
  commits) and diff layout as explicit settings, with line-specific review
  comments attaching to the composer as chips.
  https://github.com/pingdotgg/t3code/blob/main/docs/user/diffs.md
- Paseo's design doc derives hierarchy from weight and color rather than size,
  allows at most one accent CTA per surface, and keeps touch controls at the
  44pt hit region. Its mobile panel doc models left list, center content and
  right explorer as one selection with one normalized position, so two drawers
  cannot both claim to be open.
  https://github.com/getpaseo/paseo/blob/main/docs/design.md
  https://github.com/getpaseo/paseo/blob/main/docs/mobile-panels.md
- Paseo's running-indicator doc stops perpetual animation under reduced motion,
  when hidden or backgrounded, and animates transform/opacity only. Use this as
  a cost rule for a live dot, not as a reason to keep a stale one.
  https://github.com/getpaseo/paseo/blob/main/docs/running-indicators.md

## Verification state

- WP2.4a sidebar/composer convergence and the WP6.1 keyboard/filter follow-up
  were implemented and verified on 2026-12-01. Checks: `npm run build`,
  `npm run typecheck`, `npm test` 350/350, `node --check` and
  `git diff --check`; `node scripts/smoke-provider-ui.mjs` passed in Edge at
  1440px, 390px and 820px touch.
- Smoke coverage: Recent sessions heading and empty state at all three widths;
  closed filter disclosure, its active count and request filters; desktop
  `Ctrl+K` focus; 390px drawer open plus search focus; default-closed artifact
  inspector and slash warning/clearing at desktop; touch archive visibility at
  820px. AGY run-to-idle dot/timer cleanup was not asserted, and this slice did
  not change status logic.
- This was browser verification only. No WinApp package was installed or
  launched, so native shortcut/window behavior is not claimed here. WP2.4,
  WP6.1 and WP1.6 as whole items stay open. The separate 0.1.5 delivery is
  build-only: isolated bundle, unsigned installers, no install, launch or
  deployment; details are recorded in `docs/progress.md`.
- Smoke scope: the isolated fixture search targets only the Codex fixture host.
  Overlapping or all-host fixture searches could stall; the cause is not
  established. All-host live connector search is therefore not verified.
- The visual pass keeps the quiet dark workbench while improving metadata
  contrast and selection hierarchy, restoring undefined surface/status tokens,
  and enlarging coarse-pointer composer/archive targets. Reduced-motion mode
  disables the stream animation. That earlier pass used 40px targets and did not
  claim strict 44pt compliance; the later quiet pass raises the current coarse
  targets to 44px. No physical phone or installed WinApp was used.
- Partial-index warnings appear in the rail and Recent sessions view with an
  explicit Retry action. Existing rows for a failed Host/Provider are retained
  only while the active search/filter signature is unchanged; a retained row
  whose last known status was running is downgraded to unknown so stale index
  data cannot make the Composer steer/queue a turn.
- Verification for this pass: `npm test` 362/362, typecheck, production build,
  `node scripts/smoke-provider-ui.mjs` at 1440px/390px/820px touch, and
  `git diff --check` passed. The browser smoke covers the responsive workbench
  but does not assert warning chrome; Recent sessions warning rendering, the
  stale-running downgrade, and retention/merge logic are covered by unit tests.
  WinApp install and native global-shortcut behavior were not tested.
- Quiet workbench visual pass (2026-12-01): `npm run typecheck`, `npm run build`
  and `node scripts/smoke-provider-ui.mjs` passed at 1440px, 390px and 820px
  touch. Smoke covers the same interaction and no-horizontal-overflow checks as
  the prior pass; it does not measure pixel contrast, typography rendering or
  touch target size. Token contrast was checked numerically against the used
  surfaces, not sampled from rendered pixels. No native app, physical phone or
  screenshot comparison was used. The native build path is not affected by this
  CSS pass; the separate 0.1.7 delivery remains unsigned and build-only.
- Empty-state and header convergence, including the final follow-up
  (2026-12-01): the implementer reported `npm run typecheck`, `npm run build`,
  `npm test` 442/442, `node scripts/smoke-provider-ui.mjs`,
  `node scripts/smoke-codex-observer-ui.mjs` and `git diff --check` passing.
  This documentation pass reran `npm test` 442/442, `npm run typecheck` and
  `npm run smoke:providers` (which includes the production build) at 1440px,
  390px, 820px touch and the empty-workspace fixture; all passed. The smoke
  asserts the start-panel scope, one accent CTA and no second `Add host`, no
  composer while no session
  is selected, no `.recent-sessions`, filtered no-result copy plus
  `Clear search`, the mobile drawer's retained `Clear search`, and the ordinary
  More actions disclosure with `aria-controls` where `Escape` closes it and
  restores trigger focus. Unit tests cover the first-frame pending probe block,
  the probe-failure warning, the failed Workspace mapping and the SSH path
  label. Browser smoke and unit coverage only: no Tauri launch or install,
  physical touch device or real isolated-new-user Hub click-through was used.
  WP1.5b therefore stays In Progress: the real new-user Hub click-through and
  the Tauri first-launch isolation acceptance are still missing.

## Project Workbench (Issue #263)

The project overview places review/inbox tasks before blocked work, running
executions, and ready/in-progress work. Run completion does not accept or close
a task. Matching uses project, tracker, and canonical task identity.

The existing Plan activity owns navigation. A session-scoped scroll preference
restores the overview after opening task details; it never changes project
files. Preference storage failure does not prevent navigation. Lists use a
single column at 900px and below and retain the existing board and documents
entry points. No online status is inferred from local task data.

### Project workbench (#263)

The Plan overview orders work requiring attention, blocked tasks, running work,
continuation, and recent artifact versions. Run completion does not complete or
accept a task. Artifact acceptance is displayed from the artifact API.

Project tabs and the Activity Bar remain the navigation authorities. The project
selector, approval inbox callback, plan draft inbox, session Activity callback and
expandable settings reuse existing destinations. Empty projects can open the task
creation form directly. Browser offline state is visible; failed reads remain
visible and refresh only on an explicit action.

Return scroll is a per-user session preference for the existing project/tab
route; it contains no task records and does not establish another navigation
store. Browser coverage includes 390/900/1440 widths, English/Chinese, both
themes, return scroll, keyboard activation, offline state, artifact read failure
and empty-project creation. Native Tauri and real remote hosts are not exercised.
## CLI Runtime Profiles and native config (#354/#355)

The existing cross-device ProfileV1 card is the Runtime Profile entry. The
editor exposes typed controls for Provider mode and an optional Codex system
prompt in addition to model, effort, permission, MCP and reference fields.
Each card can explicitly apply a Profile to a selected Host; the result records
`last applied/failed/skipped` and time on the Host binding and shows that the
next new or resumed session will use it. The New Session dialog has a Profile
selector that updates model, effort and permission while leaving every field
editable.

The native config action opens a Host-scoped panel. It states the fixed path
label, capability, file digest, unknown-field count and last five backups.
Only declared scalar fields are editable; enum fields use selects. Preview
shows a field-level diff and never writes. Apply and restore are disabled until
the user checks the explicit confirmation control. A successful apply shows the
backup ID and digest and states that running sessions are not restarted. Parse,
path, symlink, timeout, conflict and rollback failures remain visible. The
panel stacks to one column below 768px and uses no formatted config text area.

## Relay quotas, live-speed display, and storage retention (#362 / #363)

Usage settings now expose a compact relay monitor editor. Each card shows the
Sub2API endpoint, masked key state, refresh cadence, remaining/used/limit/reset
time, sample age, and a status chip. No-key, timeout, TLS, HTTP, unexpected JSON,
unsupported, unknown, and stale states remain visually distinct; missing values
render as `—`, never as a fabricated zero. Refresh, pause/resume, edit, and delete
are icon actions with accessible labels and tooltips.

The live-speed block configures position (top pill / Usage / both / hidden),
Hosts, metrics, and cadence. Empty Host selection means all Hosts; active polling
uses the stored cadence while idle polling stays quiet. The quota-burn row is
explicitly unavailable until a trustworthy burn source exists.

Device storage now labels every bucket as observed, not found, or permission
denied and lists the actual observed paths. The retention section is preview
first: choose Codex/Claude/AGY, keep days, and newest count; inspect the dry-run
file list and held-back active/recent counts; then explicitly confirm the archive.
AGY shows `native_compaction_unsupported` rather than pretending to compact.
Desktop and narrow layouts keep the controls in one column below 767px.

## Collection and attention semantics (#365)

The transcript action is `Collect as task` / `收集为任务`, not a generic
"collect" or Agent upload. The modal states its purpose inline, shows the target
project and destination before saving, and retains the exact Host / Provider /
session / turn / item source. After a successful save it shows the new task
reference, an explicit Open task action, View source when the caller can route
the session, and a Done action; the save does not execute the task.

The Approval inbox states that it contains pending requests and attention across
Hosts, not chat messages or a task queue. Its type filter covers approvals,
running/completed turns, failures and delegation results. Filtering changes only
the current projection; decisions remain in the originating session. Empty and
unreachable states distinguish "unknown" from "nothing pending", and refresh
failure explains that no request or session was modified.

## Image Studio workflow and templates (#432)

Image Studio uses a two-pane desktop workflow: a stable parameter composer on
the left and the template/filter/gallery workspace on the right. At narrow
widths the panes stack into one scroll region while keeping generation,
template selection, category filtering, selection and download reachable.

Built-in templates are general prompt presets (architecture, interior, product,
landscape and portrait), not sample result records. Each card is a native
`<button>` covering the full card, so mouse, `Enter` and `Space` use the same
path; applying one fills the composer, shows its details and filters the gallery
by its category. Cards show counts and latest resolution only when that data
comes from stored results.

Gallery search and category filters query the server together, so totals,
result cards and category counts stay synchronized. Checkbox selection covers
single items, all visible items and multi-image batch chips. `Download ZIP`
streams the selected IDs in display order, shows preparing/downloading progress,
announces success with the actual filename, and offers retry after partial-file,
timeout, empty or oversized failures. Browser downloads enforce a 64 MiB
selected-payload limit to bound the retained response Blob; the server API keeps
its 200 MiB compatibility limit for non-browser clients. Filter changes clear
stale cards and operations before the debounce, fence older requests, and a
completed batch restores selection only for newly generated items still visible
under the latest filters. Loading, empty-filter, load failure,
generation failure and generating states all expose a recovery action; existing
history reuse, copy, single download, delete, settings drawer and lightbox paths
remain available.
