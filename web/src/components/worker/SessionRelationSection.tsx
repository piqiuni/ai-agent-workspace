import { useEffect, useState } from 'react';
import { ArrowUpRight, ChevronRight } from 'lucide-react';
import { ApiError } from '../../lib/api/core';
import {
  boundedDelegationCount,
  projectSessionRelation,
  relationIndexSessionId,
  sourceNavigation,
  type RelationAvailabilityState,
  type SessionRelationProjection,
} from '../../lib/sessionRelations';
import type { MessageKey } from '../../i18n/types';
import { useT } from '../../i18n/store';
import '../../i18n/sessionRelationCatalogs';
import { Spinner } from '../ui';

function relationError(cause: unknown, fallback: string): string {
  return cause instanceof ApiError || cause instanceof Error
    ? cause.message || fallback
    : fallback;
}

function availabilityLabel(
  state: RelationAvailabilityState,
  t: (key: MessageKey) => string,
): string {
  switch (state) {
    case 'reachable':
      return t('worker.source.availability.reachable');
    case 'archived':
      return t('worker.source.availability.archived');
    case 'offline':
      return t('worker.source.availability.offline');
    case 'unavailable':
      return t('worker.source.availability.unavailable');
    default:
      return t('worker.source.availability.unknown');
  }
}

function resolutionLabel(value: string, t: (key: MessageKey) => string): string {
  switch (value.toLowerCase()) {
    case 'bound':
      return t('worker.source.resolution.bound');
    case 'delegation':
      return t('worker.source.resolution.delegation');
    case 'fork':
      return t('worker.source.resolution.fork');
    case 'none':
    case 'unbound':
      return t('worker.source.resolution.unbound');
    case 'invalid':
    case 'malformed':
    case 'unresolved':
      return t('worker.source.resolution.invalid');
    default:
      return value;
  }
}

function navigationReason(
  reason: ReturnType<typeof sourceNavigation>['reason'],
  t: (key: MessageKey) => string,
): string {
  switch (reason) {
    case 'archived':
      return t('worker.source.reason.archived');
    case 'offline':
      return t('worker.source.reason.offline');
    case 'unavailable':
      return t('worker.source.reason.unavailable');
    case 'unknown':
      return t('worker.source.reason.unknown');
    case 'unbound':
      return t('worker.source.reason.unbound');
    case 'invalid':
      return t('worker.source.reason.invalid');
    case 'no-navigator':
      return t('worker.source.reason.noNavigator');
    default:
      return t('worker.source.reason.unavailable');
  }
}

