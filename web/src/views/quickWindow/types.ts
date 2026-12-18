import type {
  ProviderId,
  QuickWindowMode,
  QuickWindowProjectRef,
  SessionSummary,
} from '../../lib/api';

export const QUICK_WINDOW_MAX_TABS = 8;

export const QUICK_WINDOW_PROVIDER_LABELS: Record<ProviderId, string> = {
  codex: 'Codex',
  agy: 'AGY',
  'claude-code': 'Claude Code',
};

export const QUICK_WINDOW_PROVIDER_ORDER: readonly ProviderId[] = [
  'codex',
  'agy',
  'claude-code',
];

export interface QuickWindowCaptureAttachment {
  id: string;
  name: string;
  mime: string;
  dataUrl: string;
  width: number;
  height: number;
  file: File;
}

export interface QuickWindowTab {
  id: string;
  mode: QuickWindowMode;
  project: QuickWindowProjectRef | null;
  provider: 'auto' | ProviderId;
  profileId: string;
  model: string;
  effort: string;
  session: SessionSummary | null;
  draft: string;
  attachments: QuickWindowCaptureAttachment[];
  sending: boolean;
  warning: string;
  error: string;
  createdAt: number;
}
