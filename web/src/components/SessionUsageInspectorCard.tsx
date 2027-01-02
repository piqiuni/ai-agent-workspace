import { useEffect, useState } from 'react';
import { ArrowUpRight, BarChart3 } from 'lucide-react';
import {
  api,
  ApiError,
  type AcpUsage,
  type SessionSummary,
  type UsageTrustedTpsMetrics,
  type UsageSessionDetailResponse,
} from '../lib/api';
import { useT } from '../i18n/store';
import '../i18n/usageCatalogs';
import { Spinner } from './ui';
import {
  clampPercent,
  formatRatePercent,
  formatTokensCompact,
  formatTokensFull,
  formatUsd,
} from '../views/usage/usageFormat';
import { classifySessionUsageState } from '../lib/sessionUsage';
import {
  mergeTrustedTpsWithServerProvider,
  pickSessionTrustedTps,
} from '../lib/trustedTps';
import { subscribeSharedSpeedStream } from '../lib/usageSpeedStream';
import { TrustedTpsMetrics } from '../views/usage/TrustedTpsMetrics';

export interface SessionUsageInspectorCardProps {
  hostId: string | null;
  sessionId: string | null;
  session?: SessionSummary | null;
  liveUsage?: AcpUsage | null;
  clientTrustedTps?: UsageTrustedTpsMetrics | null;
  /** Optional preloaded server snapshot for deterministic SSR/unit tests. */
  initialServerTrustedTps?: UsageTrustedTpsMetrics | null;
  onOpenUsage?: () => void;
  /** Optional preloaded response for deterministic SSR/unit tests. */
  initialDetail?: UsageSessionDetailResponse | null;
  autoLoad?: boolean;
}

