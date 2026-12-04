import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  ExternalLink,
  MessagesSquare,
  Puzzle,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import {
  api,
  ApiError,
  type CollabTimelineResponse,
  type Host,
  type PluginCapability,
  type PluginDiagnostic,
  type PluginManifestSummary,
  type PluginQuickAction,
  type PluginsDiscoveryResponse,
  type User,
} from '../../lib/api';
import {
  isPluginEnabled,
  isSafePluginExternalUrl,
  loadPluginEnabledPrefs,
  setPluginEnabledPref,
  type PluginEnabledPrefs,
} from '../../lib/pluginPrefs';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import type { MessageKey } from '../../i18n/types';
import type { ActivityId, ActivityRegistration } from './activityRegistry';
import { CollabRoomPanel } from './CollabRoomPanel';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../../styles/components/35-plugins-collab.css');
}

export type ExtensionsTabId = 'plugins' | 'collab';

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
  autoLoad?: boolean;
}

const CAPABILITY_LABEL_KEYS: Record<PluginCapability, MessageKey> = {
  'readonly-panel': 'shell.plugins.capReadonlyPanel',
  'external-link': 'shell.plugins.capExternalLink',
  'quick-action': 'shell.plugins.capQuickAction',
};

const QUICK_ACTION_KEYS: Record<PluginQuickAction, MessageKey> = {
  'open-sessions': 'shell.plugins.quickAction.open-sessions',
  'open-orchestrate': 'shell.plugins.quickAction.open-orchestrate',
  'open-nodes': 'shell.plugins.quickAction.open-nodes',
  'open-collab': 'shell.plugins.quickAction.open-collab',
  'open-workers': 'shell.plugins.quickAction.open-workers',
  'open-inbox': 'shell.plugins.quickAction.open-inbox',
  'open-settings': 'shell.plugins.quickAction.open-settings',
};

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

/**
 * Domain ④ (Extensions) full-canvas host (ADR 0025):
 *   - Tab 1: Declarative local plugin manifests (`sovrel-plugin-v1`), per-user
 *     local enable/disable switches, sanitized diagnostics, ActivityRegistry
 *     domains, and ADR 0025 / ADR 0017 security boundaries.
 *   - Tab 2: Human-led strictly read-only CollabRoom multi-source timeline.
 */
