# Cross-host live agent messages

Live agent messages are separate from read-only `@host` context. A mention
remains a frozen or live citation with `readOnly: true`; it never sends input.
The live message API requires a stable Host, Provider, session, and
server-issued `agentGeneration`.

## Identity

```text
userId + hostId + providerId + providerInstanceId
  + sessionId + agentGeneration + messageId
```

`agentGeneration` is issued by the Gateway for one target incarnation.
Transport reconnects do not rotate it. A Host configuration replacement retires
the old generation and issues a new one. The API rejects a retired generation,
a mismatched session/Provider/Host, a disabled Host, an offline target, or an
unavailable constrained runner before dispatch.

The verified live subscription adapter in this slice is Codex app-server.
Providers without that structured turn stream fail with `provider_unsupported`
instead of returning a receipt that can never settle.

## Receipts and settlement

`receipt` records what the transport confirmed:

`accepted | queued | dispatched | delivered | steered | interrupted |
outcome_unknown`.

`settlement` independently records the target turn:

`completed | failed | canceled | outcome_unknown`.

A queue or dispatch acknowledgement never implies turn completion. An
interrupt mode first attempts a confirmed Provider interrupt, then sends the
follow-up with read-only authority. A lost Provider acknowledgement becomes
durable `outcome_unknown` and is never replayed automatically.

The request body accepts text and delivery mode only. Permission, sandbox,
cwd, shell, model, and effort fields are rejected so the cross-host link cannot
widen authority. The stable `messageId` plus a keyed request digest makes exact
retries return the existing receipt; different content under the same ID
returns `message_id_conflict`.

## Events and resume

Every event contains the reusable ADR 0047 envelope:

```text
eventId, messageId, hostId, providerId, providerInstanceId, sessionId,
turnId, agentGeneration, connectionEpoch, sequence,
observedAtClientMs, type, receiptState, settlementState, finalActivity
```

`GET /api/agent-messages/:messageId/events` returns a JSON snapshot by default.
`follow=1` opens SSE. `Last-Event-ID` or `cursor` resumes after the last durable
sequence. A cursor carrying a different connection epoch fails with
`connection_epoch_mismatch`; the client reloads the message snapshot instead of
guessing. Duplicate frames are ignored by sequence.

On a terminal Codex turn event the Gateway fetches the final activity with the
structured `thread/turns/list` RPC and stores a bounded, redacted result. It
does not poll the remote filesystem. The server and browser share the same
message/event identity shape used by ordered progress and speed projections.

## Errors

Stable codes include `host_disabled`, `provider_disabled`, `target_offline`,
`provider_unsupported`, `agent_generation_retired`, `agent_identity_mismatch`,
`permission_widening_forbidden`, `permission_blocked`, `target_busy`,
`message_id_conflict`, and `connection_epoch_mismatch`.
