import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownUp,
  ArrowUpRight,
  ExternalLink,
  MessagesSquare,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import {
  api,
  ApiError,
  type CollabTimelineEntry,
  type CollabTimelineOrder,
  type CollabTimelineResponse,
  type CollabTimelineSource,
  type CollabTimelineSourceFilter,
  type Host,
  type PluginManifestSummary,
  type PluginQuickAction,
} from '../../lib/api';
import { formatRelative } from '../../lib/format';
import type { ContributedStatusWidget } from '../../lib/pluginContributions';
import { isSafePluginExternalUrl } from '../../lib/pluginPrefs';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import type { MessageKey } from '../../i18n/types';
import {
  localizeCollabStatus,
  localizePluginDescription,
  localizePluginName,
  localizePluginPanelSummary,
  localizePluginQuickActionLabel,
} from './extensions/pluginLabels';
import {
  StatusWidgetsGrid,
  type StatusWidgetProjectionData,
} from './extensions/StatusWidgetsGrid';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../../styles/components/35-plugins-collab.css');
}

export interface CollabRoomPanelProps {
  hosts?: Host[];
  onOpenSession?: (hostId: string, sessionId: string) => void;
  collabPlugins?: readonly PluginManifestSummary[];
  collabWidgets?: readonly ContributedStatusWidget[];
  onRunQuickAction?: (action: PluginQuickAction) => void;
  /** Optional preloaded timeline for deterministic SSR/unit tests. */
  initialTimeline?: CollabTimelineResponse | null;
  /** Optional deterministic projection data for status widget unit tests. */
  initialWidgetProjection?: StatusWidgetProjectionData | null;
  autoLoad?: boolean;
}

const EMPTY_HOSTS: Host[] = [];
const EMPTY_PLUGINS: readonly PluginManifestSummary[] = [];
const EMPTY_WIDGETS: readonly ContributedStatusWidget[] = [];

const SOURCE_BADGE_KEYS: Record<CollabTimelineSource, MessageKey> = {
  'agy-swarm': 'shell.collab.badgeAgySwarm',
  'codex-worker': 'shell.collab.badgeCodexWorker',
  delegation: 'shell.collab.badgeDelegation',
};

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

function sourceChipClass(source: CollabTimelineSource): string {
  if (source === 'agy-swarm') return 'canvas-chip canvas-chip--accent';
  if (source === 'codex-worker') return 'canvas-chip canvas-chip--ok';
  return 'canvas-chip canvas-chip--warn';
}

function statusChipClass(status: string): string {
  const normalized = status.toLowerCase();
  if (normalized === 'succeeded' || normalized === 'confirmed') {
    return 'canvas-chip canvas-chip--ok';
  }
  if (
    normalized === 'failed' ||
    normalized === 'canceled' ||
    normalized === 'blocked' ||
    normalized === 'outcome_unknown'
  ) {
    return 'canvas-chip canvas-chip--danger';
  }
  return 'canvas-chip';
}

/**
 * ADR 0025 §2 & ADR 0017: Strictly read-only, human-led multi-source
 * collaboration timeline ("CollabRoom"). Aggregates AGY Swarm #seq messages,
 * normalized Codex Worker summaries, and delegation lifecycle events with
 * one-click jump back to the native session. Intentionally has NO compose
 * box, NO broadcast input, and NO agent-to-agent forwarding controls.
 */
