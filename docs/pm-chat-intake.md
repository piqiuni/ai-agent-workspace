# Conversation Task Collection

The message collection controls capture a selection within one message, or that
message's text. They do not upload the complete conversation or trigger an
Agent. The preview supports Inbox, a new ready task, or appending to a task.
Opening or cancelling the preview performs no backend writes.

Drafts are stored locally per signed-in user and project. A new selection starts
a fresh draft; existing drafts are restored through the explicit resume action.
The client records submission before transmission. A definite validation or
permission rejection leaves the draft editable. Offline or unknown outcomes
remain locked, including after reload, until reconciled outside this flow.

The server keeps separate operation identifiers and source/snapshot deduplication
claims. Unknown writes are never replayed. SQLite contains task references and a
tracker fingerprint only; the Markdown or GitHub task remains the content source.
Appending preserves the existing body. Source metadata contains the host,
provider, session, turn and message identities, without an executable URL.

Source navigation first verifies the complete host/provider/session identity
against the trusted session index. It then reveals the turn and focuses the
message. Missing, mismatched or unavailable history produces an explicit notice;
the task snapshot is retained. Inbox-to-ready is an explicit revision-checked
task update and does not imply execution, completion or acceptance.
