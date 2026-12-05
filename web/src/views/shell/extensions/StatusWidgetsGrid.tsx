import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  BarChart3,
  GitBranch,
  MessagesSquare,
  Server,
  ShieldAlert,
} from 'lucide-react';
import {
  api,
  type CollabTimelineResponse,
  type DelegationPlanRecord,
  type Host,
  type PluginStatusWidgetSource,
  type UsageOverviewResponse,
} from '../../../lib/api';
import type { ContributedStatusWidget } from '../../../lib/pluginContributions';
import { useT } from '../../../i18n/store';
import {
  formatTokensCompact,
  formatUsd,
  summarizeUsageAlertTone,
} from '../../usage/usageFormat';
import {
  localizePluginName,
  localizeStarterWidget,
  WIDGET_SOURCE_LABEL_KEYS,
} from './pluginLabels';

export interface StatusWidgetProjectionData {
  pendingApprovalsCount?: number;
  delegationsCount?: number;
  latestDelegationStatus?: string | null;
  swarmEventsCount?: number;
  latestSwarmSeq?: number | null;
  latestSwarmActor?: string | null;
  usageOverview?: UsageOverviewResponse | null;
}

export interface StatusWidgetsGridProps {
  widgets: readonly ContributedStatusWidget[];
  hosts?: readonly Host[];
  timeline?: CollabTimelineResponse | null;
  /** Optional deterministic projection data for SSR/unit tests. */
  initialProjection?: StatusWidgetProjectionData | null;
  autoLoad?: boolean;
}

function sourceIcon(source: PluginStatusWidgetSource) {
  switch (source) {
    case 'host-health':
      return Server;
    case 'swarm-summary':
      return MessagesSquare;
    case 'pending-approvals':
      return ShieldAlert;
    case 'recent-delegations':
      return GitBranch;
    case 'usage-summary':
      return BarChart3;
  }
}

/**
 * ADR 0027 §2.3: Strictly declarative, read-only status widgets bound ONLY to
 * the 4 whitelisted authenticated Hub projections. Zero arbitrary URLs, zero
 * form/compose controls, and zero side-effect actions.
 */
const EMPTY_HOSTS: readonly Host[] = [];

