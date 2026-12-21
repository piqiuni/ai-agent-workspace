# Workspaces

Workspace registration lets a user attach a real folder on a selected Host,
request authoritative path verification, and keep every other view read-only
until that verification succeeds.

## Sub-features

- `workspace-register` adds an existing absolute folder to the selected Host.
- `workspace-project` optionally groups the folder under a logical Project.
- `workspace-verify` asks the Host for its canonical path report.
- `workspace-readback` reloads the persisted Workspace and verification state
  through a second authenticated client.
- `workspace-remove` requires explicit confirmation and does not delete the
  user's folder.

## How to get to it (user POV)

- Sign in to the Gateway and open **Settings -> Projects**.
- Choose **Add folder manually** in **Quick add & import**, select a Host, enter
  the display name and absolute path, then choose **Add to list**.
- Find the path under **Managed workspace folders** and choose **Verify path**
  while it is unverified.
- Reopen Settings after a reload to confirm the status persists.
- Choose **Remove** only after the row displays its inline confirmation.

## Driving it with verify-sovrel

Preconditions:

- `doctor --run-id <run-id>` passes on an empty helper-created instance.
- The helper has created an empty temporary folder and a separate local Host.
- No Provider model call is needed.

- **Run the real journey.** Run
  `node .cursor/skills/verify-sovrel/scripts/sovrel-verify.mjs drive workspace --run-id <run-id>`.
  Exit code `0` and `workspace-evidence.json` must report `"level": "V4"`,
  `"verificationState": "verified"`, and `"readOnlyRecheck": true`.
- **Inspect the action result.** Open
  `artifacts/verify-sovrel/<run-id>/workspace-verified.png` and
  `workspace-verified.aria.txt`. The Projects page shows the logical Project,
  the registered folder row, the local Host, and **Verified** for the exact
  fixture name.
- **Confirm persistence independently.** Run
  `node .cursor/skills/verify-sovrel/scripts/sovrel-verify.mjs inspect get /api/workspaces --run-id <run-id> --save workspaces.json`.
  The saved response contains the same Workspace and a `verification.state` of
  `verified`; `workspace-evidence.json` records the independent GET executed by
  a session other than the browser session.
- **Confirm the negative boundary.** Before verification, the new path must be
  unverified and write-capable session/terminal actions must remain disabled.
  An ignored warning must not change `verification.state`.
- **Report gaps separately.** A verified local path proves local Host path
  authority only. SSH, UNC/network shares, real Provider sessions, and installed
  desktop behavior remain unverified unless their own journeys run.

## Gotchas

- A relative path, a path from another Host, or a path that does not exist may
  be rejected or remain unverified. Do not substitute a fixture URL for the
  missing folder.
- A successful toast is not the end state. Wait for the persisted **Verified**
  badge and the independent GET.
- The absolute temporary path is transient evidence input. Publish only the
  `$VERIFY_WORKSPACE/...` alias from the JSON evidence.
- Removing a Workspace registration never proves or authorizes deletion of the
  underlying folder.
- The verification state is authoritative only for the Host identity that
  produced it. Recreating or re-targeting a Host invalidates old mappings.
