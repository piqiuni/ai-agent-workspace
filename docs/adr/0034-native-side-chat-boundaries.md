# ADR 0034: Native Side Chat Boundaries

- Status: Accepted
- Date: 2026-12-17
- Decision owner: user

## Context

Codex, Claude Code, and AGY expose different native ways to derive a child
conversation from a parent. A side chat is not a cross-Provider context fork:
it must keep the parent Provider, Host, and Workspace, and it must not continue
the parent task by accident.

## Decision

1. `ConversationSideChat` is a durable Gateway relation with `forkKind:
   "native"`, requested/effective storage, a reference boundary, lifecycle
   status, and a read-only permission.
2. Codex uses `thread/fork` with `threadSource: "tui_side_chat"` and
   `ephemeral` when temporary. A running parent is forked through its last
   completed turn. No context prompt is copied.
3. Claude Code uses `--resume <parent> --fork-session` on local Hosts and
   `--no-session-persistence` for temporary chats. The new session ID comes
   only from `system/init`; SSH remains `platform_unsupported`.
4. AGY uses ACP `session/fork` only after the adapter advertises
   `sessionCapabilities.fork`. Unknown or older adapters fail closed. Because
   ACP has no verified ephemeral guarantee, an ephemeral request is stored as
   persistent with `storageDowngraded: true`.
5. The child is hidden from the normal session index while its relation is
   open. Temporary close discards the Provider thread; persistent close keeps
   it for an explicit reopen.
6. Side chats are read-only. They cannot widen parent approvals, create a
   worktree, or start a sub-agent implicitly. Browser input can select only
   bounded model/effort fields and the first Claude message.

## Consequences

- A failed fork leaves the parent untouched and records a failed relation.
- Stale, offline, unverified, or unsupported targets return structured errors;
  no write is replayed after an unknown outcome.
- Real CLI parent/child stream smoke and real AGY ACP compatibility remain
  native acceptance work, separate from deterministic contract fixtures.
