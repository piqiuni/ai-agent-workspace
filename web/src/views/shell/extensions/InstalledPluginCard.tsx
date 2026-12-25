import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  GripVertical,
  Pin,
  PinOff,
  Trash2,
} from 'lucide-react';
import {
  PLUGIN_SCHEMA_V2,
  type PluginManifestSummary,
  type PluginQuickAction,
} from '../../../lib/api';
import { countPluginContributions } from '../../../lib/pluginContributions';
import { isSafePluginExternalUrl } from '../../../lib/pluginPrefs';
import { Spinner } from '../../../components/ui';
import { useT } from '../../../i18n/store';
import {
  CAPABILITY_LABEL_KEYS,
  localizePluginDescription,
  localizePluginName,
  localizePluginPanelSummary,
  localizePluginQuickActionLabel,
  localizePresetRole,
  localizeStarterWidget,
  localizeTargetProvider,
  localizeTemplateCategory,
  WIDGET_SOURCE_LABEL_KEYS,
} from './pluginLabels';

export interface InstalledPluginCardProps {
  plugin: PluginManifestSummary;
  enabled: boolean;
  expanded: boolean;
  isConfirmingUninstall: boolean;
  isBusyUninstall: boolean;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  draggable?: boolean;
  isDragOver?: boolean;
  onMoveUp?: (pluginId: string) => void;
  onMoveDown?: (pluginId: string) => void;
  onDragStart?: (pluginId: string) => void;
  onDragOver?: (pluginId: string) => void;
  onDrop?: (pluginId: string) => void;
  onDragEnd?: () => void;
  onToggleEnabled: (pluginId: string, nextEnabled: boolean) => void;
  onToggleExpanded: (pluginId: string) => void;
  onRequestUninstall: (pluginId: string) => void;
  onCancelUninstall: () => void;
  onConfirmUninstall: (pluginId: string) => void;
  onRunQuickAction: (action: PluginQuickAction) => void;
  isBuiltInOptional?: boolean;
  showActivityPinToggle?: boolean;
  pinnedToActivityBar?: boolean;
  onTogglePinToActivityBar?: (pluginId: string, nextPinned: boolean) => void;
}