export function SessionUsageInspectorCard({
  hostId,
  sessionId,
  session = null,
  liveUsage = null,
  clientTrustedTps = null,
  initialServerTrustedTps = null,
  onOpenUsage,
  initialDetail = null,
  autoLoad = true,
}: SessionUsageInspectorCardProps) {
  const { t } = useT();
  const [detail, setDetail] = useState<UsageSessionDetailResponse | null>(
    initialDetail,
  );
  const [loading, setLoading] = useState<boolean>(
    autoLoad && !initialDetail && Boolean(hostId && sessionId),
  );
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState('');
  const [serverTrustedTps, setServerTrustedTps] =
    useState<UsageTrustedTpsMetrics | null>(initialServerTrustedTps);
  const sessionRefreshKey = [
    session?.updatedAt ?? '',
    session?.status ?? '',
    session?.lastTurnStatus ?? '',
  ].join(':');

  useEffect(() => {
    if (!autoLoad) return;
    if (initialDetail) {
      setDetail(initialDetail);
      setLoading(false);
      setNotFound(false);
      setError('');
      return;
    }
    if (!hostId || !sessionId) {
      setDetail(null);
      setLoading(false);
      setNotFound(false);
      setError('');
      return;
    }
    let active = true;
    setLoading(true);
    setNotFound(false);
    setError('');
    void api
      .usageSessionDetail(hostId, sessionId)
      .then((res) => {
        if (!active) return;
        setDetail(res);
      })
      .catch((cause: unknown) => {
        if (!active) return;
        if (cause instanceof ApiError && cause.status === 404) {
          setDetail(null);
          setNotFound(true);
          return;
        }
        setDetail(null);
        setError(
          cause instanceof Error && cause.message
            ? cause.message
            : t('usage.inspector.error'),
        );
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [autoLoad, hostId, initialDetail, sessionId, sessionRefreshKey, t]);

  useEffect(() => {
    setServerTrustedTps(initialServerTrustedTps ?? null);
    if (!hostId || !sessionId || typeof window === 'undefined') return;
    return subscribeSharedSpeedStream({
      onSnapshot: (snapshot) => {
        setServerTrustedTps(pickSessionTrustedTps(snapshot, hostId, sessionId));
      },
    });
  }, [hostId, initialServerTrustedTps, sessionId]);

  if (!hostId || !sessionId) return null;
  void notFound;
  const trustedTps = mergeTrustedTpsWithServerProvider(
    clientTrustedTps,
    serverTrustedTps,
  );

  const liveInput = liveUsage?.inputTokens ?? liveUsage?.lastInputTokens ?? 0;
  const liveCached = liveUsage?.cachedInputTokens ?? liveUsage?.lastCachedInputTokens ?? 0;
  const liveOutput = liveUsage?.outputTokens ?? liveUsage?.lastOutputTokens ?? 0;
  const providerId = session?.provider ?? 'codex';
  const isAdditiveProvider = providerId === 'agy' || providerId === 'claude-code';
  const liveTotal = isAdditiveProvider
    ? liveInput + liveCached + liveOutput
    : liveInput + liveOutput;
  const liveCacheDenom = isAdditiveProvider ? liveInput + liveCached : liveInput;
  const liveCacheHitRate =
    liveUsage?.cacheHitRate !== undefined &&
    liveUsage.cacheHitRate !== null &&
    Number.isFinite(liveUsage.cacheHitRate)
      ? liveUsage.cacheHitRate > 1
        ? liveUsage.cacheHitRate / 100
        : liveUsage.cacheHitRate
      : liveCacheDenom > 0
        ? Math.min(1, Math.max(0, liveCached / liveCacheDenom))
        : null;
  const hasLiveUsage = Boolean(liveUsage && (liveTotal > 0 || (liveUsage.used ?? 0) > 0));
  const effectiveDetail: UsageSessionDetailResponse | null = detail ?? (
    hasLiveUsage && liveUsage
      ? {
          session: {
            hostId,
            hostName: '',
            provider: providerId,
            sessionId,
            title: session?.title ?? '',
            workspaceLabel: null,
            model: session?.model ?? null,
            models: session?.model ? [session.model] : [],
            turnCount: session?.turnCount ?? liveUsage.steps ?? 0,
            inputTokens: liveInput,
            cachedInputTokens: liveCached,
            cacheWriteTokens: 0,
            outputTokens: liveOutput,
            reasoningTokens: 0,
            totalTokens: liveTotal,
            cacheHitRate: liveCacheHitRate,
            nativeCostUsd: liveUsage.cost?.amount ?? null,
            estimatedCostUsd: null,
            displayCostUsd: liveUsage.cost?.amount ?? null,
            costSource: liveUsage.cost ? 'native' : 'unpriced',
            billingMode: 'api',
            startedAt: session?.createdAt ?? null,
            lastActivityAt: liveUsage.updatedAt || session?.updatedAt || 0,
            durationMs: liveUsage.lastDurationMs ?? null,
            syncedAt: liveUsage.updatedAt || session?.updatedAt || 0,
          },
          contextWindow:
            liveUsage.used !== null || liveUsage.size !== null
              ? { used: liveUsage.used, peakUsed: null, size: liveUsage.size }
              : null,
          pricingApplied: {
            matchedRule: null,
            source: liveUsage.cost ? 'native' : 'none',
            price: null,
          },
          sampledAt: liveUsage.updatedAt || 0,
        }
      : null
  );

  const row = effectiveDetail?.session ?? null;
  const pricing = effectiveDetail?.pricingApplied ?? null;
  const context = effectiveDetail?.contextWindow ?? null;
  const contextPct =
    context && context.used !== null && context.size && context.size > 0
      ? clampPercent((context.used / context.size) * 100)
      : null;
  const usageState = classifySessionUsageState(effectiveDetail, session);

  const costBadge = (() => {
    if (!row) return null;
    if (row.costSource === 'native') {
      return {
        label: t('usage.costSource.native'),
        className: 'canvas-chip canvas-chip--ok',
      };
    }
    if (row.costSource === 'estimated') {
      const isBaseline = row.model === 'codex-legacy';
      return {
        label: isBaseline
          ? t('usage.costSource.estimatedBaseline')
          : row.billingMode === 'subscription'
            ? t('usage.costSource.estimatedSub')
            : t('usage.costSource.estimated'),
        className:
          isBaseline || row.billingMode === 'subscription'
            ? 'canvas-chip'
            : 'canvas-chip canvas-chip--accent',
      };
    }
    return {
      label: t('usage.costSource.unpriced'),
      className: 'canvas-chip canvas-chip--warn',
    };
  })();

  const pricingLabel = (() => {
    if (!pricing) return t('usage.inspector.pricingNone');
    if (pricing.source === 'native') return t('usage.inspector.pricingNative');
    if (pricing.source === 'override' && pricing.matchedRule) {
      return t('usage.inspector.pricingOverride', { rule: pricing.matchedRule });
    }
    if (pricing.source === 'builtin' && pricing.matchedRule) {
      return t('usage.inspector.pricingBuiltin', { rule: pricing.matchedRule });
    }
    return t('usage.inspector.pricingNone');
  })();

  return (
    <section
      className="usage-inspector-card"
      aria-label={t('usage.inspector.title')}
      data-testid="session-usage-inspector"
      data-cost-source={row?.costSource ?? 'none'}
      data-usage-state={usageState}
    >
      <header className="usage-inspector-card__head">
        <div className="usage-inspector-card__title">
          <BarChart3 size={13} aria-hidden="true" />
          <span>{t('usage.inspector.title')}</span>
        </div>
        {costBadge ? (
          <span className={costBadge.className}>{costBadge.label}</span>
        ) : null}
      </header>
      <TrustedTpsMetrics metrics={trustedTps} />

      {loading ? (
        <div className="usage-inspector-card__state">
          <Spinner size={12} />
          <span>{t('usage.inspector.loading')}</span>
        </div>
      ) : error ? (
        <p className="usage-inspector-card__note usage-inspector-card__note--error">
          {error}
        </p>
      ) : !row ? (
        <div className="usage-inspector-card__empty" data-usage-state={usageState}>
          <p className="usage-inspector-card__note">
            {usageState === 'pending'
              ? t('usage.inspector.pending')
              : t('usage.inspector.unobserved')}
          </p>
          {usageState === 'pending' ? (
            <p className="usage-inspector-card__note usage-inspector-card__note--aside">
              {t('usage.inspector.pendingHint')}
            </p>
          ) : null}
        </div>
      ) : (
        <>
          {usageState === 'zero' ? (
            <p className="usage-inspector-card__note">{t('usage.inspector.zero')}</p>
          ) : usageState === 'unpriced' ? (
            <p className="usage-inspector-card__note">{t('usage.inspector.unpriced')}</p>
          ) : null}
          <div className="usage-inspector-card__headline">
            <div className="usage-inspector-card__stat">
              <span className="usage-inspector-card__stat-label">
                {t('usage.inspector.totalTokens')}
              </span>
              <span
                className="usage-inspector-card__stat-value"
                title={formatTokensFull(row.totalTokens)}
              >
                {formatTokensCompact(row.totalTokens)}
              </span>
            </div>
            <div className="usage-inspector-card__stat">
              <span className="usage-inspector-card__stat-label">
                {t('usage.inspector.cacheHit')}
              </span>
              <span className="usage-inspector-card__stat-value">
                {formatRatePercent(row.cacheHitRate)}
              </span>
            </div>
            <div className="usage-inspector-card__stat">
              <span className="usage-inspector-card__stat-label">
                {t('usage.inspector.cost')}
              </span>
              <span className="usage-inspector-card__stat-value">
                {row.displayCostUsd !== null
                  ? formatUsd(row.displayCostUsd)
                  : t('usage.costSource.unpriced')}
              </span>
            </div>
          </div>

          <dl className="usage-inspector-grid">
            <div>
              <dt>{t('usage.inspector.input')}</dt>
              <dd title={formatTokensFull(row.inputTokens)}>
                {formatTokensCompact(row.inputTokens)}
              </dd>
            </div>
            <div>
              <dt>{t('usage.inspector.cachedInput')}</dt>
              <dd title={formatTokensFull(row.cachedInputTokens)}>
                {formatTokensCompact(row.cachedInputTokens)}
              </dd>
            </div>
            <div>
              <dt>{t('usage.inspector.cacheWrite')}</dt>
              <dd title={formatTokensFull(row.cacheWriteTokens)}>
                {formatTokensCompact(row.cacheWriteTokens)}
              </dd>
            </div>
            <div>
              <dt>{t('usage.inspector.output')}</dt>
              <dd title={formatTokensFull(row.outputTokens)}>
                {formatTokensCompact(row.outputTokens)}
              </dd>
            </div>
            <div>
              <dt>{t('usage.inspector.reasoning')}</dt>
              <dd title={formatTokensFull(row.reasoningTokens)}>
                {formatTokensCompact(row.reasoningTokens)}
              </dd>
            </div>
            <div>
              <dt>{t('usage.inspector.pricingRule')}</dt>
              <dd title={pricingLabel}>{pricingLabel}</dd>
            </div>
          </dl>

          {contextPct !== null && context ? (
            <div className="usage-inspector-context">
              <div className="usage-inspector-context__head">
                <span>{t('usage.inspector.contextWindow')}</span>
                <span>
                  {formatTokensCompact(context.used)} /{' '}
                  {formatTokensCompact(context.size)}
                </span>
              </div>
              <div className="usage-meter">
                <div
                  className={
                    contextPct >= 90
                      ? 'usage-meter__fill usage-meter__fill--danger'
                      : contextPct >= 75
                        ? 'usage-meter__fill usage-meter__fill--warn'
                        : 'usage-meter__fill'
                  }
                  style={{ width: `${contextPct}%` }}
                />
              </div>
            </div>
          ) : null}

          {row.billingMode === 'subscription' && row.costSource === 'estimated' ? (
            <p className="usage-inspector-card__note">
              {t('usage.inspector.subscriptionHint')}
            </p>
          ) : null}

          {row.model || session?.model ? (
            <div className="usage-inspector-card__foot">
              <code className="canvas-code">{row.model ?? session?.model}</code>
              {onOpenUsage ? (
                <button
                  type="button"
                  className="button button--small button--ghost"
                  onClick={onOpenUsage}
                >
                  <ArrowUpRight size={12} aria-hidden="true" />
                  <span>{t('usage.action.openUsageDomain')}</span>
                </button>
              ) : null}
            </div>
          ) : onOpenUsage ? (
            <div className="usage-inspector-card__foot">
              <button
                type="button"
                className="button button--small button--ghost"
                onClick={onOpenUsage}
              >
                <ArrowUpRight size={12} aria-hidden="true" />
                <span>{t('usage.action.openUsageDomain')}</span>
              </button>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
