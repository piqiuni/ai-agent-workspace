import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Blocks,
  Bot,
  MessagesSquare,
  Puzzle,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import {
  api,
  type CollabTimelineResponse,
  type Host,
  type PluginCatalogEntry,
  type PluginDiagnostic,
  type PluginManifestSummary,
  type PluginQuickAction,
  type PluginsDiscoveryResponse,
  type User,
} from '../../lib/api';
import {
  OPTIONAL_BUILTIN_PLUGINS,
  aggregatePluginContributions,
  filterStatusWidgetsBySlot,
  pluginEcosystemStore,
} from '../../lib/pluginContributions';
import {
  MEETINGS_PLUGIN_ID,
  applyStoredOrder,
  isPluginEnabled,
  loadPluginActivityPinPrefs,
  loadPluginEnabledPrefs,
  loadPluginOrderPrefs,
  savePluginEnabledPrefs,
  savePluginOrderPrefs,
  setPluginActivityPinPref,
  type PluginEnabledPrefs,
} from '../../lib/pluginPrefs';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import {
  setPinnedActivityPref,
  syncMeetingsActivityRegistration,
  type ActivityId,
  type ActivityRegistration,
} from './activityRegistry';
import { CollabRoomPanel } from './CollabRoomPanel';
import { CatalogStudioTab } from './extensions/CatalogStudioTab';
import { InstalledPluginsTab } from './extensions/InstalledPluginsTab';
import { pluginErrorMessage } from './extensions/pluginLabels';
import type { StatusWidgetProjectionData } from './extensions/StatusWidgetsGrid';
import { McpSkillsPanel } from '../settings/mcpSkills/McpSkillsPanel';
import { setPendingSettingsGroup } from '../settings/view';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../../styles/components/35-plugins-collab.css');
}

export type ExtensionsTabId = 'plugins' | 'catalog' | 'collab' | 'mcp-skills';

const EMPTY_HOSTS: Host[] = [];

export interface ExtensionsSlotViewProps {
  activities: readonly ActivityRegistration[];
  onSelectActivity: (id: ActivityId) => void;
  user?: User;
  hosts?: Host[];
  onOpenSession?: (hostId: string, sessionId: string) => void;
  onOpenWorkerInspector?: () => void;
  onOpenInbox?: () => void;
  onOpenSettings?: () => void;
  initialTab?: ExtensionsTabId;
  /** Optional preloaded discovery payload for deterministic SSR/unit tests. */
  initialDiscovery?: PluginsDiscoveryResponse | null;
  /** Optional preloaded timeline payload for deterministic SSR/unit tests. */
  initialTimeline?: CollabTimelineResponse | null;
  /** Optional deterministic status widget projections for SSR/unit tests. */
  initialWidgetProjection?: StatusWidgetProjectionData | null;
  /** Optional preloaded studio JSON for deterministic SSR/unit tests. */
  initialStudioJson?: string;
  autoLoad?: boolean;
}

/**
 * Domain ④ (Extensions) full-canvas host (ADR 0025 & ADR 0027):
 *   - Tab 1 (`plugins`): Installed declarative plugin manifests (v1/v2), search
 *     & filter, local per-user enable/disable toggles, expandable contribution
 *     details, confirmed uninstall, sanitized diagnostics, and ActivityRegistry.
 *   - Tab 2 (`catalog`): Curated static starter catalog + interactive Manifest
 *     Studio (dry-run online validate + controlled local install).
 *   - Tab 3 (`collab`): Strictly read-only human-led CollabRoom timeline plus
 *     declarative `collab`-slot status widgets.
 */
