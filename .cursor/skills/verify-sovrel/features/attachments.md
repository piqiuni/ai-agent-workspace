# Attachments

Attachments let a user add images or supported files to a Composer turn and
confirm that the selected Provider actually received the bytes and that history
shows the same attachment later.

## Sub-features

- `attachment-pick` selects one or more files from the file picker.
- `attachment-paste` adds a clipboard image to the draft.
- `attachment-capability` explains unsupported or unknown Provider modes before
  send instead of silently dropping content.
- `attachment-send` submits the turn only when the attachment is accepted.
- `attachment-history` reopens the session and reconciles the displayed
  attachment with receiver-side or persisted evidence.
- `attachment-reject` preserves the draft when media ownership, type, count, or
  size is invalid.

## How to get to it (user POV)

- Open or create a conversation on a Host and choose the attachment control in
  the Composer, or paste an image while the message field has focus.
- Inspect the attachment chip or preview before sending.
- Send the message and wait for an explicit accepted, failed, or unknown
  receipt.
- Reopen the conversation, and inspect the Provider transcript or receiver-side
  fixture, to confirm the same bytes and ordering.

## Driving it with verify-sovrel

Preconditions:

- `doctor --run-id <run-id>` passes.
- Use only a generated test PNG or text file inside the temporary workspace.
- Use a controllable local Provider fixture for receiver evidence. Never use a
  real paid model or personal account for the baseline V4 run.

- **Drive the browser path.** In the live loopback workbench, open the Composer
  and set one or more generated files on `.composer input[type="file"]` (or
  `fileInput[data-testid="draft-attach-trigger"]`'s sibling input). This invokes
  the same `attach()` path as the visible **Attach** button and paste handler.
  An image chip appears before send; an unsupported Provider disables or
  explains send without discarding the draft.
- **Send and observe.** Submit a unique text value with the attachment. Capture
  the optimistic/sent state and the terminal receipt. Unknown outcomes must
  lock that write and must not trigger an automatic second send.
- **Capture independent evidence.** Record the receiver fixture's received file
  count, media type, byte length, hash, and message correlation. Reopen the
  same conversation in a fresh browser context and capture its screenshot and
  ARIA snapshot.
- **Read the persisted view.** Use
  `node .cursor/skills/verify-sovrel/scripts/sovrel-verify.mjs inspect get <exact-GET-path-observed-for-the-conversation> --run-id <run-id> --save attachment-history.json`.
  The response must agree with the receiver fixture and the reopened UI.
- **Save proof.** Keep the action log, send receipt, provider receipt,
  screenshot, ARIA snapshot, and `attachment-history.json` under the current
  evidence directory. Record the hash, not the fixture's private absolute path.
- **Report gaps separately.** History rendering alone is V3/V4 UI evidence, not
  proof of Provider receipt. A real installed app, platform picker, or real
  Provider is V5 and requires its own run.

## Gotchas

- Never infer delivery from an image thumbnail or optimistic bubble.
- A text-only fallback after an image failure is a failed journey, not a pass.
- Provider capability must come from the selected Host, Provider, mode, and
  current revision. A stale or unknown capability cannot become supported.
- File ownership and path validation are server-authoritative. Browser upload
  names do not grant access outside the verified Workspace or media scope.
- Reject and unknown outcomes must preserve user text and must never replay a
  write automatically.
