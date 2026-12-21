# Mobile

Mobile is the iOS/Android companion to the Windows Sovrel Gateway. It must make
the Gateway connection and data source visible, show authoritative Work,
session, Inbox, Run, artifact, and assistant state, and never silently replace a
real connection with demo fixtures.

## Sub-features

- `mobile-connect` pairs or connects to an isolated Windows Gateway and shows
  the connection identity.
- `mobile-work` browses real Host -> Workspace -> conversation state.
- `mobile-compose` sends text or supported attachments, cancels, and preserves
  unknown outcomes without replay.
- `mobile-inbox` submits approval or input responses and shows the authoritative
  terminal state.
- `mobile-runs` opens read-only task, diff, artifact, and service evidence.
- `mobile-assistant` calls a Windows model entry without exposing credentials.
- `mobile-offline` reconnects from a snapshot, isolates user caches, and keeps
  drafts manual-only.
- `mobile-demo-boundary` makes demo mode explicit and prevents production
  fallback when connection or authorization fails.

## How to get to it (user POV)

- Start the Windows Gateway, then open the mobile app's **Connect** screen and
  scan or enter the isolated pairing data.
- Use the Work, Inbox, Runs, and More tabs and open a conversation, Composer, or
  Direct Assistant from their visible controls.
- Disconnect or revoke the connection and return to the app to inspect the
  visible recovery state.
- Use a deliberately separate **Demo** switch in development builds when demo
  data is wanted.

## Driving it with verify-sovrel

Preconditions:

- The checkout must contain the M13 integration tree with `mobile/`. The M14
  mainline snapshot may not contain it yet; that is a failed prerequisite, not
  permission to invent a mobile result.
- `doctor --run-id <run-id>` passes on the isolated Gateway.
- Use generated test identities and an isolated fixture Provider unless a real
  device/provider journey is explicitly authorized.

- **Launch the native surface.** From an M13 integration checkout run
  `cd mobile; npm install; npm run start:go`. iOS/Android device execution
  requires `npm run prebuild` and the corresponding native toolchain; Expo
  opening alone is not Gateway evidence.
- **Connect to the isolated Gateway.** Follow `mobile/app/connect.tsx` using the
  current pairing contract and the helper's loopback/tunnel address appropriate
  to the device. On a real phone, loopback means the phone, not Windows; use
  only an explicitly authorized isolated route.
- **Prove real Work.** Create one uniquely named fixture on the Windows Gateway,
  then navigate the mobile Work tree into that exact Host, Workspace, and
  conversation. Capture the mobile screen plus a Windows-side screenshot or
  authenticated GET receipt showing the same stable IDs.
- **Prove a write safely.** Send one unique marker through the mobile Composer,
  observe the Windows receiver once, interrupt a controllable task, and confirm
  a separate read-only view. After an injected disconnect, unknown writes must
  lock and must not auto-resend.
- **Exercise the remaining roots.** Use the same correlation rule for Inbox,
  Runs/artifacts, and Direct Assistant. Attachments require receiver-side hash
  evidence; an image preview is insufficient. Model credentials must never
  appear on the device or in logs.
- **Prove the demo boundary.** Build the production entry path with the Gateway
  deliberately unavailable, rejected, or revoked. It must show that state and
  must not show demo records. Demo data may appear only after the explicit demo
  switch.
- **Capture proof.** Preserve device/simulator build ID, OS, app build, Gateway
  commit, pairing correlation, screenshots, ARIA/equivalent accessibility tree,
  Windows read-back, receiver evidence, and disconnected-state evidence.
- **Report gaps separately.** Expo web or fixtures are at most V2/V3. A desktop
  SSH/Relay connection, authenticated real-device Gateway path, and installed
  native build are V5 and need #418/#419/#420 or later M14 device acceptance.

## Gotchas

- Never use `127.0.0.1` as the Windows Gateway address from a real phone.
- A screen that opens is not proof of connection; require matching sanitized
  instance, Host, Workspace, and conversation IDs on both sides.
- Production failures, revoked grants, and offline caches must not fall back to
  demo records.
- Do not automatically resend after a timeout, reconnect, route switch, or app
  restart. Only the user may resend a draft, and only after reviewing the
  unknown outcome.
- Do not record pairing secrets, model keys, private SSH data, or unsanitized
  local paths. Do not publish/store mobile builds without separate authorization.
