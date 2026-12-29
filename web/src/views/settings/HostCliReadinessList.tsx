import { KeyRound, RefreshCw, Sparkles } from 'lucide-react';
import { IconButton, Spinner } from '../../components/ui';
import type { HostKind, HostProviderAuthGroup } from '../../lib/api';
import { formatRelative } from '../../lib/format';
import {
  PROVIDER_AUTH_LABELS,
  providerAuthBadge,
  shouldShowProviderAuthStaleBadge,
} from '../../lib/providerAuth';
import {
  detectHostAssistIssue,
  dispatchLaunchAssistSession,
} from '../../lib/agentAssistPrompts';
import { useT } from '../../i18n/store';
import type { SettingsPanelActions } from './types';

export function HostCliReadinessList({
  hostId,
  hostName,
  hostKind,
  cliGroup,
  busy,
  busyTarget,
  loading,
  actions,
}: {
  hostId: string;
  hostName: string;
  hostKind: HostKind;
  cliGroup: HostProviderAuthGroup | null;
  busy: boolean;
  busyTarget: string | null;
  loading: boolean;
  actions: SettingsPanelActions;
}) {
  const { t } = useT();
  const refreshingHost = busyTarget === hostId || busyTarget === 'all';
  const groupAssist = cliGroup
    ? detectHostAssistIssue({
        host: { name: hostName, kind: hostKind },
        cliGroup,
      })
    : null;

  return (
    <div className="hosts-card__clis" data-settings-host-clis={hostId}>
      <div className="hosts-card__clis-head">
        <span className="hosts-card__clis-title">
          <KeyRound size={12} aria-hidden="true" />
          <span>{t('settings.hosts.cliReadinessTitle')}</span>
        </span>
        <div className="hosts-card__clis-actions">
          {groupAssist ? (
            <button
              type="button"
              className="button button--small button--ghost host-assist-btn"
              data-provider-auth-assist={hostId}
              onClick={() =>
                dispatchLaunchAssistSession({
                  prompt: groupAssist.prompt,
                  hostName: groupAssist.hostName,
                  kind: groupAssist.kind,
                })
              }
            >
              <Sparkles size={11} aria-hidden="true" />
              <span>{t('settings.hosts.aiAssistShort')}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="button button--small button--ghost"
            aria-label={t('common.action.refreshProviderAuthNamed', { name: hostName })}
            disabled={busy}
            data-provider-auth-refresh={hostId}
            onClick={() => actions.refreshProviderAuth([hostId])}
          >
            {refreshingHost ? <Spinner size={11} /> : <RefreshCw size={11} aria-hidden="true" />}
            <span>
              {refreshingHost
                ? t('settings.providerAuth.refreshing')
                : t('settings.providerAuth.refreshButton')}
            </span>
          </button>
        </div>
      </div>

      {loading ? (
        <div className="hosts-card__clis-empty">{t('settings.providerAuth.loading')}</div>
      ) : !cliGroup ? (
        <div className="hosts-card__clis-empty">{t('settings.hosts.cliReadinessEmpty')}</div>
      ) : (
        <>
          <div className="hosts-card__cli-chips">
            {cliGroup.providers
              .filter((row) => row.availability === 'available')
              .map((row) => {
                const badge = providerAuthBadge(row);
                const showStale = shouldShowProviderAuthStaleBadge(row);
                return (
                  <div
                    className="hosts-card__cli-pill"
                    key={row.provider}
                    data-provider-auth={row.provider}
                    data-provider-auth-host={hostId}
                    data-provider-auth-tone={badge.tone}
                  >
                    <span className="provider-auth-provider">
                      {PROVIDER_AUTH_LABELS[row.provider]}
                    </span>
                    <span
                      className={`chip provider-auth-badge provider-auth-badge--${badge.tone}`}
                      title={t(badge.detailKey)}
                    >
                      {t(badge.labelKey)}
                    </span>
                    {row.version ? (
                      <span className="provider-auth-version">v{row.version}</span>
                    ) : null}
                    {row.cachedAt ? (
                      <span className="provider-auth-age">
                        {t('settings.providerAuth.checkedAt', {
                          value: formatRelative(row.cachedAt),
                        })}
                      </span>
                    ) : null}
                    {showStale ? (
                      <span className="chip chip--warn" data-provider-auth-stale="true">
                        {t('settings.providerAuth.stale')}
                      </span>
                    ) : null}
                    <IconButton
                      icon={RefreshCw}
                      label={t('common.action.refreshProviderAuthNamed', {
                        name: `${hostName} · ${PROVIDER_AUTH_LABELS[row.provider]}`,
                      })}
                      className="provider-auth-row__refresh"
                      disabled={busy}
                      onClick={() => actions.refreshProviderAuth([hostId])}
                    />
                  </div>
                );
              })}
          </div>
          {cliGroup.providers.some((row) => row.availability !== 'available') ? (
            <p
              className="provider-auth-unavailable"
              data-provider-auth-unavailable={hostId}
              title={cliGroup.providers
                .filter((row) => row.availability !== 'available')
                .map((row) => `${PROVIDER_AUTH_LABELS[row.provider]}: ${t(providerAuthBadge(row).labelKey)}`)
                .join(' · ')}
            >
              {t('settings.providerAuth.unavailableSummary', {
                providers: cliGroup.providers
                  .filter((row) => row.availability !== 'available')
                  .map((row) => PROVIDER_AUTH_LABELS[row.provider])
                  .join(' · '),
              })}
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}