export function StatusWidgetsGrid({
  widgets,
  hosts = EMPTY_HOSTS,
  timeline = null,
  initialProjection = null,
  autoLoad = true,
}: StatusWidgetsGridProps) {
  const { t } = useT();
  const [approvalsCount, setApprovalsCount] = useState<number | null>(
    initialProjection?.pendingApprovalsCount ?? null,
  );
  const [delegations, setDelegations] = useState<DelegationPlanRecord[] | null>(
    null,
  );
  const [fallbackTimeline, setFallbackTimeline] =
    useState<CollabTimelineResponse | null>(null);
  const [usageOverview, setUsageOverview] =
    useState<UsageOverviewResponse | null>(
      initialProjection?.usageOverview ?? null,
    );
  const [loadingApprovals, setLoadingApprovals] = useState(false);
  const [loadingDelegations, setLoadingDelegations] = useState(false);
  const [loadingSwarm, setLoadingSwarm] = useState(false);
  const [loadingUsage, setLoadingUsage] = useState(false);

  const needsApprovals = useMemo(
    () =>
      widgets.some((widget) => widget.source === 'pending-approvals') &&
      initialProjection?.pendingApprovalsCount === undefined,
    [initialProjection?.pendingApprovalsCount, widgets],
  );
  const needsDelegations = useMemo(
    () =>
      widgets.some((widget) => widget.source === 'recent-delegations') &&
      initialProjection?.delegationsCount === undefined &&
      !timeline,
    [initialProjection?.delegationsCount, timeline, widgets],
  );
  const needsSwarm = useMemo(
    () =>
      widgets.some((widget) => widget.source === 'swarm-summary') &&
      initialProjection?.swarmEventsCount === undefined &&
      !timeline,
    [initialProjection?.swarmEventsCount, timeline, widgets],
  );
  const needsUsage = useMemo(
    () =>
      widgets.some((widget) => widget.source === 'usage-summary') &&
      initialProjection?.usageOverview === undefined,
    [initialProjection?.usageOverview, widgets],
  );

  const enabledHosts = useMemo(
    () => hosts.filter((host) => host.enabled !== false),
    [hosts],
  );

  useEffect(() => {
    if (!autoLoad || !needsApprovals) return;
    if (enabledHosts.length === 0) {
      setApprovalsCount(0);
      return;
    }
    let active = true;
    setLoadingApprovals(true);
    void Promise.allSettled(
      enabledHosts.map((host) => api.requests(host.id)),
    ).then((results) => {
      if (!active) return;
      let total = 0;
      for (const res of results) {
        if (res.status === 'fulfilled') {
          total += res.value.inventory?.total ?? res.value.requests.length;
        }
      }
      setApprovalsCount(total);
      setLoadingApprovals(false);
    });
    return () => {
      active = false;
    };
  }, [autoLoad, enabledHosts, needsApprovals]);

  useEffect(() => {
    if (!autoLoad || !needsDelegations) return;
    let active = true;
    setLoadingDelegations(true);
    void api
      .delegations()
      .then((res) => {
        if (active) setDelegations(res.delegations);
      })
      .catch(() => {
        if (active) setDelegations([]);
      })
      .finally(() => {
        if (active) setLoadingDelegations(false);
      });
    return () => {
      active = false;
    };
  }, [autoLoad, needsDelegations]);

  useEffect(() => {
    if (!autoLoad || !needsSwarm) return;
    let active = true;
    setLoadingSwarm(true);
    void api
      .collabTimeline({ source: 'agy-swarm', limit: 20 })
      .then((res) => {
        if (active) setFallbackTimeline(res);
      })
      .catch(() => {
        if (active) setFallbackTimeline(null);
      })
      .finally(() => {
        if (active) setLoadingSwarm(false);
      });
    return () => {
      active = false;
    };
  }, [autoLoad, needsSwarm]);

  useEffect(() => {
    if (!autoLoad || !needsUsage) return;
    let active = true;
    setLoadingUsage(true);
    void api
      .usageOverview({ range: '7d' })
      .then((res) => {
        if (active) setUsageOverview(res);
      })
      .catch(() => {
        if (active) setUsageOverview(null);
      })
      .finally(() => {
        if (active) setLoadingUsage(false);
      });
    return () => {
      active = false;
    };
  }, [autoLoad, needsUsage]);

  if (widgets.length === 0) return null;

  const activeTimeline = timeline ?? fallbackTimeline;
  const hostPool = enabledHosts.length > 0 ? enabledHosts : hosts;
  const onlineHosts = hostPool.filter((host) => host.status === 'online').length;
  const offlineHosts = Math.max(0, hostPool.length - onlineHosts);

  const swarmItems = (activeTimeline?.items ?? []).filter(
    (item) => item.source === 'agy-swarm',
  );
  const latestSwarm = swarmItems[0] ?? null;
  const swarmCount =
    initialProjection?.swarmEventsCount ??
    activeTimeline?.counts['agy-swarm'] ??
    swarmItems.length;
  const latestSwarmSeq =
    initialProjection?.latestSwarmSeq ?? latestSwarm?.seq ?? null;
  const latestSwarmActor =
    initialProjection?.latestSwarmActor ?? latestSwarm?.actor ?? null;

  const delegationItems = (activeTimeline?.items ?? []).filter(
    (item) => item.source === 'delegation',
  );
  const delegationCount =
    initialProjection?.delegationsCount ??
    delegations?.length ??
    activeTimeline?.counts.delegation ??
    0;
  const latestDelegationStatus =
    initialProjection?.latestDelegationStatus ??
    delegations?.[0]?.permission ??
    delegationItems[0]?.status ??
    null;

  const resolvedApprovals =
    initialProjection?.pendingApprovalsCount ?? approvalsCount ?? 0;

  return (
    <section
      className="canvas-card plugin-widgets-section"
      aria-label={t('shell.plugins.widgetsTitle')}
      data-testid="plugin-status-widgets"
    >
      <header className="canvas-card__head">
        <div className="canvas-card__title-group">
          <Activity size={14} aria-hidden="true" />
          <h2 className="canvas-card__title">
            {t('shell.plugins.widgetsTitle')}
          </h2>
        </div>
        <span className="canvas-chip">
          {t('shell.plugins.widgetsCount', { count: widgets.length })}
        </span>
      </header>

      <div className="plugin-widgets-grid">
        {widgets.map((widget) => {
          const Icon = sourceIcon(widget.source);
          let metricValue = '';
          let metricMeta = '';
          let toneClass = 'canvas-chip';

          if (widget.source === 'host-health') {
            metricValue = t('shell.plugins.widgetHostHealthValue', {
              online: onlineHosts,
              total: hostPool.length,
            });
            metricMeta =
              offlineHosts > 0
                ? t('shell.plugins.widgetHostHealthMeta', {
                    offline: offlineHosts,
                  })
                : t('shell.plugins.widgetHostHealthAllOk');
            toneClass =
              offlineHosts > 0
                ? 'canvas-chip canvas-chip--warn'
                : 'canvas-chip canvas-chip--ok';
          } else if (widget.source === 'swarm-summary') {
            metricValue = loadingSwarm
              ? t('shell.plugins.widgetLoading')
              : t('shell.plugins.widgetSwarmValue', { count: swarmCount });
            metricMeta =
              latestSwarmSeq !== null && latestSwarmActor
                ? t('shell.plugins.widgetSwarmLatest', {
                    seq: latestSwarmSeq,
                    actor: latestSwarmActor,
                  })
                : t('shell.plugins.widgetSwarmEmpty');
            toneClass = 'canvas-chip canvas-chip--accent';
          } else if (widget.source === 'pending-approvals') {
            metricValue = loadingApprovals
              ? t('shell.plugins.widgetLoading')
              : t('shell.plugins.widgetApprovalsValue', {
                  count: resolvedApprovals,
                });
            metricMeta =
              resolvedApprovals > 0
                ? t('shell.plugins.widgetApprovalsReady')
                : t('shell.plugins.widgetApprovalsEmpty');
            toneClass =
              resolvedApprovals > 0
                ? 'canvas-chip canvas-chip--warn'
                : 'canvas-chip canvas-chip--ok';
          } else if (widget.source === 'usage-summary') {
            const resolvedUsage =
              initialProjection?.usageOverview ?? usageOverview;
            const alertTone = summarizeUsageAlertTone(resolvedUsage);
            const alertLabel =
              alertTone === 'danger'
                ? t('shell.plugins.widgetUsageStatusDanger')
                : alertTone === 'warn'
                  ? t('shell.plugins.widgetUsageStatusWarn')
                  : t('shell.plugins.widgetUsageStatusOk');
            metricValue = loadingUsage
              ? t('shell.plugins.widgetLoading')
              : resolvedUsage
                ? t('shell.plugins.widgetUsageTokens', {
                    tokens: formatTokensCompact(
                      resolvedUsage.totals.totalTokens,
                    ),
                  })
                : t('shell.plugins.widgetUsageEmpty');
            metricMeta = resolvedUsage
              ? resolvedUsage.byCost.estimatedSubscriptionUsd > 0
                ? t('shell.plugins.widgetUsageMetaSub', {
                    cost: formatUsd(resolvedUsage.byCost.totalKnownUsd),
                    status: alertLabel,
                  })
                : t('shell.plugins.widgetUsageMeta', {
                    cost: formatUsd(resolvedUsage.byCost.totalKnownUsd),
                    status: alertLabel,
                  })
              : t('shell.plugins.widgetUsageEmpty');
            toneClass =
              alertTone === 'danger'
                ? 'canvas-chip canvas-chip--danger'
                : alertTone === 'warn'
                  ? 'canvas-chip canvas-chip--warn'
                  : 'canvas-chip canvas-chip--ok';
          } else {
            metricValue = loadingDelegations
              ? t('shell.plugins.widgetLoading')
              : t('shell.plugins.widgetDelegationsValue', {
                  count: delegationCount,
                });
            metricMeta = latestDelegationStatus
              ? t('shell.plugins.widgetDelegationsLatest', {
                  status: latestDelegationStatus,
                })
              : t('shell.plugins.widgetDelegationsEmpty');
            toneClass = 'canvas-chip canvas-chip--accent';
          }

          const localizedWidget = localizeStarterWidget(
            widget.id,
            widget.title,
            widget.subtitle,
            t,
          );
          const localizedPluginName = localizePluginName(
            widget.pluginId,
            widget.pluginName,
            t,
          );

          return (
            <article
              className="plugin-widget-card"
              key={`${widget.pluginId}:${widget.id}`}
              data-widget-source={widget.source}
            >
              <div className="plugin-widget-card__head">
                <div className="plugin-widget-card__title-group">
                  <Icon size={13} aria-hidden="true" />
                  <span className="plugin-widget-card__title">
                    {localizedWidget.title}
                  </span>
                </div>
                <span className={toneClass}>
                  {t(WIDGET_SOURCE_LABEL_KEYS[widget.source])}
                </span>
              </div>
              <div className="plugin-widget-card__value">{metricValue}</div>
              <p className="plugin-widget-card__meta">
                {localizedWidget.subtitle ? `${localizedWidget.subtitle} · ` : ''}
                {metricMeta}
              </p>
              <div className="plugin-widget-card__foot">
                <span className="canvas-chip">{localizedPluginName}</span>
                <code className="canvas-code">{widget.pluginId}</code>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