export function ExtensionsSlotView({
  activities,
  onSelectActivity,
  user,
  hosts = [],
  onOpenSession,
  onOpenWorkerInspector,
  onOpenInbox,
  onOpenSettings,
  initialTab = 'plugins',
  initialDiscovery = null,
  initialTimeline = null,
  autoLoad = true,
}: ExtensionsSlotViewProps) {
  const { t } = useT();
  const userId = user?.id ?? 'anonymous';
  const [activeTab, setActiveTab] = useState<ExtensionsTabId>(initialTab);
  const [discovery, setDiscovery] = useState<PluginsDiscoveryResponse | null>(
    initialDiscovery,
  );
  const [loading, setLoading] = useState<boolean>(autoLoad && !initialDiscovery);
  const [error, setError] = useState<string>('');
  const [enabledPrefs, setEnabledPrefs] = useState<PluginEnabledPrefs>(() =>
    loadPluginEnabledPrefs(userId),
  );

  useEffect(() => {
    setEnabledPrefs(loadPluginEnabledPrefs(userId));
  }, [userId]);

  const loadDiscovery = useCallback(async () => {
    setLoading(true);
    try {
      const result = await api.plugins();
      setDiscovery(result);
      setError('');
    } catch (cause) {
      setError(messageOf(cause, t('shell.plugins.loadError')));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (!autoLoad || initialDiscovery) return;
    void loadDiscovery();
  }, [autoLoad, initialDiscovery, loadDiscovery]);

  const plugins: readonly PluginManifestSummary[] = discovery?.plugins ?? [];
  const diagnostics: readonly PluginDiagnostic[] = discovery?.diagnostics ?? [];
  const customActivities = activities.filter((item) => !item.builtIn);

  const enabledCount = useMemo(
    () => plugins.filter((plugin) => isPluginEnabled(enabledPrefs, plugin.id)).length,
    [enabledPrefs, plugins],
  );

  const collabPlugins = useMemo(
    () =>
      plugins.filter(
        (plugin) =>
          plugin.entrySlot === 'collab' && isPluginEnabled(enabledPrefs, plugin.id),
      ),
    [enabledPrefs, plugins],
  );

  const handleTogglePlugin = useCallback(
    (pluginId: string, nextEnabled: boolean) => {
      const updated = setPluginEnabledPref(userId, pluginId, nextEnabled);
      setEnabledPrefs(updated);
    },
    [userId],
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
        >
          <button
            type="button"
            role="tab"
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
        </div>

        {activeTab === 'plugins' ? (
          <div className="plugins-tabs__actions">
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

      {activeTab === 'collab' ? (
        <CollabRoomPanel
          hosts={hosts}
          onOpenSession={onOpenSession}
          collabPlugins={collabPlugins}
          onRunQuickAction={handleQuickAction}
          initialTimeline={initialTimeline}
          autoLoad={autoLoad}
        />
      ) : (
        <div className="activity-canvas-grid activity-canvas-grid--two">
          <section
            className="canvas-card canvas-card--wide"
            aria-label={t('shell.plugins.discoveredTitle')}
          >
            <header className="canvas-card__head">
              <div className="canvas-card__title-group">
                <Puzzle size={14} aria-hidden="true" />
                <h2 className="canvas-card__title">
                  {t('shell.plugins.discoveredTitle')}
                </h2>
              </div>
              <span className="canvas-chip">
                {t('shell.plugins.discoveredCount', {
                  enabled: enabledCount,
                  total: plugins.length,
                })}
              </span>
            </header>

            <p className="canvas-note">{t('shell.plugins.localPrefsNote')}</p>

            {error ? <div className="field-error">{error}</div> : null}

            {loading && plugins.length === 0 ? (
              <p className="canvas-note">{t('shell.plugins.loading')}</p>
            ) : plugins.length === 0 ? (
              <p className="canvas-note">{t('shell.plugins.empty')}</p>
            ) : (
              <div className="plugin-manifest-grid" data-testid="plugin-manifest-grid">
                {plugins.map((plugin) => {
                  const enabled = isPluginEnabled(enabledPrefs, plugin.id);
                  const safeUrl =
                    plugin.capabilities.includes('external-link') &&
                    isSafePluginExternalUrl(plugin.externalUrl)
                      ? plugin.externalUrl
                      : null;
                  const quickAction =
                    plugin.capabilities.includes('quick-action') && plugin.quickAction
                      ? plugin.quickAction
                      : null;
                  return (
                    <article
                      className={`plugin-manifest-card${
                        enabled ? '' : ' plugin-manifest-card--disabled'
                      }`}
                      key={plugin.id}
                      data-plugin-id={plugin.id}
                      data-plugin-enabled={enabled ? 'true' : 'false'}
                    >
                      <div className="plugin-manifest-card__head">
                        <div className="plugin-manifest-card__identity">
                          <div className="plugin-manifest-card__title-row">
                            <span className="plugin-manifest-card__name">
                              {plugin.displayName}
                            </span>
                            <code className="canvas-code">{plugin.id}</code>
                            <span className="canvas-chip">v{plugin.version}</span>
                          </div>
                          <p className="plugin-manifest-card__desc">
                            {plugin.description}
                          </p>
                        </div>

                        <button
                          type="button"
                          role="switch"
                          aria-checked={enabled}
                          aria-label={t('shell.plugins.enableToggle', {
                            name: plugin.displayName,
                          })}
                          className="plugin-switch"
                          onClick={() => handleTogglePlugin(plugin.id, !enabled)}
                        >
                          <span className="plugin-switch__knob" aria-hidden="true" />
                        </button>
                      </div>

                      <div className="plugin-manifest-card__caps">
                        <span
                          className={`canvas-chip${
                            enabled ? ' canvas-chip--ok' : ''
                          }`}
                        >
                          {enabled
                            ? t('shell.plugins.stateEnabled')
                            : t('shell.plugins.stateDisabled')}
                        </span>
                        <span className="canvas-chip">
                          {plugin.entrySlot === 'collab'
                            ? t('shell.plugins.slotCollab')
                            : t('shell.plugins.slotExtensions')}
                        </span>
                        {plugin.capabilities.map((cap) => (
                          <span
                            className="canvas-chip canvas-chip--accent"
                            key={cap}
                          >
                            {t(CAPABILITY_LABEL_KEYS[cap])}
                          </span>
                        ))}
                      </div>

                      {enabled && plugin.capabilities.includes('readonly-panel') ? (
                        <p className="plugin-manifest-card__panel">
                          {plugin.panelSummary ?? plugin.description}
                        </p>
                      ) : null}

                      {enabled && (safeUrl || quickAction) ? (
                        <div className="plugin-manifest-card__foot">
                          <div className="canvas-row__actions">
                            {safeUrl ? (
                              <a
                                className="button button--small button--ghost"
                                href={safeUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                              >
                                <ExternalLink size={12} aria-hidden="true" />
                                <span>
                                  {plugin.externalLabel ??
                                    t('shell.plugins.openExternal')}
                                </span>
                              </a>
                            ) : null}
                            {quickAction ? (
                              <button
                                type="button"
                                className="button button--small"
                                onClick={() => handleQuickAction(quickAction)}
                              >
                                <ArrowUpRight size={12} aria-hidden="true" />
                                <span>
                                  {plugin.quickActionLabel ??
                                    t(QUICK_ACTION_KEYS[quickAction])}
                                </span>
                              </button>
                            ) : null}
                          </div>
                        </div>
                      ) : null}
                    </article>
                  );
                })}
              </div>
            )}
          </section>

          {diagnostics.length > 0 ? (
            <section
              className="canvas-card canvas-card--wide"
              aria-label={t('shell.plugins.diagnosticsTitle')}
            >
              <header className="canvas-card__head">
                <div className="canvas-card__title-group">
                  <AlertTriangle size={14} aria-hidden="true" />
                  <h2 className="canvas-card__title">
                    {t('shell.plugins.diagnosticsTitle')}
                  </h2>
                </div>
                <span className="canvas-chip canvas-chip--warn">
                  {t('shell.plugins.diagnosticsCount', { count: diagnostics.length })}
                </span>
              </header>

              <div className="plugin-diagnostics-list">
                {diagnostics.map((diag, idx) => (
                  <div
                    className="plugin-diagnostic-row"
                    key={`${diag.dirName}:${diag.code}:${idx}`}
                  >
                    <code className="canvas-code">{diag.dirName}</code>
                    <code className="canvas-code">{diag.code}</code>
                    <span className="plugin-diagnostic-row__detail">
                      {diag.detail}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          <section
            className="canvas-card"
            aria-label={t('shell.extensions.registeredTitle')}
          >
            <header className="canvas-card__head">
              <div className="canvas-card__title-group">
                <Puzzle size={14} aria-hidden="true" />
                <h2 className="canvas-card__title">
                  {t('shell.extensions.registeredTitle')}
                </h2>
              </div>
              <span className="canvas-chip">
                {t('shell.extensions.registeredCount', { count: activities.length })}
              </span>
            </header>

            <div className="canvas-list">
              {activities.map((item) => {
                const Glyph = item.icon;
                const title = item.labelKey
                  ? t(item.labelKey)
                  : item.label ?? String(item.id);
                const description = item.descriptionKey
                  ? t(item.descriptionKey)
                  : item.description ?? '';
                return (
                  <div className="canvas-row" key={item.id}>
                    <span className="canvas-row__icon" aria-hidden="true">
                      <Glyph size={15} />
                    </span>
                    <div className="canvas-row__main">
                      <div className="canvas-row__head">
                        <span className="canvas-row__title">{title}</span>
                        <code className="canvas-code">{item.id}</code>
                        <span
                          className={`canvas-chip${
                            item.builtIn ? '' : ' canvas-chip--accent'
                          }`}
                        >
                          {item.builtIn
                            ? t('shell.extensions.kindBuiltIn')
                            : t('shell.extensions.kindCustom')}
                        </span>
                        {item.keepAlive ? (
                          <span className="canvas-chip canvas-chip--ok">
                            {t('shell.extensions.keepAlive')}
                          </span>
                        ) : null}
                      </div>
                      {description ? (
                        <p className="canvas-row__meta">{description}</p>
                      ) : null}
                    </div>
                    <span className="canvas-row__aside">
                      {t('shell.extensions.order', { order: item.order })}
                    </span>
                    {item.id !== 'extensions' ? (
                      <button
                        type="button"
                        className="button button--small button--ghost"
                        onClick={() => onSelectActivity(item.id)}
                      >
                        {t('common.action.open')}
                      </button>
                    ) : null}
                  </div>
                );
              })}
            </div>

            {customActivities.length === 0 ? (
              <p className="canvas-note">{t('shell.extensions.customEmpty')}</p>
            ) : null}
          </section>

          <section
            className="canvas-card"
            aria-label={t('shell.extensions.roadmapTitle')}
          >
            <header className="canvas-card__head">
              <div className="canvas-card__title-group">
                <ShieldCheck size={14} aria-hidden="true" />
                <h2 className="canvas-card__title">
                  {t('shell.extensions.roadmapTitle')}
                </h2>
              </div>
            </header>

            <p className="canvas-copy">{t('shell.extensions.roadmapBody')}</p>

            <ul className="canvas-bullets">
              <li>{t('shell.plugins.boundaryNoExec')}</li>
              <li>{t('shell.extensions.boundaryRegistry')}</li>
              <li>{t('shell.extensions.boundaryCli')}</li>
              <li>{t('shell.extensions.boundaryReview')}</li>
            </ul>
          </section>
        </div>
      )}
    </div>
  );
}
