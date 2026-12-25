import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  GripVertical,
  Puzzle,
  Search,
  ShieldCheck,
} from 'lucide-react';
import type {
  Host,
  PluginDiagnostic,
  PluginEntrySlot,
  PluginManifestSummary,
  PluginQuickAction,
} from '../../../lib/api';
import type { ContributedStatusWidget } from '../../../lib/pluginContributions';
import {
  MEETINGS_PLUGIN_ID,
  isPluginActivityPinned,
  isPluginEnabled,
  moveIdByStep,
  reorderIds,
  type PluginEnabledPrefs,
} from '../../../lib/pluginPrefs';
import { useT } from '../../../i18n/store';
import {
  activityRegistry,
  type ActivityId,
  type ActivityRegistration,
} from '../activityRegistry';
import { InstalledPluginCard } from './InstalledPluginCard';
import {
  CAPABILITY_LABEL_KEYS,
  localizePluginDescription,
  localizePluginName,
} from './pluginLabels';
import { StatusWidgetsGrid } from './StatusWidgetsGrid';

export interface InstalledPluginsTabProps {
  plugins: readonly PluginManifestSummary[];
  optionalPlugins?: readonly PluginManifestSummary[];
  diagnostics: readonly PluginDiagnostic[];
  activities: readonly ActivityRegistration[];
  enabledPrefs: PluginEnabledPrefs;
  activityPinPrefs?: PluginEnabledPrefs;
  extensionWidgets: readonly ContributedStatusWidget[];
  hosts?: readonly Host[];
  loading: boolean;
  error: string;
  notice: string;
  uninstallingId: string | null;
  onTogglePlugin: (pluginId: string, nextEnabled: boolean) => void;
  onTogglePinToActivityBar?: (pluginId: string, nextPinned: boolean) => void;
  onReorderPlugins?: (orderedIds: string[]) => void;
  onReorderActivities?: (orderedIds: ActivityId[]) => void;
  onUninstallPlugin: (pluginId: string) => Promise<void>;
  onRunQuickAction: (action: PluginQuickAction) => void;
  onSelectActivity: (id: ActivityId) => void;
  autoLoad?: boolean;
}

type SlotFilter = 'all' | PluginEntrySlot;
type StateFilter = 'all' | 'enabled' | 'disabled';

