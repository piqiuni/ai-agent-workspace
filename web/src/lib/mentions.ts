import type { MentionCitation, ProviderId } from './api';

export interface MentionChipView {
  title: string;
  source: string;
  preview: string;
  snapshot: 'Live snapshot' | 'Frozen snapshot';
  capturedAt: number;
  itemCount: number;
  truncated: boolean;
}

export function mentionProviderLabel(provider: ProviderId): string {
  if (provider === 'agy') return 'AGY';
  if (provider === 'claude-code') return 'Claude Code';
  return 'Codex';
}

function collapse(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

export function mentionChipView(
  citation: MentionCitation,
  hostName?: string | null,
): MentionChipView {
  const previewSource = citation.summary.preview || citation.items[0]?.text || '';
  const preview = collapse(previewSource);
  return {
    title: collapse(citation.summary.title) || 'Untitled conversation',
    source: `${mentionProviderLabel(citation.source.providerId)} · ${
      hostName || citation.source.hostId
    }`,
    preview:
      preview.length > 160 ? `${preview.slice(0, 160).trimEnd()}…` : preview,
    snapshot: citation.snapshotState === 'frozen' ? 'Frozen snapshot' : 'Live snapshot',
    capturedAt: citation.capturedAt,
    itemCount: citation.items.length,
    truncated: citation.truncated,
  };
}

/**
 * The Gateway message input currently accepts text plus media only. Until it
 * accepts read-only citation context, the Composer must not silently drop a
 * chip or paste its text into the Provider-native message.
 */
export function mentionSendError(count: number): string | null {
  if (count <= 0) return null;
  return 'Conversation citations have no send protocol yet. Remove them to send this draft.';
}
