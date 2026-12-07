import type { SessionSummary } from './api';

export type SessionStreamProvider = 'codex' | 'agy' | 'claude-code';
export type SessionStreamSurface = 'agent' | 'terminal' | 'service';

export interface SessionStreamIdentity {
  hostId: string | null;
  sessionId: string | null;
  provider: SessionStreamProvider;
  surface: SessionStreamSurface | null;
}

export interface SessionStreamRef {
  hostId: string;
  sessionId: string;
  provider: SessionStreamProvider;
  surface: SessionStreamSurface;
  /** Stable for the lifetime of one session stream; metadata is not part of it. */
  key: string;
}

/**
 * Provider identity comes from the canonical session id first so an index
 * refresh that temporarily drops the row cannot change which stream we open.
 */
export function sessionProviderFor(
  sessionId: string | null,
  indexed?: SessionSummary | null,
): SessionStreamProvider {
  if (sessionId?.startsWith('claude:')) return 'claude-code';
  if (sessionId?.startsWith('agy:')) return 'agy';
  const provider = indexed?.provider;
  if (provider === 'agy' || provider === 'claude-code') return provider;
  return 'codex';
}

export function resolveEffectiveSessionProvider({
  sessionId,
  session,
  provider,
  selectedClaude,
}: {
  sessionId?: string | null;
  session?: Pick<SessionSummary, 'provider'> | null;
  provider?: SessionStreamProvider | null;
  selectedClaude?: boolean;
}): SessionStreamProvider {
  if (sessionId?.startsWith('agy:')) return 'agy';
  if (sessionId?.startsWith('claude:')) return 'claude-code';
  if (
    session?.provider === 'agy' ||
    session?.provider === 'claude-code' ||
    session?.provider === 'codex'
  ) {
    return session.provider;
  }
  if (selectedClaude || provider === 'claude-code') return 'claude-code';
  if (provider === 'agy') return 'agy';
  return 'codex';
}

export function resolveAgyConversationId(
  sessionId?: string | null,
  session?: Pick<SessionSummary, 'provider' | 'nativeId'> | null,
  provider?: SessionStreamProvider | null,
): string | null {
  if (sessionId?.startsWith('agy:')) return sessionId.slice(4);
  if (provider === 'agy' || session?.provider === 'agy') {
    return session?.nativeId ?? sessionId ?? null;
  }
  return null;
}

export function sessionStreamKey(
  hostId: string,
  sessionId: string,
  provider: SessionStreamProvider,
  surface: SessionStreamSurface,
): string {
  return JSON.stringify([hostId, sessionId, provider, surface]);
}

/**
 * The transcript effect must only restart for these four identity fields.
 * Title, preview, status, unread, and every other index field are metadata.
 */
export function resolveSessionStream(
  identity: SessionStreamIdentity,
): SessionStreamRef | null {
  if (!identity.hostId || !identity.sessionId || !identity.surface) return null;
  return {
    hostId: identity.hostId,
    sessionId: identity.sessionId,
    provider: identity.provider,
    surface: identity.surface,
    key: sessionStreamKey(
      identity.hostId,
      identity.sessionId,
      identity.provider,
      identity.surface,
    ),
  };
}

export function sameSessionStream(
  left: SessionStreamRef | null,
  right: SessionStreamRef | null,
): boolean {
  if (left === null || right === null) return left === right;
  return left.key === right.key;
}