export function InstalledPluginsTab({
  plugins,
  optionalPlugins = [],
  diagnostics,
  activities,
  enabledPrefs,
  activityPinPrefs = {},
  extensionWidgets,
  hosts = [],
  loading,
  error,
  notice,
  uninstallingId,
  onTogglePlugin,
  onTogglePinToActivityBar,
  onReorderPlugins,
  onReorderActivities,
  onUninstallPlugin,
  onRunQuickAction,
  onSelectActivity,
  autoLoad = true,
}: InstalledPluginsTabProps) {
  const { t } = useT();
  const [search, setSearch] = useState('');
  const [slotFilter, setSlotFilter] = useState<SlotFilter>('all');
  const [stateFilter, setStateFilter] = useState<StateFilter>('all');
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [confirmUninstallId, setConfirmUninstallId] = useState<string | null>(
    null,
  );
  const [dragPluginId, setDragPluginId] = useState<string | null>(null);
  const [dragOverPluginId, setDragOverPluginId] = useState<string | null>(null);
  const [dragActivityId, setDragActivityId] = useState<ActivityId | null>(null);
  const [dragOverActivityId, setDragOverActivityId] = useState<ActivityId | null>(null);

  const canReorderPlugins = Boolean(
    onReorderPlugins && !search.trim() && slotFilter === 'all' && stateFilter === 'all',
  );

  const applyActivityOrder = (nextIds: ActivityId[]) => {
    if (onReorderActivities) {
      onReorderActivities(nextIds);
    } else {
      activityRegistry.reorder(nextIds);
    }
  };

  const handleMovePlugin = (pluginId: string, direction: 'up' | 'down') => {
    if (!onReorderPlugins) return;
    const ids = plugins.map((p) => p.id);
    onReorderPlugins(moveIdByStep(ids, pluginId, direction));
  };

  const handleDropPlugin = (targetId: string) => {
    if (!onReorderPlugins || !dragPluginId || dragPluginId === targetId) return;
    const ids = plugins.map((p) => p.id);
    const fromIdx = ids.indexOf(dragPluginId);
    const toIdx = ids.indexOf(targetId);
    if (fromIdx >= 0 && toIdx >= 0) {
      onReorderPlugins(reorderIds(ids, fromIdx, toIdx));
    }
    setDragPluginId(null);
    setDragOverPluginId(null);
  };

  const handleMoveActivity = (activityId: ActivityId, direction: 'up' | 'down') => {
    const ids = activities.map((a) => String(a.id));
    applyActivityOrder(moveIdByStep(ids, String(activityId), direction) as ActivityId[]);
  };

  const handleDropActivity = (targetId: ActivityId) => {
    if (!dragActivityId || dragActivityId === targetId) return;
    const ids = activities.map((a) => String(a.id));
    const fromIdx = ids.indexOf(String(dragActivityId));
    const toIdx = ids.indexOf(String(targetId));
    if (fromIdx >= 0 && toIdx >= 0) {
      applyActivityOrder(reorderIds(ids, fromIdx, toIdx) as ActivityId[]);
    }
    setDragActivityId(null);
    setDragOverActivityId(null);
  };

  const enabledCount = useMemo(
    () =>
      plugins.filter((plugin) => isPluginEnabled(enabledPrefs, plugin.id))
        .length,
    [enabledPrefs, plugins],
  );

  const filteredPlugins = useMemo(() => {
    const q = search.trim().toLowerCase();
    return plugins.filter((plugin) => {
      const enabled = isPluginEnabled(enabledPrefs, plugin.id);
      if (slotFilter !== 'all' && plugin.entrySlot !== slotFilter) return false;
      if (stateFilter === 'enabled' && !enabled) return false;
      if (stateFilter === 'disabled' && enabled) return false;
      if (!q) return true;
      const haystack = [
        plugin.displayName,
        localizePluginName(plugin.id, plugin.displayName, t),
        plugin.id,
        plugin.description,
        localizePluginDescription(plugin.id, plugin.description, t),
        plugin.schemaVersion,
        ...plugin.capabilities,
        ...plugin.capabilities.map((cap) => t(CAPABILITY_LABEL_KEYS[cap])),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [enabledPrefs, plugins, search, slotFilter, stateFilter, t]);

  const optionalEnabledCount = useMemo(
    () =>
      optionalPlugins.filter((plugin) => isPluginEnabled(enabledPrefs, plugin.id))
        .length,
    [enabledPrefs, optionalPlugins],
  );

  const customActivities = activities.filter((item) => !item.builtIn);

  const toggleExpanded = (pluginId: string) => {
    setExpandedIds((prev) => ({ ...prev, [pluginId]: !prev[pluginId] }));
  };

  return (
    <div className="activity-canvas-grid activity-canvas-grid--two">
      {extensionWidgets.length > 0 ? (
        <div className="canvas-card--wide">
          <StatusWidgetsGrid
            widgets={extensionWidgets}
            hosts={hosts}
            autoLoad={autoLoad}
          />
        </div>
      ) : null}

      {optionalPlugins.length > 0 ? (
        <section
          className="canvas-card canvas-card--wide"
          aria-label={t('shell.plugins.optionalTitle')}
          data-testid="optional-builtin-plugins"
        >
          <header className="canvas-card__head">
            <div className="canvas-card__title-group">
              <Puzzle size={14} aria-hidden="true" />
              <h2 className="canvas-card__title">
                {t('shell.plugins.optionalTitle')}
              </h2>
            </div>
            <span className="canvas-chip">
              {t('shell.plugins.discoveredCount', {
                enabled: optionalEnabledCount,
                total: optionalPlugins.length,
              })}
            </span>
          </header>
          <p className="canvas-note">{t('shell.plugins.optionalSubtitle')}</p>
          <div className="plugin-manifest-grid" data-testid="optional-plugin-grid">
            {optionalPlugins.map((plugin) => (
              <InstalledPluginCard
                key={plugin.id}
                plugin={plugin}
                enabled={isPluginEnabled(enabledPrefs, plugin.id)}
                expanded={Boolean(expandedIds[plugin.id])}
                isConfirmingUninstall={false}
                isBusyUninstall={false}
                isBuiltInOptional
                showActivityPinToggle={plugin.id === MEETINGS_PLUGIN_ID}
                pinnedToActivityBar={isPluginActivityPinned(activityPinPrefs, plugin.id)}
                onToggleEnabled={onTogglePlugin}
                onToggleExpanded={toggleExpanded}
                onTogglePinToActivityBar={onTogglePinToActivityBar}
                onRequestUninstall={() => {}}
                onCancelUninstall={() => {}}
                onConfirmUninstall={() => {}}
                onRunQuickAction={onRunQuickAction}
              />
            ))}
          </div>
        </section>
      ) : null}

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

        {plugins.length > 0 ? (
          <div className="plugins-filter-bar">
            <label className="plugins-search-box">
              <Search size={13} aria-hidden="true" />
              <input
                type="search"
                value={search}
                aria-label={t('shell.plugins.searchLabel')}
                placeholder={t('shell.plugins.searchPlaceholder')}
                onChange={(event) => setSearch(event.target.value)}
              />
            </label>
            <div className="plugins-filter-pills" role="group" aria-label={t('shell.plugins.filterSlotAll')}>
              {(
                [
                  ['all', t('shell.plugins.filterSlotAll')],
                  ['extensions', t('shell.plugins.slotExtensions')],
                  ['collab', t('shell.plugins.slotCollab')],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  className={`collab-filter-pill${slotFilter === value ? ' is-active' : ''}`}
                  aria-pressed={slotFilter === value}
                  onClick={() => setSlotFilter(value)}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="plugins-filter-pills" role="group" aria-label={t('shell.plugins.filterStateAll')}>
              {(
                [
                  ['all', t('shell.plugins.filterStateAll')],
                  ['enabled', t('shell.plugins.stateEnabled')],
                  ['disabled', t('shell.plugins.stateDisabled')],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  className={`collab-filter-pill${stateFilter === value ? ' is-active' : ''}`}
                  aria-pressed={stateFilter === value}
                  onClick={() => setStateFilter(value)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {error ? <div className="field-error" role="alert">{error}</div> : null}
        {notice ? <div className="plugin-status-banner" role="status">{notice}</div> : null}

        {loading && plugins.length === 0 ? (
          <p className="canvas-note">{t('shell.plugins.loading')}</p>
        ) : plugins.length === 0 ? (
          error ? null : <p className="plugins-empty">{t('shell.plugins.empty')}</p>
        ) : filteredPlugins.length === 0 ? (
          <p className="plugins-empty" role="status">{t('shell.plugins.filterEmpty')}</p>
        ) : (
          <div
            className="plugin-manifest-grid"
            data-testid="plugin-manifest-grid"
          >
            {filteredPlugins.map((plugin, idx) => (
              <InstalledPluginCard
                key={plugin.id}
                plugin={plugin}
                enabled={isPluginEnabled(enabledPrefs, plugin.id)}
                expanded={Boolean(expandedIds[plugin.id])}
                isConfirmingUninstall={confirmUninstallId === plugin.id}
                isBusyUninstall={uninstallingId === plugin.id}
                draggable={canReorderPlugins}
                isDragOver={dragOverPluginId === plugin.id && dragPluginId !== plugin.id}
                canMoveUp={canReorderPlugins && idx > 0}
                canMoveDown={canReorderPlugins && idx < filteredPlugins.length - 1}
                onMoveUp={canReorderPlugins ? (id) => handleMovePlugin(id, 'up') : undefined}
                onMoveDown={canReorderPlugins ? (id) => handleMovePlugin(id, 'down') : undefined}
                onDragStart={(id) => setDragPluginId(id)}
                onDragOver={(id) => setDragOverPluginId(id)}
                onDrop={(id) => handleDropPlugin(id)}
                onDragEnd={() => {
                  setDragPluginId(null);
                  setDragOverPluginId(null);
                }}
                onToggleEnabled={onTogglePlugin}
                onToggleExpanded={toggleExpanded}
                showActivityPinToggle={plugin.id === MEETINGS_PLUGIN_ID}
                pinnedToActivityBar={isPluginActivityPinned(activityPinPrefs, plugin.id)}
                onTogglePinToActivityBar={onTogglePinToActivityBar}
                onRequestUninstall={(id) => setConfirmUninstallId(id)}
                onCancelUninstall={() => setConfirmUninstallId(null)}
                onConfirmUninstall={(id) => {
                  void onUninstallPlugin(id).finally(() =>
                    setConfirmUninstallId(null),
                  );
                }}
                onRunQuickAction={onRunQuickAction}
              />
            ))}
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
              {t('shell.plugins.diagnosticsCount', {
                count: diagnostics.length,
              })}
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
            {t('shell.extensions.registeredCount', {
              count: activities.length,
            })}
          </span>
        </header>

        <p className="canvas-note">{t('shell.extensions.reorderNote')}</p>

        <div className="canvas-list" data-testid="registered-activities-list">
          {activities.map((item, idx) => {
            const Glyph = item.icon;
            const title = item.labelKey
              ? t(item.labelKey)
              : item.label ?? String(item.id);
            const description = item.descriptionKey
              ? t(item.descriptionKey)
              : item.description ?? '';
            const isOver = dragOverActivityId === item.id && dragActivityId !== item.id;
            return (
              <div
                className={`canvas-row reorder-row${isOver ? ' is-drag-over' : ''}`}
                key={item.id}
                data-registered-activity={item.id}
                draggable
                onDragStart={(event) => {
                  event.dataTransfer?.setData('text/plain', String(item.id));
                  setDragActivityId(item.id);
                }}
                onDragOver={(event) => {
                  event.preventDefault();
                  setDragOverActivityId(item.id);
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  handleDropActivity(item.id);
                }}
                onDragEnd={() => {
                  setDragActivityId(null);
                  setDragOverActivityId(null);
                }}
              >
                <span
                  className="reorder-handle"
                  title={t('shell.extensions.dragHint')}
                  aria-hidden="true"
                >
                  <GripVertical size={14} />
                </span>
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
                <div className="canvas-row__actions">
                  <div className="reorder-controls">
                    <button
                      type="button"
                      className="button button--small button--ghost reorder-btn"
                      data-activity-move-up={item.id}
                      disabled={idx === 0}
                      aria-label={`${t('shell.extensions.moveUp')} ${title}`}
                      title={t('shell.extensions.moveUp')}
                      onClick={() => handleMoveActivity(item.id, 'up')}
                    >
                      <ArrowUp size={12} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="button button--small button--ghost reorder-btn"
                      data-activity-move-down={item.id}
                      disabled={idx === activities.length - 1}
                      aria-label={`${t('shell.extensions.moveDown')} ${title}`}
                      title={t('shell.extensions.moveDown')}
                      onClick={() => handleMoveActivity(item.id, 'down')}
                    >
                      <ArrowDown size={12} aria-hidden="true" />
                    </button>
                  </div>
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
          <li>{t('shell.plugins.boundaryV2')}</li>
          <li>{t('shell.extensions.boundaryRegistry')}</li>
          <li>{t('shell.extensions.boundaryCli')}</li>
          <li>{t('shell.extensions.boundaryReview')}</li>
        </ul>
      </section>
    </div>
  );
}
