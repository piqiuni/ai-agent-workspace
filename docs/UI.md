# Web UI spec

Stack: React 19 + Vite + TypeScript + plain CSS (no Tailwind). Icons from
`lucide-react`. No router library; a tiny view state inside `App.tsx` is fine.

Visual target: the native Codex desktop app. Quiet, utilitarian, dark-first.
Neutral greys with a single blue accent. Dense information, small type,
8px or smaller radii. No marketing copy, no hero section, no explanatory
paragraphs about the product inside the app.

Layout:

- Desktop (>= 1024px): three columns. Left rail 280px (`hosts` switcher at top,
  search, session list grouped by host, footer with host status and settings),
  center transcript (fluid), right panel 320px for artifacts/diffs/approvals
  detail, collapsible.
- Tablet / narrow desktop (640-1023px): rail collapses to an icon strip; right
  panel becomes a slide-over.
- Mobile (< 640px): the rail is completely hidden behind a hamburger drawer,
  transcript is full width, the composer docks to the bottom, safe-area aware
  (`100dvh`, `env(safe-area-inset-bottom)`), input font-size 16px to stop iOS
  zoom-on-focus.

Screens:

1. `LoginView`: username + password, inline error, submit disabled while busy.
   Only this view when `GET /api/me` is 401.
2. `ConsoleView`: rail + transcript + composer.
3. `HostDialog`: add/edit a host (`local` / `ssh` / `ws`), probe result badge.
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

Composer behaviour:

- While the session is idle, Send starts a new turn.
- While running, Send queues the message (shown as a pending row above the
  composer with `Steer` and dismiss actions).
- Explicit `Interrupt` button only while running; confirm it targets the
  displayed turn.
- Attachments: images via file picker, sent as `localImage` when the path is on
  the host, otherwise uploaded to the hub first.

State rules:

- The session list shows a live dot and an elapsed timer only when the server
  says a turn is running; never infer running state from the local clock alone.
- Unread dots are client-side `localStorage`, cleared when a session is opened.
- A dropped SSE connection shows a reconnect chip and retries with
  `Last-Event-ID`; it must not blank the transcript.
- Empty states: no hosts -> one line plus "Add host" action; no sessions ->
  one line; no session selected -> keep the rail usable.

Accessibility:

- Every icon-only button has `aria-label` and a `title`.
- Focus ring visible on keyboard focus for all interactive controls.
- Contrast >= 4.5:1 for body text on surfaces.
