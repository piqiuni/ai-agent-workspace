import type { ProviderId } from './contracts';
import type { Host } from './hosts';
import type { ProfileV1 } from './profiles';
import type { LogicalProject } from './projects';
import type { HostProviderCapability } from './providers';
import type { SessionSummary } from './sessions';
import type { VoiceDuplexSettingsPublic } from './voice';

export type QuickWindowMode = 'temporary' | 'project';
export type QuickWindowReopenBehavior = 'new-session' | 'resume-recent';

export interface QuickWindowProjectRef {
  hostId: string;
  logicalProjectId: string | null;
  workspaceId: string | null;
  cwd: string | null;
}

export interface QuickWindowSettings {
  enabled: boolean;
  shortcut: string;
  defaultMode: QuickWindowMode;
  defaultProject: QuickWindowProjectRef | null;
  defaultProvider: 'auto' | ProviderId;
  alwaysOnTop: boolean;
  hideOnBlurWhenUnpinned: boolean;
  startCompact: boolean;
  rememberBounds: boolean;
  reopenBehavior: QuickWindowReopenBehavior;
  autoNewMinutes: number;
  retentionDays: number;
}

export interface QuickWindowHistoryItem {
  identityKey: string;
  hostId: string;
  hostName: string;
  provider: ProviderId;
  sessionId: string;
  title: string;
  preview: string;
  updatedAt: number;
  tags: string[];
}

export interface CreateQuickWindowSessionInput {
  mode?: QuickWindowMode;
  hostId?: string;
  workspaceId?: string | null;
  cwd?: string | null;
  provider?: ProviderId | 'auto';
  model?: string;
  profileId?: string | null;
  title?: string;
}

export interface CreateQuickWindowSessionResponse {
  mode: QuickWindowMode;
  provider: ProviderId;
  hostId: string;
  sessionId: string;
  identityKey: string;
  ephemeral: boolean;
  cwd: string;
  workspaceId: string | null;
  projectId: string | null;
  session: SessionSummary;
}

export interface QuickWindowBootstrapResponse {
  settings: QuickWindowSettings;
  hosts: Host[];
  projects: LogicalProject[];
  profiles: ProfileV1[];
  history: QuickWindowHistoryItem[];
  voiceDuplexSettings: VoiceDuplexSettingsPublic;
  providerCapabilitiesByHost: Record<string, HostProviderCapability[]>;
}
