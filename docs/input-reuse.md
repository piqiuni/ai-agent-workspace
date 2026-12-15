# Personal input reuse

Refs #318 under parent #246. Contract: ADR 0032.

Composer and Quick Compose share a local-only personal input library. The
library stores plain text in `desktopBridge.storage` under
`sovrel.input-reuse.v1.<user-namespace>`. It is not server data, not a project
file, not encrypted, and not synchronized.

## Capture policy

Recent history is off by default and must be enabled in the input library.
With history enabled, only an explicit send that completes successfully records
the original user-authored text. Queued, failed, canceled, unknown,
preview-only, and template-insert-only actions are never history.

The library never captures attachments, citations, project selections, Provider
settings, paths, credentials, or dispatch capability tokens. Selecting an entry
only fills the editable draft and never calls a send endpoint.

## Bounds

| Entry | Limit |
| --- | --- |
| Recent inputs | 50 entries, 30 days |
| Saved templates | 100 entries |
| Text per entry | 32,000 characters |
| Serialized library | 2 MiB UTF-8 |

Recent overflow evicts only the oldest recent entry. Saved templates are never
silently evicted; a save that exceeds a bound fails visibly and keeps the edited
form available.

## UI behavior

The Composer and Quick Compose mention chips always expose a personal inputs
trigger. Users can search recent/saved text, enable or disable recent history,
save the current draft with a name, edit a saved template, pin it, delete it, or
clear recent history with explicit confirmation. `Enter` in an empty search
selects the first visible entry.

Disabling history clears recent entries. Saved templates remain until the user
deletes them. Unknown user identity disables reads and writes. Corrupt or full
storage does not block composing or sending.

## Validation

`web/test/input-reuse.test.ts` covers disabled capture, exact text, upsert,
recent/saved limits, expiry, cross-user isolation, corrupt payloads, byte
limits, editing, pinning, deletion, and draft-only semantics.

`web/test/input-reuse-ui.test.ts` covers the trigger, search, history control,
empty states, and the draft-only notice. The existing Quick Compose browser
smoke enables history, records one successful AGY send, verifies selection adds
to an existing draft without another request, saves/pins a named template,
restores it after reload, and checks Chinese/English at 1440 px and 390 px.
