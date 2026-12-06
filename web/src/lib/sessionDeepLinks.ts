import type { SessionSummary } from './api';
import type { MessageKey } from '../i18n/types';

export type DeepLinkProvider = 'codex' | 'agy' | 'claude-code' | 'paseo';

export interface SessionDeepLinkInfo {
  provider: DeepLinkProvider;
  rawId: string;
  url: string;
  labelKey: MessageKey;
  copiedKey: MessageKey;
}

export type DeepLinkSessionInput = Pick<
  SessionSummary,
  'id' | 'provider' | 'nativeId' | 'source' | 'conversationId'
>;

export function resolveDeepLinkProvider(session: DeepLinkSessionInput): DeepLinkProvider {
  if (
    session.source === 'paseo' ||
    session.id.startsWith('paseo:') ||
    String(session.provider ?? '').toLowerCase() === 'paseo'
  ) {
    return 'paseo';
  }
  if (session.provider === 'agy' || session.id.startsWith('agy:')) {
    return 'agy';
  }
  if (session.provider === 'claude-code' || session.id.startsWith('claude:')) {
    return 'claude-code';
  }
  return 'codex';
}

export function extractRawSessionId(
  session: DeepLinkSessionInput,
  provider = resolveDeepLinkProvider(session),
): string {
  if (provider === 'agy') {
    const candidate = session.conversationId || session.nativeId || session.id;
    return candidate.replace(/^agy:/i, '').trim();
  }
  if (provider === 'claude-code') {
    const candidate = session.nativeId || session.id;
    return candidate.replace(/^claude:/i, '').trim();
  }
  if (provider === 'paseo') {
    const candidate = session.nativeId || session.id;
    return candidate.replace(/^paseo:/i, '').trim();
  }
  const candidate = session.nativeId || session.id;
  return candidate.replace(/^codex:/i, '').trim();
}

export function buildSessionDeepLink(session: DeepLinkSessionInput): SessionDeepLinkInfo {
  const provider = resolveDeepLinkProvider(session);
  const rawId = extractRawSessionId(session, provider);
  if (provider === 'agy') {
    return {
      provider,
      rawId,
      url: `agy://conversations/${rawId}`,
      labelKey: 'common.contextMenu.copyAgyLink',
      copiedKey: 'common.contextMenu.copiedAgyLink',
    };
  }
  if (provider === 'claude-code') {
    return {
      provider,
      rawId,
      url: `claude://sessions/${rawId}`,
      labelKey: 'common.contextMenu.copyClaudeLink',
      copiedKey: 'common.contextMenu.copiedClaudeLink',
    };
  }
  if (provider === 'paseo') {
    return {
      provider,
      rawId,
      url: `paseo://agents/${rawId}`,
      labelKey: 'common.contextMenu.copyPaseoLink',
      copiedKey: 'common.contextMenu.copiedPaseoLink',
    };
  }
  return {
    provider: 'codex',
    rawId,
    url: `codex://threads/${rawId}`,
    labelKey: 'common.contextMenu.copyCodexLink',
    copiedKey: 'common.contextMenu.copiedCodexLink',
  };
}
