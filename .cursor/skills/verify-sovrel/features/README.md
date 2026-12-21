# Sovrel verification map

This directory is the maintained source for proving user-facing Sovrel behavior.
Read the index before launching an instance, then use the matching feature file
as the recipe.

## Baseline preconditions

- Work from the repository root on the exact commit being verified.
- Run the main skill's `build` helper to create the source/artifact stamp,
  then run `start --run-id <id>`.
- Require a successful `doctor --run-id <id>` before any drive.
- Use only the helper-created loopback URL, data directory, Home, port, and
  temporary workspace. Never point the helper at an existing Gateway.
- Never use real provider credentials, paid model quota, SSH keys, private
  projects, cookies, or user data.

## Driving conventions

- Start each recipe from the disposable baseline unless its preconditions add an
  isolated fixture.
- Prefer stable roles, labels, `data-*` handles, and API receipts over
  coordinates.
- Exercise the real UI or production API route. Do not mock Svelte/React state,
  Gateway storage, authentication, or Host authority.
- Treat every command as literal. Replace `<run-id>` with the value printed by
  `start`.
- Capture the action, resulting view, independent read-back, and exit code.
- Preserve proof artifacts after cleanup. Never preserve cookies, passwords,
  API keys, raw logs, or unsanitized absolute paths.
- If a prerequisite is absent, record the failed journey and its reason. Do not
  substitute a different entry point and report it as verified.

## Proof and skip reporting

- UI proof includes a sanitized ARIA snapshot and screenshot that identify the
  app and result.
- Mutation proof includes a second authenticated read-only view of the stored
  value.
- Delivery proof includes receiver-side evidence. UI appearance alone is
  insufficient.
- State V1-V5 separately from the feature verdict. Fixture tests cannot satisfy
  a V4 or V5 journey.
- Report every unverified environment, external provider, device, and cleanup
  action.

## Features

- [Workspaces](./workspaces.md): register a real folder and verify Host path
  authority, persistence, and read-only protection.
- [Attachments](./attachments.md): choose or paste files and prove the selected
  Provider receives content with history agreement.
- [Hosts](./hosts.md): add, probe, refresh, and read timestamped Host
  availability without cross-Host stale state.
- [Image Studio](./image-studio.md): reach the real gallery, settings, search,
  selection, and controlled generation/export states.
- [Mobile](./mobile.md): connect the native companion to the Windows Gateway and
  distinguish explicit demo data from authoritative remote state.
