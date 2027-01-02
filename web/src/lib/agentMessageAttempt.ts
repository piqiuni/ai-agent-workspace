import type { AgentMessageMode, AgentMessageTargetIdentity } from './api/agentMessages'

export const AGENT_MESSAGE_TEXT_MAX_BYTES = 64 * 1024
const ATTEMPT_STORAGE_KEY = 'sovrel.agentMessage.pendingAttempt.v1'
const STORED_ATTEMPT = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DIGEST = /^[0-9a-f]{64}$/

export interface PendingAgentMessageAttempt {
  messageId: string
  requestDigest: string
}

export interface AgentMessageAttemptStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export interface AgentMessageAttemptInput {
  target: AgentMessageTargetIdentity
  mode: AgentMessageMode
  text: string
}

export function agentMessageTextBytes(text: string): number {
  return new TextEncoder().encode(text).byteLength
}

function browserAttemptStorage(): AgentMessageAttemptStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

function parsePending(raw: string | null): PendingAgentMessageAttempt | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as Partial<PendingAgentMessageAttempt>
    if (
      typeof value.messageId === 'string'
      && STORED_ATTEMPT.test(value.messageId)
      && typeof value.requestDigest === 'string'
      && DIGEST.test(value.requestDigest)
    ) {
      return { messageId: value.messageId, requestDigest: value.requestDigest }
    }
  } catch {
    /* malformed local state is ignored */
  }
  return null
}

function readPending(
  storage: AgentMessageAttemptStorage | null,
): PendingAgentMessageAttempt | null {
  try {
    return parsePending(storage?.getItem(ATTEMPT_STORAGE_KEY) ?? null)
  } catch {
    return null
  }
}

function writePending(
  storage: AgentMessageAttemptStorage | null,
  pending: PendingAgentMessageAttempt,
): void {
  try {
    storage?.setItem(ATTEMPT_STORAGE_KEY, JSON.stringify(pending))
  } catch {
    /* retain the in-memory attempt when browser storage is unavailable */
  }
}

async function attemptDigest(input: AgentMessageAttemptInput): Promise<string> {
  const target = input.target
  const canonical = JSON.stringify([
    target.userId,
    target.hostId,
    target.providerId,
    target.providerInstanceId,
    target.sessionId,
    target.agentGeneration,
    input.mode,
    input.text,
  ])
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(canonical),
  )
  return [...new Uint8Array(digest)]
    .map((value) => value.toString(16).padStart(2, '0'))
    .join('')
}

export async function preparePendingAgentMessageAttempt(
  input: AgentMessageAttemptInput,
  current: PendingAgentMessageAttempt | null,
  storage: AgentMessageAttemptStorage | null = browserAttemptStorage(),
): Promise<{ pending: PendingAgentMessageAttempt; reused: boolean }> {
  const requestDigest = await attemptDigest(input)
  const stored = readPending(storage)
  const existing = current?.requestDigest === requestDigest
    ? current
    : stored?.requestDigest === requestDigest
      ? stored
      : null
  if (existing) {
    writePending(storage, existing)
    return { pending: existing, reused: true }
  }
  const pending = {
    messageId: crypto.randomUUID(),
    requestDigest,
  }
  writePending(storage, pending)
  return { pending, reused: false }
}

export function clearPendingAgentMessageAttempt(
  storage: AgentMessageAttemptStorage | null = browserAttemptStorage(),
): void {
  try {
    storage?.removeItem(ATTEMPT_STORAGE_KEY)
  } catch {
    /* storage is an optimization, not write authority */
  }
}
