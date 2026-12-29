import { Calendar, RefreshCw } from 'lucide-react';
import { useT } from '../../i18n/store';
import '../../i18n/recapCatalogs';
import type { HostProviderCapability } from '../../lib/api/types';
import type { RecapCliProvider, RecapSettings } from '../../lib/api/recap';
import { RecapProviderSwitcher } from './RecapProviderSwitcher';

export interface RecapEmptyCardProps {
  settings: RecapSettings;
  emptyStateBody: string;
  hostCount: number;
  hostId: string | null;
  hostName: string | null;
  providerCapabilities: readonly HostProviderCapability[];
  generating: boolean;
  switchingProvider: boolean;
  generateLabel: string;
  onSwitchProvider: (provider: RecapCliProvider) => void;
  onGenerate: () => void;
}

export function RecapEmptyCard({
  settings,
  emptyStateBody,
  hostCount,
  hostId,
  hostName,
  providerCapabilities,
  generating,
  switchingProvider,
  generateLabel,
  onSwitchProvider,
  onGenerate,
}: RecapEmptyCardProps) {
  const { t } = useT();
  return (
    <section className="recap-empty-card" data-recap-empty-state="true">
      <div className="recap-empty-card__emblem" aria-hidden="true">
        <Calendar size={20} />
      </div>
      <div className="recap-empty-card__head">
        <h3 className="recap-card-title">{t('recap.view.emptyStateTitle')}</h3>
        <p className="recap-scope-muted">{emptyStateBody}</p>
      </div>

      <div className="recap-empty-card__coverage" aria-label={t('recap.doc.coverageHeading')}>
        <span className="recap-empty-card__chip">
          {t('recap.doc.executorBadge', { provider: settings.cliProvider })}
        </span>
        <span className="recap-empty-card__chip">{settings.timeZone}</span>
        <span className="recap-empty-card__chip">
          {hostCount > 0
            ? `${t('recap.scope.hostCoverageHeading')} · ${hostCount}`
            : t('recap.scope.noHosts')}
        </span>
      </div>

      {settings.executorKind === 'cli-agent' ? (
        <RecapProviderSwitcher
          value={settings.cliProvider}
          hostId={hostId}
          hostName={hostName}
          providerCapabilities={providerCapabilities}
          disabled={generating || switchingProvider}
          onChange={onSwitchProvider}
          testId="recap-empty-provider-switcher"
        />
      ) : null}

      <div className="recap-empty-card__actions">
        <button
          type="button"
          className="recap-btn recap-btn--primary recap-btn--lg"
          data-recap-generate-btn="true"
          disabled={generating}
          onClick={onGenerate}
        >
          <RefreshCw size={14} aria-hidden="true" />
          <span>{generating ? t('recap.view.generating') : generateLabel}</span>
        </button>
      </div>
    </section>
  );
}