export function InstalledPluginCard({
  plugin,
  enabled,
  expanded,
  isConfirmingUninstall,
  isBusyUninstall,
  canMoveUp = false,
  canMoveDown = false,
  draggable = false,
  isDragOver = false,
  onMoveUp,
  onMoveDown,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
  onToggleEnabled,
  onToggleExpanded,
  onRequestUninstall,
  onCancelUninstall,
  onConfirmUninstall,
  onRunQuickAction,
  isBuiltInOptional = false,
  showActivityPinToggle = false,
  pinnedToActivityBar = false,
  onTogglePinToActivityBar,
}: InstalledPluginCardProps) {
  const { t } = useT();
  const safeUrl =
    plugin.capabilities.includes('external-link') &&
    isSafePluginExternalUrl(plugin.externalUrl)
      ? plugin.externalUrl
      : null;
  const quickAction =
    plugin.capabilities.includes('quick-action') && plugin.quickAction
      ? plugin.quickAction
      : null;
  const safeLinks = plugin.capabilities.includes('links-group')
    ? (plugin.links ?? []).filter((item) => isSafePluginExternalUrl(item.url))
    : [];
  const counts = countPluginContributions(plugin);
  const localizedName = localizePluginName(plugin.id, plugin.displayName, t);
  const localizedDesc = localizePluginDescription(plugin.id, plugin.description, t);
  const localizedPanel = localizePluginPanelSummary(
    plugin.id,
    plugin.panelSummary ?? localizedDesc,
    t,
  );

  return (
    <article
      className={`plugin-manifest-card${
        enabled ? '' : ' plugin-manifest-card--disabled'
      }${isDragOver ? ' is-drag-over' : ''}`}
      data-plugin-id={plugin.id}
      data-plugin-enabled={enabled ? 'true' : 'false'}
      draggable={draggable || undefined}
      onDragStart={(event) => {
        if (!draggable) return;
        event.dataTransfer?.setData('text/plain', plugin.id);
        onDragStart?.(plugin.id);
      }}
      onDragOver={(event) => {
        if (!draggable) return;
        event.preventDefault();
        onDragOver?.(plugin.id);
      }}
      onDrop={(event) => {
        if (!draggable) return;
        event.preventDefault();
        onDrop?.(plugin.id);
      }}
      onDragEnd={() => onDragEnd?.()}
    >
      <div className="plugin-manifest-card__head">
        {draggable ? (
          <span
            className="reorder-handle"
            title={t('shell.extensions.dragHint')}
            aria-hidden="true"
          >
            <GripVertical size={14} />
          </span>
        ) : null}
        <div className="plugin-manifest-card__identity">
          <div className="plugin-manifest-card__title-row">
            <span className="plugin-manifest-card__name">
              {localizedName}
            </span>
            <code className="canvas-code">{plugin.id}</code>
            <span className="canvas-chip">v{plugin.version}</span>
            <span
              className={`canvas-chip${
                plugin.schemaVersion === PLUGIN_SCHEMA_V2
                  ? ' canvas-chip--accent'
                  : ''
              }`}
            >
              {plugin.schemaVersion === PLUGIN_SCHEMA_V2
                ? t('shell.plugins.schemaV2')
                : t('shell.plugins.schemaV1')}
            </span>
          </div>
          <p className="plugin-manifest-card__desc">{localizedDesc}</p>
        </div>

        <div className="plugin-manifest-card__head-controls">
          {onMoveUp && onMoveDown ? (
            <div className="reorder-controls">
              <button
                type="button"
                className="button button--small button--ghost reorder-btn"
                data-plugin-move-up={plugin.id}
                disabled={!canMoveUp}
                aria-label={`${t('shell.extensions.moveUp')} ${localizedName}`}
                title={t('shell.extensions.moveUp')}
                onClick={() => onMoveUp(plugin.id)}
              >
                <ArrowUp size={12} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="button button--small button--ghost reorder-btn"
                data-plugin-move-down={plugin.id}
                disabled={!canMoveDown}
                aria-label={`${t('shell.extensions.moveDown')} ${localizedName}`}
                title={t('shell.extensions.moveDown')}
                onClick={() => onMoveDown(plugin.id)}
              >
                <ArrowDown size={12} aria-hidden="true" />
              </button>
            </div>
          ) : null}

          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-label={t('shell.plugins.enableToggle', {
              name: localizedName,
            })}
            className="plugin-switch"
            onClick={() => onToggleEnabled(plugin.id, !enabled)}
          >
            <span className="plugin-switch__knob" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="plugin-manifest-card__caps">
        <span className={`canvas-chip${enabled ? ' canvas-chip--ok' : ''}`}>
          {enabled
            ? t('shell.plugins.stateEnabled')
            : t('shell.plugins.stateDisabled')}
        </span>
        <span className="canvas-chip">
          {plugin.entrySlot === 'collab'
            ? t('shell.plugins.slotCollab')
            : t('shell.plugins.slotExtensions')}
        </span>
        {isBuiltInOptional ? (
          <span className="canvas-chip">
            {t('shell.plugins.optionalBadge')}
          </span>
        ) : null}
        {enabled && showActivityPinToggle && pinnedToActivityBar ? (
          <span className="canvas-chip canvas-chip--ok">
            {t('shell.plugins.activityPinnedBadge')}
          </span>
        ) : null}
        {plugin.capabilities.map((cap) => (
          <span className="canvas-chip canvas-chip--accent" key={cap}>
            {t(CAPABILITY_LABEL_KEYS[cap])}
          </span>
        ))}
      </div>

      {enabled && plugin.capabilities.includes('readonly-panel') ? (
        <p className="plugin-manifest-card__panel">
          {localizedPanel}
        </p>
      ) : null}

      {enabled && safeLinks.length > 0 ? (
        <div className="plugin-links-group">
          {safeLinks.map((link) => (
            <a
              key={link.url}
              className="button button--small button--ghost"
              href={link.url}
              target="_blank"
              rel="noopener noreferrer"
              title={link.description ?? link.url}
            >
              <ExternalLink size={12} aria-hidden="true" />
              <span>{link.label}</span>
            </a>
          ))}
        </div>
      ) : null}

      {expanded && counts.total > 0 ? (
        <div className="plugin-details-panel">
          {counts.templates > 0 ? (
            <div className="plugin-details-group">
              <div className="plugin-details-group__title">
                {t('shell.plugins.detailTemplatesTitle', {
                  count: counts.templates,
                })}
              </div>
              {(plugin.promptTemplates ?? []).map((tpl) => (
                <div className="plugin-details-row" key={tpl.id}>
                  <strong>{tpl.title}</strong>
                  <span className="canvas-chip">
                    {t('shell.plugins.targetProvider', {
                      provider: localizeTargetProvider(tpl.targetProvider, t),
                    })}
                  </span>
                  {tpl.category ? (
                    <span className="canvas-chip">
                      {localizeTemplateCategory(tpl.category, t)}
                    </span>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}

          {counts.presets > 0 ? (
            <div className="plugin-details-group">
              <div className="plugin-details-group__title">
                {t('shell.plugins.detailPresetsTitle', {
                  count: counts.presets,
                })}
              </div>
              {(plugin.workflowPresets ?? []).map((preset) => (
                <div className="plugin-details-row" key={preset.id}>
                  <strong>{preset.title}</strong>
                  <span className="canvas-chip">
                    {t('shell.plugins.presetRole', {
                      role: localizePresetRole(preset.role, t),
                    })}
                  </span>
                  <span className="canvas-chip">
                    {t('shell.plugins.presetChecks', {
                      count: preset.suggestedChecks.length,
                    })}
                  </span>
                </div>
              ))}
            </div>
          ) : null}

          {counts.widgets > 0 ? (
            <div className="plugin-details-group">
              <div className="plugin-details-group__title">
                {t('shell.plugins.detailWidgetsTitle', {
                  count: counts.widgets,
                })}
              </div>
              {(plugin.statusWidgets ?? []).map((widget) => {
                const localizedWidget = localizeStarterWidget(
                  widget.id,
                  widget.title,
                  widget.subtitle,
                  t,
                );
                return (
                  <div className="plugin-details-row" key={widget.id}>
                    <strong>{localizedWidget.title}</strong>
                    <span className="canvas-chip canvas-chip--accent">
                      {t(WIDGET_SOURCE_LABEL_KEYS[widget.source])}
                    </span>
                  </div>
                );
              })}
            </div>
          ) : null}

          {safeLinks.length > 0 ? (
            <div className="plugin-details-group">
              <div className="plugin-details-group__title">
                {t('shell.plugins.detailLinksTitle', {
                  count: safeLinks.length,
                })}
              </div>
              {safeLinks.map((link) => (
                <div className="plugin-details-row" key={link.url}>
                  <strong>{link.label}</strong>
                  <code className="canvas-code">{link.url}</code>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="plugin-manifest-card__foot">
        <div className="canvas-row__actions">
          {enabled && safeUrl ? (
            <a
              className="button button--small button--ghost"
              href={safeUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              <ExternalLink size={12} aria-hidden="true" />
              <span>
                {plugin.externalLabel ?? t('shell.plugins.openExternal')}
              </span>
            </a>
          ) : null}
          {enabled && quickAction ? (
            <button
              type="button"
              className="button button--small"
              data-plugin-quick-action={quickAction}
              onClick={() => onRunQuickAction(quickAction)}
            >
              <ArrowUpRight size={12} aria-hidden="true" />
              <span>
                {localizePluginQuickActionLabel(
                  plugin.id,
                  quickAction,
                  plugin.quickActionLabel,
                  t,
                )}
              </span>
            </button>
          ) : null}
          {enabled && showActivityPinToggle && onTogglePinToActivityBar ? (
            <button
              type="button"
              className={`button button--small${
                pinnedToActivityBar ? ' button--accent' : ' button--ghost'
              }`}
              data-plugin-pin-activity={plugin.id}
              aria-pressed={pinnedToActivityBar}
              onClick={() => onTogglePinToActivityBar(plugin.id, !pinnedToActivityBar)}
            >
              {pinnedToActivityBar ? (
                <PinOff size={12} aria-hidden="true" />
              ) : (
                <Pin size={12} aria-hidden="true" />
              )}
              <span>
                {pinnedToActivityBar
                  ? t('shell.plugins.unpinActivityBar')
                  : t('shell.plugins.pinActivityBar')}
              </span>
            </button>
          ) : null}
          {counts.total > 0 ? (
            <button
              type="button"
              className="button button--small button--ghost"
              aria-expanded={expanded}
              onClick={() => onToggleExpanded(plugin.id)}
            >
              {expanded ? (
                <ChevronUp size={12} aria-hidden="true" />
              ) : (
                <ChevronDown size={12} aria-hidden="true" />
              )}
              <span>
                {expanded
                  ? t('shell.plugins.detailsHide')
                  : t('shell.plugins.detailsShow')}
              </span>
            </button>
          ) : null}
        </div>

        {isBuiltInOptional ? null : (
          <div className="canvas-row__actions">
            {isConfirmingUninstall ? (
              <>
                <span className="plugin-confirm-label">
                  {t('shell.plugins.uninstallConfirmPrompt', { id: plugin.id })}
                </span>
                <button
                  type="button"
                  className="button button--small button--ghost"
                  disabled={isBusyUninstall}
                  onClick={onCancelUninstall}
                >
                  {t('common.action.cancel')}
                </button>
                <button
                  type="button"
                  className="button button--small button--danger"
                  disabled={isBusyUninstall}
                  onClick={() => onConfirmUninstall(plugin.id)}
                >
                  {isBusyUninstall ? <Spinner size={12} /> : null}
                  <span>
                    {isBusyUninstall
                      ? t('shell.plugins.uninstalling')
                      : t('shell.plugins.uninstallConfirmAction')}
                  </span>
                </button>
              </>
            ) : (
              <button
                type="button"
                className="button button--small button--ghost"
                data-plugin-uninstall={plugin.id}
                disabled={isBusyUninstall}
                onClick={() => onRequestUninstall(plugin.id)}
              >
                <Trash2 size={12} aria-hidden="true" />
                <span>{t('shell.plugins.uninstall')}</span>
              </button>
            )}
          </div>
        )}
      </div>
    </article>
  );
}
