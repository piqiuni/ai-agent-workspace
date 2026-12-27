import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  ApiError,
  type Host,
  type HostProviderCapability,
  type LogicalProject,
  type ProfileV1,
  type QuickWindowHistoryItem,
  type QuickWindowSettings,
  type SessionSummary,
  type User,
} from '../../lib/api';
import type {
  QuickWindowRecentDirectory,
  QuickWindowWorkspaceItem,
} from '../../lib/api/quickWindow';
import type { MessageKey } from '../../i18n/types';
import { quickWindowDesktop } from '../../lib/quickWindowDesktop';
import { setVoiceDuplexSettingsStore } from '../../lib/voiceDuplexStore';

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export interface UseQuickWindowBootstrapOptions {
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
  historyOpen: boolean;
  search: string;
  onApplySettings: (settings: QuickWindowSettings) => void;
  onUserHydrated?: (user: User) => void;
  onUnauthorized?: () => void;
  setGlobalWarning: (warning: string) => void;
  setGlobalError: (error: string) => void;
}

/**
 * Loads Quick Window startup state via a single aggregated `/bootstrap` request
 * and defers project session search (`indexedSessions`) until the history drawer
 * opens so summoning Quick Window never floods HTTP/1.1 connection slots.
 */
export function useQuickWindowBootstrap({
  t,
  historyOpen,
  search,
  onApplySettings,
  onUserHydrated,
  onUnauthorized,
  setGlobalWarning,
  setGlobalError,
}: UseQuickWindowBootstrapOptions) {
  const [hosts, setHosts] = useState<Host[]>([]);
  const [logicalProjects, setLogicalProjects] = useState<LogicalProject[]>([]);
  const [workspaces, setWorkspaces] = useState<QuickWindowWorkspaceItem[]>([]);
  const [recentDirectories, setRecentDirectories] = useState<QuickWindowRecentDirectory[]>([]);
  const [ephemeralItems, setEphemeralItems] = useState<QuickWindowHistoryItem[]>([]);
  const [projectSessions, setProjectSessions] = useState<SessionSummary[]>([]);
  const [projectSessionsTotal, setProjectSessionsTotal] = useState<number>(0);
  const [profiles, setProfiles] = useState<ProfileV1[]>([]);
  const [capabilitiesByHost, setCapabilitiesByHost] = useState<Record<string, HostProviderCapability[]>>({});
  const [bootstrapLoading, setBootstrapLoading] = useState(true);
  const [bootstrapError, setBootstrapError] = useState('');
  const [historyLoading, setHistoryLoading] = useState(false);

  const settingsAppliedRef = useRef(false);
  const mountedRef = useRef(true);
  const onApplySettingsRef = useRef(onApplySettings);
  onApplySettingsRef.current = onApplySettings;
  const onUserHydratedRef = useRef(onUserHydrated);
  onUserHydratedRef.current = onUserHydrated;
  const onUnauthorizedRef = useRef(onUnauthorized);
  onUnauthorizedRef.current = onUnauthorized;

  const loadBootstrap = useCallback(async () => {
    setBootstrapLoading(true);
    setBootstrapError('');
    try {
      const result = await api.quickWindowBootstrap();
      if (!mountedRef.current) return;
      if (result.user) {
        onUserHydratedRef.current?.(result.user);
      }
      setHosts(result.hosts);
      setLogicalProjects(result.projects);
      setWorkspaces(result.workspaces ?? []);
      setRecentDirectories(result.recentDirectories ?? []);
      setEphemeralItems(result.history);
      setProfiles(result.profiles);
      setCapabilitiesByHost(result.providerCapabilitiesByHost);
      if (result.voiceDuplexSettings) {
        setVoiceDuplexSettingsStore(result.voiceDuplexSettings);
      }
      if (!settingsAppliedRef.current) {
        settingsAppliedRef.current = true;
        onApplySettingsRef.current(result.settings);
        void quickWindowDesktop.setPinned(result.settings.alwaysOnTop);
        if (!result.settings.startCompact) {
          void quickWindowDesktop.resizeWindow({ expanded: true, anchor: 'top' });
        }
      }
    } catch (cause) {
      if (!mountedRef.current) return;
      if (cause instanceof ApiError && cause.status === 401 && onUnauthorizedRef.current) {
        onUnauthorizedRef.current();
        return;
      }
      const msg = messageOf(cause, t('dialog.quick.error.hosts'));
      setBootstrapError(msg);
      setGlobalError(msg);
    } finally {
      if (mountedRef.current) setBootstrapLoading(false);
    }
  }, [setGlobalError, t]);

  useEffect(() => {
    mountedRef.current = true;
    void loadBootstrap();
    return () => {
      mountedRef.current = false;
    };
  }, [loadBootstrap]);

  useEffect(() => {
    if (!historyOpen) return;
    let active = true;
    const timer = window.setTimeout(() => {
      setHistoryLoading(true);
      void api.indexedSessions({ search, archived: '0', ephemeral: 'exclude', limit: 30 })
        .then((result) => {
          if (!active) return;
          setProjectSessions(result.sessions);
          setProjectSessionsTotal(result.total ?? result.sessions.length);
          setGlobalWarning(result.warnings.length > 0 ? t('dialog.quick.someHostsUnavailable') : '');
        })
        .catch((cause) => {
          if (active) {
            setProjectSessions([]);
            setProjectSessionsTotal(0);
            setGlobalError(messageOf(cause, t('dialog.quick.error.search')));
          }
        })
        .finally(() => {
          if (active) setHistoryLoading(false);
        });
    }, 120);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [historyOpen, search, setGlobalError, setGlobalWarning, t]);

  return {
    hosts,
    logicalProjects,
    workspaces,
    recentDirectories,
    ephemeralItems,
    setEphemeralItems,
    projectSessions,
    projectSessionsTotal,
    profiles,
    capabilitiesByHost,
    setCapabilitiesByHost,
    bootstrapLoading,
    bootstrapError,
    historyLoading,
    loadBootstrap,
  };
}