export function CollabRoomPanel({
  hosts = EMPTY_HOSTS,
  onOpenSession,
  collabPlugins = EMPTY_PLUGINS,
  collabWidgets = EMPTY_WIDGETS,
  onRunQuickAction,
  initialTimeline = null,
  initialWidgetProjection = null,
  autoLoad = true,
}: CollabRoomPanelProps) {
  const { t } = useT();
  const [sourceFilter, setSourceFilter] = useState<CollabTimelineSourceFilter>('all');
  const [hostFilter, setHostFilter] = useState<string>('');
  const [order, setOrder] = useState<CollabTimelineOrder>('desc');
  const [timeline, setTimeline] = useState<CollabTimelineResponse | null>(initialTimeline);
  const [loading, setLoading] = useState<boolean>(autoLoad && !initialTimeline);
  const [error, setError] = useState<string>('');
  const loadSeqRef = useRef(0);

  const loadTimeline = useCallback(
    async (
      nextSource: CollabTimelineSourceFilter,
      nextHost: string,
      nextOrder: CollabTimelineOrder,
    ) => {
      const seq = ++loadSeqRef.current;
      setLoading(true);
      try {
        const result = await api.collabTimeline({
          source: nextSource,
          hostId: nextHost || undefined,
          order: nextOrder,
          limit: 100,
        });
        if (seq !== loadSeqRef.current) return;
        setTimeline(result);
        setError('');
      } catch (cause) {
        if (seq !== loadSeqRef.current) return;
        setError(messageOf(cause, t('shell.collab.loadError')));
      } finally {
        if (seq === loadSeqRef.current) setLoading(false);
      }
    },
    [t],
  );

  useEffect(() => {
    if (!autoLoad || initialTimeline) return;
    void loadTimeline(sourceFilter, hostFilter, order);
    return () => {
      loadSeqRef.current += 1;
    };
  }, [autoLoad, initialTimeline, loadTimeline, sourceFilter, hostFilter, order]);

  const counts = timeline?.counts ?? {
    all: 0,
    'agy-swarm': 0,
    'codex-worker': 0,
    delegation: 0,
  };

  const visibleItems: CollabTimelineEntry[] = useMemo(() => {
    const raw = timeline?.items ?? [];
    if (!initialTimeline) return raw;
    const filtered = raw.filter((entry) => {
      if (sourceFilter !== 'all' && entry.source !== sourceFilter) return false;
      if (hostFilter && entry.hostId !== hostFilter) return false;
      return true;
    });
    return [...filtered].sort((a, b) =>
      order === 'desc' ? b.timestamp - a.timestamp : a.timestamp - b.timestamp,
    );
  }, [hostFilter, initialTimeline, order, sourceFilter, timeline]);

  const handleSourceChange = (next: CollabTimelineSourceFilter) => {
    setSourceFilter(next);
  };

  const handleHostChange = (next: string) => {
    setHostFilter(next);
  };

  const handleToggleOrder = () => {
    setOrder((current) => (current === 'desc' ? 'asc' : 'desc'));
  };

  return (
    <section
      className="collab-room"
      data-collab-readonly="true"
      aria-label={t('shell.collab.title')}
    >
      <div className="collab-boundary-banner" role="note">
        <ShieldCheck size={15} aria-hidden="true" />
        <span>{t('shell.collab.boundaryBanner')}</span>
      </div>

      {collabWidgets.length > 0 ? (
        <StatusWidgetsGrid
          widgets={collabWidgets}
          hosts={hosts}
          timeline={timeline}
          initialProjection={initialWidgetProjection}
          autoLoad={autoLoad}
        />
      ) : null}

      {collabPlugins.length > 0 ? (
        <section
          className="canvas-card collab-plugins-strip"
          aria-label={t('shell.collab.pluginsStripTitle')}
        >
          <header className="canvas-card__head">
            <div className="canvas-card__title-group">
              <MessagesSquare size={14} aria-hidden="true" />
              <h2 className="canvas-card__title">
                {t('shell.collab.pluginsStripTitle')}
              </h2>
            </div>
            <span className="canvas-chip">
              {t('shell.extensions.registeredCount', { count: collabPlugins.length })}
            </span>
          </header>
          <div className="plugin-manifest-grid">
            {collabPlugins.map((plugin) => {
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
                ? (plugin.links ?? []).filter((item) =>
                    isSafePluginExternalUrl(item.url),
                  )
                : [];
              const localizedName = localizePluginName(
                plugin.id,
                plugin.displayName,
                t,
              );
              const localizedDesc = localizePluginDescription(
                plugin.id,
                plugin.description,
                t,
              );
              const localizedPanel = localizePluginPanelSummary(
                plugin.id,
                plugin.panelSummary ?? localizedDesc,
                t,
              );
              return (
                <article className="plugin-manifest-card" key={plugin.id}>
                  <div className="plugin-manifest-card__title-row">
                    <span className="plugin-manifest-card__name">
                      {localizedName}
                    </span>
                    <code className="canvas-code">{plugin.id}</code>
                  </div>
                  {plugin.capabilities.includes('readonly-panel') ? (
                    <p className="plugin-manifest-card__panel">
                      {localizedPanel}
                    </p>
                  ) : (
                    <p className="plugin-manifest-card__desc">{localizedDesc}</p>
                  )}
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
                          {plugin.externalLabel ?? t('shell.plugins.openExternal')}
                        </span>
                      </a>
                    ) : null}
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
                    {quickAction && onRunQuickAction ? (
                      <button
                        type="button"
                        className="button button--small"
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
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      ) : null}

      <section className="canvas-card" aria-label={t('shell.collab.title')}>
        <header className="canvas-card__head">
          <div className="canvas-card__title-group">
            <MessagesSquare size={14} aria-hidden="true" />
            <h2 className="canvas-card__title">{t('shell.collab.title')}</h2>
          </div>
          <div className="canvas-card__actions">
            <span className="canvas-chip canvas-chip--accent">
              {t('shell.collab.readOnlyBadge')}
            </span>
            <button
              type="button"
              className="button button--small button--ghost"
              disabled={loading}
              onClick={() => void loadTimeline(sourceFilter, hostFilter, order)}
            >
              {loading ? (
                <Spinner size={12} />
              ) : (
                <RefreshCw size={12} aria-hidden="true" />
              )}
              <span>{t('shell.collab.refresh')}</span>
            </button>
          </div>
        </header>

        <div className="collab-toolbar">
          <div
            className="collab-filter-pills"
            role="group"
            aria-label={t('shell.collab.filterSourceLabel')}
          >
            {(
              [
                ['all', t('shell.collab.sourceAll', { count: counts.all })],
                [
                  'agy-swarm',
                  t('shell.collab.sourceAgySwarm', { count: counts['agy-swarm'] }),
                ],
                [
                  'codex-worker',
                  t('shell.collab.sourceCodexWorker', {
                    count: counts['codex-worker'],
                  }),
                ],
                [
                  'delegation',
                  t('shell.collab.sourceDelegation', { count: counts.delegation }),
                ],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                className={`collab-filter-pill${
                  sourceFilter === value ? ' is-active' : ''
                }`}
                aria-pressed={sourceFilter === value}
                onClick={() => handleSourceChange(value)}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="collab-controls">
            <select
              className="collab-host-select"
              aria-label={t('shell.collab.filterHostLabel')}
              value={hostFilter}
              onChange={(event) => handleHostChange(event.target.value)}
            >
              <option value="">{t('shell.collab.filterAllHosts')}</option>
              {hosts.map((host) => (
                <option key={host.id} value={host.id}>
                  {host.name}
                </option>
              ))}
            </select>

            <button
              type="button"
              className="button button--small button--ghost"
              aria-label={t('shell.collab.orderToggle')}
              onClick={handleToggleOrder}
            >
              <ArrowDownUp size={12} aria-hidden="true" />
              <span>
                {order === 'desc'
                  ? t('shell.collab.orderNewest')
                  : t('shell.collab.orderOldest')}
              </span>
            </button>
          </div>
        </div>

        {error ? <div className="field-error">{error}</div> : null}

        {timeline?.truncated ? (
          <p className="canvas-note">{t('shell.collab.truncatedNotice')}</p>
        ) : null}

        {loading && visibleItems.length === 0 ? (
          <p className="canvas-note">{t('shell.collab.loading')}</p>
        ) : visibleItems.length === 0 ? (
          <p className="canvas-note">{t('shell.collab.empty')}</p>
        ) : (
          <div className="collab-timeline" data-testid="collab-timeline-list">
            {visibleItems.map((entry) => {
              const canJump = Boolean(entry.hostId && entry.sessionId && onOpenSession);
              return (
                <article
                  className="collab-entry"
                  key={entry.id}
                  data-collab-source={entry.source}
                >
                  <div className="collab-entry__body">
                    <div className="collab-entry__head">
                      <span className={sourceChipClass(entry.source)}>
                        {t(SOURCE_BADGE_KEYS[entry.source])}
                      </span>
                      {entry.seq !== null ? (
                        <span className="collab-entry__seq">#{entry.seq}</span>
                      ) : null}
                      <span className="collab-entry__actor">{entry.actor}</span>
                      <span className={statusChipClass(entry.status)}>
                        {localizeCollabStatus(entry.status, t)}
                      </span>
                      <span className="collab-entry__title">{entry.title}</span>
                    </div>

                    <p className="collab-entry__summary">{entry.summary}</p>

                    <div className="collab-entry__meta">
                      {entry.hostName ? <span>{entry.hostName}</span> : null}
                      {entry.changedFilesCount !== null ? (
                        <span className="canvas-chip">
                          {t('shell.collab.changedFiles', {
                            count: entry.changedFilesCount,
                          })}
                        </span>
                      ) : null}
                      {entry.tokensUsed !== null ? (
                        <span className="canvas-chip">
                          {t('shell.collab.tokensUsed', {
                            count: entry.tokensUsed,
                          })}
                        </span>
                      ) : null}
                      <span>{formatRelative(entry.timestamp)}</span>
                    </div>
                  </div>

                  <div className="collab-entry__actions">
                    {canJump ? (
                      <button
                        type="button"
                        className="button button--small"
                        onClick={() =>
                          onOpenSession!(entry.hostId!, entry.sessionId!)
                        }
                      >
                        <ArrowUpRight size={12} aria-hidden="true" />
                        <span>{t('shell.collab.jumpSession')}</span>
                      </button>
                    ) : (
                      <span className="canvas-chip">
                        {t('shell.collab.noSessionBound')}
                      </span>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </section>
  );
}