export function SessionRelationDetails({
  projection,
  onOpenSession,
}: {
  projection: SessionRelationProjection;
  onOpenSession?: (hostId: string, sessionId: string) => void;
}) {
  const { t } = useT();
  const navigation = sourceNavigation(projection, Boolean(onOpenSession));
  const source = projection.source;
  const navigationSessionId = relationIndexSessionId(source);
  const openSource =
    navigation.openable && source?.hostId && navigationSessionId
      ? { hostId: source.hostId, sessionId: navigationSessionId }
      : null;
  const archiveEndpoint = source ?? projection.target;
  const archivedBy = archiveEndpoint?.archivedBy ?? [];
  if (projection.state === 'unbound') {
    const showArchive = Boolean(
      projection.target?.archived || projection.target?.archivedByUnresolved,
    );
    const showDelegations = projection.delegationCount > 0;
    return (
      <div className="worker-source__body">
        <p className="worker-source__reason">
          {navigationReason(navigation.reason, t)}
        </p>
        {showArchive || showDelegations ? (
          <dl className="worker-source__grid">
            {showArchive ? (
              <div>
                <dt>{t('worker.source.archive')}</dt>
                <dd>
                  {projection.target?.archived
                    ? t('worker.source.archivedTarget', { count: archivedBy.length })
                    : t('worker.source.activeTarget')}
                  {projection.target?.archivedByUnresolved
                    ? ` · ${t('worker.source.archiveUnresolved')}`
                    : ''}
                </dd>
              </div>
            ) : null}
            {showDelegations ? (
              <div>
                <dt>{t('worker.source.delegations')}</dt>
                <dd>{String(projection.delegationCount)}</dd>
              </div>
            ) : null}
          </dl>
        ) : null}
      </div>
    );
  }
  return (
    <div className="worker-source__body">
      <dl className="worker-source__grid">
        <div>
          <dt>{t('worker.source.session')}</dt>
          <dd title={source?.sessionId || undefined}>
            {source?.sessionId || t('worker.source.none')}
          </dd>
        </div>
        <div>
          <dt>{t('worker.source.host')}</dt>
          <dd title={source?.hostId || undefined}>
            {source?.hostId || t('worker.source.none')}
          </dd>
        </div>
        <div>
          <dt>{t('worker.source.resolution')}</dt>
          <dd>{resolutionLabel(source?.resolution ?? 'unbound', t)}</dd>
        </div>
        <div>
          <dt>{t('worker.source.archive')}</dt>
          <dd>
            {archiveEndpoint?.archived
              ? t(
                  source
                    ? 'worker.source.archived'
                    : 'worker.source.archivedTarget',
                  {
                  count: archivedBy.length,
                  },
                )
              : t(
                  source ? 'worker.source.active' : 'worker.source.activeTarget',
                )}
            {archiveEndpoint?.archivedByUnresolved
              ? ` · ${t('worker.source.archiveUnresolved')}`
              : ''}
          </dd>
        </div>
        <div>
          <dt>{t('worker.source.delegations')}</dt>
          <dd>{String(projection.delegationCount)}</dd>
        </div>
        <div>
          <dt>{t('worker.source.availability')}</dt>
          <dd>
            {t('worker.source.availabilityPair', {
              source: availabilityLabel(projection.availability.source.state, t),
              target: availabilityLabel(projection.availability.target.state, t),
            })}
          </dd>
        </div>
      </dl>
      {openSource ? (
        <button
          type="button"
          className="button button--small"
          onClick={() => onOpenSession?.(openSource.hostId, openSource.sessionId)}
        >
          <ArrowUpRight size={12} aria-hidden="true" />
          {t('worker.source.open')}
        </button>
      ) : (
        <p className="worker-source__reason">
          {navigationReason(navigation.reason, t)}
        </p>
      )}
    </div>
  );
}

/**
 * Read-only lineage section. It fetches only when expanded, and never asks a
 * Host for the source transcript just to display or navigate the relation.
 */
export function SessionRelationSection({
  identityKey,
  delegationCount = 0,
  onOpenSession,
}: {
  identityKey: string | null;
  delegationCount?: number;
  onOpenSession?: (hostId: string, sessionId: string) => void;
}) {
  const { t } = useT();
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [projection, setProjection] = useState<SessionRelationProjection | null>(
    null,
  );

  const load = async (key: string) => {
    setLoading(true);
    setError('');
    try {
      const { fetchSessionRelations } = await import(
        '../../lib/sessionRelationClient'
      );
      const raw = await fetchSessionRelations(key);
      setProjection(projectSessionRelation(raw, delegationCount));
      setLoadedKey(key);
    } catch (cause) {
      setProjection(projectSessionRelation(null, delegationCount));
      setError(relationError(cause, t('worker.source.error')));
      setLoadedKey(key);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!expanded || !identityKey || loadedKey === identityKey) return;
    void load(identityKey);
  }, [expanded, identityKey, loadedKey, delegationCount]);

  if (!identityKey) return null;
  const visible = projection
    ? {
        ...projection,
        delegationCount: Math.max(
          projection.delegationCount,
          boundedDelegationCount(delegationCount),
        ),
      }
    : null;
  return (
    <section className="worker-source" aria-label={t('worker.source.title')}>
      <button
        type="button"
        className="worker-source__toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        <ChevronRight
          size={12}
          aria-hidden="true"
          className={expanded ? 'is-open' : undefined}
        />
        <span>{t('worker.source.title')}</span>
        {delegationCount > 0 ? (
          <span className="worker-source__count">
            {t('worker.source.delegationCount', { count: delegationCount })}
          </span>
        ) : null}
      </button>
      {expanded ? (
        <>
          {loading ? (
            <div className="worker-source__loading">
              <Spinner />
              {t('worker.source.loading')}
            </div>
          ) : null}
          {error ? (
            <div className="worker-source__error">
              <span>{error}</span>
              <button
                type="button"
                className="button button--small"
                onClick={() => void load(identityKey)}
              >
                {t('common.action.retry')}
              </button>
            </div>
          ) : null}
          {visible ? (
            <SessionRelationDetails
              projection={visible}
              onOpenSession={onOpenSession}
            />
          ) : null}
        </>
      ) : null}
    </section>
  );
}
