import { AlertTriangle, CheckCircle2, Download, Lock, RefreshCw, Search } from 'lucide-react';
import type { LocalCliCandidateDto, LocalCliNonImportableReason } from '../../lib/api/providerAccounts';
import { useT } from '../../i18n/store';
import '../../i18n/providerDiscoveryCatalogs';

export interface LocalCliDiscoveryCardProps {
  candidates: LocalCliCandidateDto[] | null;
  scanning: boolean;
  busy: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  onScan: () => void;
  onImport: (candidateId: string) => void;
  onResync: (stationId: string) => void;
}

export function LocalCliDiscoveryCard({
  candidates,
  scanning,
  busy,
  errorCode,
  errorMessage,
  onScan,
  onImport,
  onResync,
}: LocalCliDiscoveryCardProps) {
  const { t } = useT();

  const nonImportableHint = (reason: LocalCliNonImportableReason | null): string => {
    if (reason === 'oauth_cli_only') return t('settings.accounts.discovery.oauthOnlyHint');
    if (reason === 'missing_api_key') return t('settings.accounts.discovery.missingKeyHint');
    if (reason === 'missing_base_url') return t('settings.accounts.discovery.missingUrlHint');
    if (reason === 'invalid_url') return t('settings.accounts.discovery.invalidUrlHint');
    return '';
  };

  const protocolLabel = (candidate: LocalCliCandidateDto): string => {
    if (candidate.targets.includes('claude-code')) return 'anthropic-messages';
    if (candidate.targets.includes('agy')) return 'gemini';
    return candidate.wireApi === 'chat' ? 'openai-chat' : 'openai-responses';
  };

  return (
    <div className="accounts-discovery-card" data-testid="local-cli-discovery-card">
      <div className="accounts-discovery-card__head">
        <div className="accounts-discovery-card__title-wrap">
          <Search size={14} aria-hidden="true" />
          <strong className="accounts-add-key-box__title">
            {t('settings.accounts.discovery.heading')}
          </strong>
        </div>
        <button
          type="button"
          className="button button--small button--ghost"
          disabled={busy || scanning}
          data-testid="local-cli-scan-btn"
          onClick={onScan}
        >
          <RefreshCw size={11} aria-hidden="true" />
          <span>
            {scanning
              ? t('settings.accounts.discovery.scanning')
              : t('settings.accounts.discovery.scanBtn')}
          </span>
        </button>
      </div>

      <p className="accounts-note">{t('settings.accounts.discovery.desc')}</p>

      {errorCode === 'loopback_required' ? (
        <div className="accounts-drift-banner" role="alert" data-testid="local-cli-loopback-error">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{t('settings.accounts.discovery.loopbackError')}</span>
        </div>
      ) : errorMessage ? (
        <div className="accounts-drift-banner" role="alert" data-testid="local-cli-scan-error">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{t('settings.accounts.discovery.scanError', { detail: errorMessage })}</span>
        </div>
      ) : null}

      {candidates === null || candidates.length === 0 ? (
        <p className="accounts-empty">{t('settings.accounts.discovery.empty')}</p>
      ) : (
        <div className="accounts-discovery-list" data-testid="local-cli-candidate-list">
          {candidates.map((candidate) => {
            const isOauth = candidate.nonImportableReason === 'oauth_cli_only';
            const isImported = Boolean(candidate.alreadyImportedStationId);
            const isDrifted = isImported && candidate.keyDriftedFromImported;
            return (
              <article
                key={candidate.candidateId}
                className={`accounts-discovery-item${isImported ? ' is-imported' : ''}${isOauth ? ' is-disabled' : ''}`}
                data-cli-candidate-id={candidate.candidateId}
                data-cli-candidate-state={
                  isOauth ? 'oauth_cli_only' : isDrifted ? 'drifted' : isImported ? 'imported' : candidate.importable ? 'ready' : 'blocked'
                }
              >
                <div className="accounts-discovery-item__head">
                  <div className="account-card__identity">
                    <strong className="account-card__email">{candidate.label}</strong>
                    <span className="account-card__sub">
                      {t('settings.accounts.discovery.originLabel', {
                        origin: candidate.configOriginLabel,
                      })}
                    </span>
                  </div>
                  <div className="account-card__badges">
                    <span className="chip">{candidate.sourceType}</span>
                    {isOauth ? (
                      <span className="chip chip--warn">
                        <Lock size={10} aria-hidden="true" />
                        <span>{t('settings.accounts.discovery.oauthOnlyBadge')}</span>
                      </span>
                    ) : null}
                    {isImported ? (
                      <span className="chip chip--ok">
                        <CheckCircle2 size={10} aria-hidden="true" />
                        <span>{t('settings.accounts.discovery.importedBadge')}</span>
                      </span>
                    ) : null}
                    {isDrifted ? (
                      <span className="chip chip--warn">
                        <AlertTriangle size={10} aria-hidden="true" />
                        <span>{t('settings.accounts.discovery.driftBadge')}</span>
                      </span>
                    ) : null}
                  </div>
                </div>

                <div className="account-relay-meta">
                  {candidate.baseUrl ? (
                    <code className="account-relay-meta__url">{candidate.baseUrl}</code>
                  ) : null}
                  <span className="account-card__sub">
                    {t('settings.accounts.discovery.protocolLabel', {
                      protocol: protocolLabel(candidate),
                    })}
                  </span>
                  <span className="account-card__sub">
                    {candidate.maskedKeyHint ?? t('settings.accounts.discovery.noKey')}
                  </span>
                </div>

                {!candidate.importable ? (
                  <p className="accounts-note">{nonImportableHint(candidate.nonImportableReason)}</p>
                ) : null}

                <div className="accounts-discovery-item__actions">
                  {isImported && candidate.alreadyImportedStationId ? (
                    <button
                      type="button"
                      className={`button button--small ${isDrifted ? 'button--primary' : 'button--ghost'}`}
                      disabled={busy || !candidate.importable}
                      data-cli-resync-btn={candidate.alreadyImportedStationId}
                      onClick={() => onResync(candidate.alreadyImportedStationId!)}
                    >
                      <RefreshCw size={11} aria-hidden="true" />
                      <span>{t('settings.accounts.discovery.resyncBtn')}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="button button--small button--primary"
                      disabled={busy || !candidate.importable}
                      data-cli-import-btn={candidate.candidateId}
                      onClick={() => onImport(candidate.candidateId)}
                    >
                      <Download size={11} aria-hidden="true" />
                      <span>{t('settings.accounts.discovery.importBtn')}</span>
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