export function ExtensionsSlotView({
  activities,
  onSelectActivity,
  user,
  hosts = EMPTY_HOSTS,
  onOpenSession,
  onOpenWorkerInspector,
  onOpenInbox,
  onOpenSettings,
  initialTab = 'plugins',
  initialDiscovery = null,
  initialTimeline = null,
  initialWidgetProjection = null,
  initialStudioJson,
  autoLoad = true,
}: ExtensionsSlotViewProps) {
  const { t } = useT();
  const userId = user?.id ?? 'anonymous';
  const [activeTab, setActiveTab] = useState<ExtensionsTabId>(initialTab);
  const [discovery, setDiscovery] = useState<PluginsDiscoveryResponse | null>(
    () => initialDiscovery ?? pluginEcosystemStore.getSnapshot().discovery,
  );
  const [loading, setLoading] = useState<boolean>(
    autoLoad && !initialDiscovery,
  );
  const [error, setError] = useState<string>('');
  const [notice, setNotice] = useState<string>('');
  const [uninstallingId, setUninstallingId] = useState<string | null>(null);
  const [copyingPrompt, setCopyingPrompt] = useState(false);
  const [enabledPrefs, setEnabledPrefs] = useState<PluginEnabledPrefs>(() =>
    loadPluginEnabledPrefs(userId),
  );
  const [activityPinPrefs, setActivityPinPrefs] = useState<PluginEnabledPrefs>(() =>
    loadPluginActivityPinPrefs(userId),
  );
  const [pluginOrder, setPluginOrder] = useState<string[]>(() =>
    loadPluginOrderPrefs(userId),
  );
  const loadSeqRef = useRef(0);

  useEffect(() => {
    setEnabledPrefs(loadPluginEnabledPrefs(userId));
    setActivityPinPrefs(loadPluginActivityPinPrefs(userId));
    setPluginOrder(loadPluginOrderPrefs(userId));
  }, [userId]);

  const loadDiscovery = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    try {
      const result = await api.plugins();
      if (seq !== loadSeqRef.current) return;
      setDiscovery(result);
      pluginEcosystemStore.setDiscovery(result);
      setError('');
      try {
        const serverPreferences = await api.pluginControlPreferences();
        if (serverPreferences.preferences && Object.keys(serverPreferences.preferences).length > 0) {
          const merged = {
            ...loadPluginEnabledPrefs(userId),
            ...serverPreferences.preferences,
          };
          savePluginEnabledPrefs(userId, merged);
          setEnabledPrefs(merged);
          pluginEcosystemStore.syncUser(userId);
        }
      } catch {
        // Discovery remains usable when Agent control preference sync is unavailable.
      }
    } catch (cause) {
      if (seq !== loadSeqRef.current) return;
      setError(pluginErrorMessage(cause, t('shell.plugins.loadError')));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (!autoLoad || initialDiscovery) return;
    void loadDiscovery();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [autoLoad, initialDiscovery, loadDiscovery]);

  const rawPlugins: readonly PluginManifestSummary[] = discovery?.plugins ?? [];
  const plugins = useMemo(
    () => applyStoredOrder(rawPlugins, pluginOrder),
    [pluginOrder, rawPlugins],
  );
  const optionalPlugins = useMemo(() => {
    const installedIds = new Set(rawPlugins.map((plugin) => plugin.id));
    return OPTIONAL_BUILTIN_PLUGINS.filter((plugin) => !installedIds.has(plugin.id));
  }, [rawPlugins]);
  const diagnostics: readonly PluginDiagnostic[] = discovery?.diagnostics ?? [];
  const catalog: readonly PluginCatalogEntry[] = useMemo(
    () => (discovery?.catalog ?? []).filter((entry) => entry.id !== MEETINGS_PLUGIN_ID),
    [discovery?.catalog],
  );

  const enabledCount = useMemo(
    () =>
      plugins.filter((plugin) => isPluginEnabled(enabledPrefs, plugin.id))
        .length,
    [enabledPrefs, plugins],
  );

  const contributions = useMemo(
    () => aggregatePluginContributions(plugins, enabledPrefs),
    [enabledPrefs, plugins],
  );

  const extensionWidgets = useMemo(
    () => filterStatusWidgetsBySlot(contributions.statusWidgets, 'extensions'),
    [contributions.statusWidgets],
  );

  const collabWidgets = useMemo(
    () => filterStatusWidgetsBySlot(contributions.statusWidgets, 'collab'),
    [contributions.statusWidgets],
  );

  const collabPlugins = useMemo(
    () =>
      plugins.filter(
        (plugin) =>
          plugin.entrySlot === 'collab' &&
          isPluginEnabled(enabledPrefs, plugin.id),
      ),
    [enabledPrefs, plugins],
  );

  const handleTogglePlugin = useCallback(
    (pluginId: string, nextEnabled: boolean) => {
      pluginEcosystemStore.syncUser(userId);
      const updated = pluginEcosystemStore.togglePlugin(pluginId, nextEnabled);
      setEnabledPrefs(updated);
      if (pluginId === MEETINGS_PLUGIN_ID && !nextEnabled) {
        setActivityPinPrefs(
          setPluginActivityPinPref(userId, MEETINGS_PLUGIN_ID, false),
        );
        syncMeetingsActivityRegistration(false, false);
        setPinnedActivityPref(MEETINGS_PLUGIN_ID, false);
      }
      void api.setPluginEnabled(pluginId, nextEnabled).catch(cause => {
        setError(pluginErrorMessage(cause, t('shell.plugins.enablementSyncError')));
      });
    },
    [t, userId],
  );

  const handleTogglePinToActivityBar = useCallback(
    (pluginId: string, nextPinned: boolean) => {
      if (!isPluginEnabled(enabledPrefs, pluginId)) return;
      const updated = setPluginActivityPinPref(userId, pluginId, nextPinned);
      setActivityPinPrefs(updated);
      if (pluginId === MEETINGS_PLUGIN_ID) {
        syncMeetingsActivityRegistration(true, nextPinned);
        setPinnedActivityPref(MEETINGS_PLUGIN_ID, nextPinned);
      }
    },
    [enabledPrefs, userId],
  );

  const handleCopyAiPrompt = useCallback(async () => {
    setCopyingPrompt(true);
    setError('');
    setNotice('');
    try {
      const payload = await api.pluginCreationPrompt(activeTab === 'collab' ? 'collab' : 'extensions');
      const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
      if (clipboard?.writeText) {
        await clipboard.writeText(payload.prompt);
      } else {
        const area = document.createElement('textarea');
        area.value = payload.prompt;
        area.setAttribute('readonly', 'true');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        const copied = document.execCommand('copy');
        area.remove();
        if (!copied) throw new Error('copy_failed');
      }
      setNotice(t('shell.plugins.aiPromptCopied'));
    } catch (cause) {
      setError(pluginErrorMessage(cause, t('shell.plugins.aiPromptCopyError')));
    } finally {
      setCopyingPrompt(false);
    }
  }, [activeTab, t]);

  const handleReorderPlugins = useCallback(
    (orderedIds: string[]) => {
      const saved = savePluginOrderPrefs(userId, orderedIds);
      setPluginOrder(saved);
    },
    [userId],
  );

  const handleUninstallPlugin = useCallback(
    async (pluginId: string) => {
      setUninstallingId(pluginId);
      setError('');
      setNotice('');
      try {
        await api.uninstallPlugin(pluginId);
        await loadDiscovery();
        setNotice(t('shell.plugins.uninstallSuccess', { id: pluginId }));
      } catch (cause) {
        setError(pluginErrorMessage(cause, t('shell.plugins.uninstallError')));
      } finally {
        setUninstallingId(null);
      }
    },
    [loadDiscovery, t],
  );

  const handleQuickAction = useCallback(
    (action: PluginQuickAction) => {
      switch (action) {
        case 'open-sessions':
          onSelectActivity('sessions');
          break;
        case 'open-orchestrate':
          onSelectActivity('orchestrate');
          break;
        case 'open-nodes':
          onSelectActivity('nodes');
          break;
        case 'open-collab':
          setActiveTab('collab');
          break;
        case 'open-workers':
          onOpenWorkerInspector?.();
          break;
        case 'open-inbox':
          onOpenInbox?.();
          break;
        case 'open-settings':
          onOpenSettings?.();
          break;
        case 'open-meetings':
          onSelectActivity(MEETINGS_PLUGIN_ID);
          break;
      }
    },
    [onOpenInbox, onOpenSettings, onOpenWorkerInspector, onSelectActivity],
  );

  return (
    <div className="plugins-shell" data-extensions-tab={activeTab}>
      <div className="plugins-tabs">
        <div
          className="plugins-tabs__group"
          role="tablist"
          aria-label={t('shell.plugins.tabsLabel')}
          onKeyDown={event => {
            const tabs = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
            const index = tabs.indexOf(event.target as HTMLButtonElement);
            if (index < 0) return;
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 :
              event.key === 'ArrowRight' ? (index + 1) % tabs.length :
              event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length : -1;
            if (next < 0) return;
            event.preventDefault();
            tabs[next]?.focus();
          }}
        >
          <button
            type="button"
            role="tab"
            tabIndex={activeTab === 'plugins' ? 0 : -1}
            aria-selected={activeTab === 'plugins'}
            className={`plugins-tabs__tab${activeTab === 'plugins' ? ' is-active' : ''}`}
            data-extensions-tab-button="plugins"
            onClick={() => setActiveTab('plugins')}
          >
            <Puzzle size={13} aria-hidden="true" />
            <span>{t('shell.plugins.tabPlugins')}</span>
            <span className="canvas-chip">
              {t('shell.plugins.discoveredCount', {
                enabled: enabledCount,
                total: plugins.length,
              })}
            </span>
          </button>

          <button
            type="button"
            role="tab"
            tabIndex={activeTab === 'catalog' ? 0 : -1}
            aria-selected={activeTab === 'catalog'}
            className={`plugins-tabs__tab${activeTab === 'catalog' ? ' is-active' : ''}`}
            data-extensions-tab-button="catalog"
            onClick={() => setActiveTab('catalog')}
          >
            <Sparkles size={13} aria-hidden="true" />
            <span>{t('shell.plugins.tabCatalog')}</span>
            {catalog.length > 0 ? (
              <span className="canvas-chip">{catalog.length}</span>
            ) : null}
          </button>

          <button
            type="button"
            role="tab"
            tabIndex={activeTab === 'collab' ? 0 : -1}
            aria-selected={activeTab === 'collab'}
            className={`plugins-tabs__tab${activeTab === 'collab' ? ' is-active' : ''}`}
            data-extensions-tab-button="collab"
            onClick={() => setActiveTab('collab')}
          >
            <MessagesSquare size={13} aria-hidden="true" />
            <span>{t('shell.plugins.tabCollab')}</span>
            <span className="canvas-chip canvas-chip--accent">
              {t('shell.collab.readOnlyBadge')}
            </span>
          </button>

          <button
            type="button"
            role="tab"
            tabIndex={activeTab === 'mcp-skills' ? 0 : -1}
            aria-selected={activeTab === 'mcp-skills'}
            className={`plugins-tabs__tab${activeTab === 'mcp-skills' ? ' is-active' : ''}`}
            data-extensions-tab-button="mcp-skills"
            onClick={() => setActiveTab('mcp-skills')}
          >
            <Blocks size={13} aria-hidden="true" />
            <span>{t('shell.plugins.tabMcpSkills')}</span>
          </button>
        </div>

        {activeTab !== 'collab' && activeTab !== 'mcp-skills' ? (
          <div className="plugins-tabs__actions">
            <button
              type="button"
              className="button button--small button--ghost"
              disabled={copyingPrompt}
              data-testid="copy-ai-plugin-prompt"
              onClick={() => void handleCopyAiPrompt()}
            >
              {copyingPrompt ? (
                <Spinner size={12} />
              ) : (
                <Bot size={12} aria-hidden="true" />
              )}
              <span>{t('shell.plugins.aiPrompt')}</span>
            </button>
            <button
              type="button"
              className="button button--small button--ghost"
              disabled={loading}
              onClick={() => void loadDiscovery()}
            >
              {loading ? (
                <Spinner size={12} />
              ) : (
                <RefreshCw size={12} aria-hidden="true" />
              )}
              <span>{t('shell.plugins.refresh')}</span>
            </button>
          </div>
        ) : null}
      </div>

      {activeTab === 'catalog' && error ? (
        <div className="field-error" role="alert" data-testid="extensions-error">{error}</div>
      ) : null}
      {activeTab === 'catalog' && notice ? (
        <div className="plugin-status-banner" role="status" data-testid="extensions-notice">
          {notice}
        </div>
      ) : null}

      {activeTab === 'mcp-skills' ? (
        <div className="plugins-mcp-skills-pane" data-testid="extensions-mcp-skills-pane">
          <div className="plugin-status-banner">
            <span>{t('shell.plugins.mcpSkillsNote')}</span>
            {onOpenSettings ? (
              <button
                type="button"
                className="button button--small button--ghost"
                data-testid="extensions-open-settings-mcp-skills"
                onClick={() => {
                  setPendingSettingsGroup('mcp-skills');
                  onOpenSettings();
                }}
              >
                {t('shell.plugins.openMcpSkillsInSettings')}
              </button>
            ) : null}
          </div>
          <McpSkillsPanel inExtensions />
        </div>
      ) : activeTab === 'collab' ? (
        <CollabRoomPanel
          hosts={hosts}
          onOpenSession={onOpenSession}
          collabPlugins={collabPlugins}
          collabWidgets={collabWidgets}
          onRunQuickAction={handleQuickAction}
          initialTimeline={initialTimeline}
          initialWidgetProjection={initialWidgetProjection}
          autoLoad={autoLoad}
        />
      ) : activeTab === 'catalog' ? (
        <CatalogStudioTab
          catalog={catalog}
          onInstalled={loadDiscovery}
          initialStudioJson={initialStudioJson}
        />
      ) : (
        <InstalledPluginsTab
          plugins={plugins}
          optionalPlugins={optionalPlugins}
          diagnostics={diagnostics}
          activities={activities}
          enabledPrefs={enabledPrefs}
          activityPinPrefs={activityPinPrefs}
          extensionWidgets={extensionWidgets}
          hosts={hosts}
          loading={loading}
          error={error}
          notice={notice}
          uninstallingId={uninstallingId}
          onTogglePlugin={handleTogglePlugin}
          onTogglePinToActivityBar={handleTogglePinToActivityBar}
          onReorderPlugins={handleReorderPlugins}
          onUninstallPlugin={handleUninstallPlugin}
          onRunQuickAction={handleQuickAction}
          onSelectActivity={onSelectActivity}
          autoLoad={autoLoad}
        />
      )}
    </div>
  );
}
