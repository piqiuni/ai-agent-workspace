import type { MentionCitation, ProviderId } from './api';
import type { Translator } from '../i18n/store';

export interface MentionChipView {
  title: string;
  source: string;
  preview: string;
  snapshot: string;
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
  t?: Translator['t'],
): MentionChipView {
  const previewSource = citation.summary.preview || citation.items[0]?.text || '';
  const preview = collapse(previewSource);
  return {
    title:
      collapse(citation.summary.title) ||
      (t ? t('composer.picker.untitled') : 'Untitled conversation'),
    source: `${mentionProviderLabel(citation.source.providerId)} · ${
      hostName || citation.source.hostId
    }`,
    preview:
      preview.length > 160 ? `${preview.slice(0, 160).trimEnd()}…` : preview,
    snapshot:
      citation.snapshotState === 'frozen'
        ? t ? t('composer.snapshot.frozen') : 'Frozen snapshot'
        : t ? t('composer.snapshot.live') : 'Live snapshot',
    capturedAt: citation.capturedAt,
    itemCount: citation.items.length,
    truncated: citation.truncated,
  };
}

/**
 * AGY does not yet expose the read-only context contract. Codex can send
 * explicit snapshot IDs; neither provider receives pasted transcript text.
 */
export function mentionSendError(
  count: number,
  supported = true,
  t?: Translator['t'],
): string | null {
  if (count <= 0) return null;
  return supported
    ? null
    : t
      ? t('composer.block.citationsUnsupported')
      : 'Conversation citations are not supported by this provider. Remove them to send this draft.';
}
