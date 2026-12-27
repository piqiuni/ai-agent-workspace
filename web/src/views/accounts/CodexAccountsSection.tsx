import { useState } from 'react';
import { ArrowUpRight, CheckCircle2, KeyRound, Pencil, Plus, Trash2 } from 'lucide-react';
import type {
  CodexAccountSummary,
  CodexAccountsOverview,
} from '../../lib/api';
import { formatRelative } from '../../lib/format';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';

export interface CodexAccountsSectionProps {
  codex: CodexAccountsOverview;
  busy: boolean;
  onSnapshotCurrent: () => void;
  onAddApiKey: (label: string, apiKey: string) => void;
  onOpenRelays?: () => void;
  onSwitch: (account: CodexAccountSummary) => void;
  onRename: (accountId: string, label: string) => void;
  onDelete: (account: CodexAccountSummary) => void;
}

export function CodexAccountsSection({
  codex,
  busy,
  onSnapshotCurrent,
  onAddApiKey,
  onOpenRelays,
  onSwitch,
  onRename,
  onDelete,
}: CodexAccountsSectionProps) {
  const { t } = useT();
  const [label, setLabel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editLabel, setEditLabel] = useState('');

  const modeBadgeLabel = (authMode: CodexAccountSummary['authMode']): string => {
    if (authMode === 'chatgpt-oauth') return t('settings.accounts.modeOAuth');
    if (authMode === 'relay') return t('settings.accounts.modeRelay');
    return t('settings.accounts.modeApiKey');
  };

  return (
    <section className="settings-section" data-testid="codex-accounts-section">
      <div className="settings-section-head">
        <KeyRound size={14} aria-hidden="true" />
        <h3 className="settings-section-title">{t('settings.accounts.codexHeading')}</h3>
        <div className="accounts-head-actions">
          <button
            type="button"
            className="button button--small button--ghost"
            disabled={busy || !codex.currentPresent}
            title={t('settings.accounts.codexPresentNote')}
            data-testid="codex-snapshot-btn"
            onClick={onSnapshotCurrent}
          >
            <span>{t('settings.accounts.snapshotCurrentCodex')}</span>
          </button>
        </div>
      </div>

      <p className="accounts-note">
        {codex.currentPresent
          ? t('settings.accounts.codexPresentNote')
          : t('settings.accounts.codexMissingNote')}{' '}
        ({t('settings.accounts.switchBackupNotice')})
      </p>

      {codex.accounts.length === 0 ? (
        <p className="accounts-empty">{t('settings.accounts.codexEmpty')}</p>
      ) : (
        <div className="accounts-grid">
          {codex.accounts.map((acc) => {
            const isEditing = editingId === acc.id;
            return (
              <article
                key={acc.id}
                className={`account-card${acc.isActive ? ' is-active' : ''}`}
                data-codex-account-card={acc.id}
              >
                <header className="account-card__head">
                  <div className="account-card__identity">
                    {isEditing ? (
                      <div className="accounts-rename-row">
                        <input
                          type="text"
                          className="settings-text-input"
                          value={editLabel}
                          placeholder={t('settings.accounts.renamePrompt')}
                          onChange={(e) => setEditLabel(e.target.value)}
                        />
                        <button
                          type="button"
                          className="button button--small button--primary"
                          onClick={() => {
                            if (editLabel.trim()) onRename(acc.id, editLabel.trim());
                            setEditingId(null);
                          }}
                        >
                          {t('settings.accounts.save')}
                        </button>
                        <button
                          type="button"
                          className="button button--small button--ghost"
                          onClick={() => setEditingId(null)}
                        >
                          {t('settings.accounts.cancel')}
                        </button>
                      </div>
                    ) : (
                      <>
                        <strong className="account-card__email">{acc.label}</strong>
                        <span className="account-card__sub">
                          {acc.email ?? acc.maskedSecret ?? '—'}
                        </span>
                      </>
                    )}
                  </div>
                  <div className="account-card__badges">
                    <span className="chip">{modeBadgeLabel(acc.authMode)}</span>
                    {acc.relay ? <span className="chip">{acc.relay.wireApi}</span> : null}
                    {acc.syncedModelGateway ? (
                      <span className="chip chip--ok">
                        {t('settings.accounts.relaySyncedGatewayBadge')}
                      </span>
                    ) : null}
                    {acc.syncedRelayQuota ? (
                      <span className="chip chip--ok">
                        {t('settings.accounts.relaySyncedQuotaBadge')}
                      </span>
                    ) : null}
                    {acc.planType ? <span className="chip">{acc.planType}</span> : null}
                    {acc.isActive ? (
                      <span className="chip chip--ok">
                        <CheckCircle2 size={10} aria-hidden="true" />
                        <span>{t('settings.accounts.activeBadge')}</span>
                      </span>
                    ) : null}
                  </div>
                </header>

                {acc.relay ? (
                  <div className="account-relay-meta">
                    <code className="account-relay-meta__url">{acc.relay.baseUrl}</code>
                    {acc.relay.defaultModel ? (
                      <span className="account-card__sub">{acc.relay.defaultModel}</span>
                    ) : null}
                  </div>
                ) : null}

                {acc.rateLimits ? (
                  <div className="account-quotas">
                    {acc.rateLimits.primaryRemainingPercent !== null ? (
                      <div className="account-quota-row">
                        <div className="account-quota-row__head">
                          <span className="account-quota-row__name">
                            {t('settings.accounts.rateLimit5h')}
                          </span>
                          <span className="account-quota-row__pct">
                            {t('settings.accounts.remainingPct', {
                              percent: Math.round(acc.rateLimits.primaryRemainingPercent),
                            })}
                          </span>
                        </div>
                        <div className="account-meter">
                          <div
                            className="account-meter__fill"
                            style={{ width: `${acc.rateLimits.primaryRemainingPercent}%` }}
                          />
                        </div>
                      </div>
                    ) : null}
                    {acc.rateLimits.secondaryRemainingPercent !== null ? (
                      <div className="account-quota-row">
                        <div className="account-quota-row__head">
                          <span className="account-quota-row__name">
                            {t('settings.accounts.rateLimit7d')}
                          </span>
                          <span className="account-quota-row__pct">
                            {t('settings.accounts.remainingPct', {
                              percent: Math.round(acc.rateLimits.secondaryRemainingPercent),
                            })}
                          </span>
                        </div>
                        <div className="account-meter">
                          <div
                            className="account-meter__fill"
                            style={{ width: `${acc.rateLimits.secondaryRemainingPercent}%` }}
                          />
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                <footer className="account-card__foot">
                  <span className="account-card__meta">
                    {acc.lastUsedAt ? formatRelative(acc.lastUsedAt) : formatRelative(acc.createdAt)}
                  </span>
                  <div className="account-card__actions">
                    <button
                      type="button"
                      className="button button--small button--ghost"
                      disabled={busy}
                      aria-label={t('settings.accounts.rename')}
                      onClick={() => {
                        setEditingId(acc.id);
                        setEditLabel(acc.label);
                      }}
                    >
                      <Pencil size={11} aria-hidden="true" />
                    </button>
                    {!acc.isActive ? (
                      <>
                        <button
                          type="button"
                          className="button button--small button--primary"
                          disabled={busy}
                          data-codex-switch-btn={acc.id}
                          onClick={() => onSwitch(acc)}
                        >
                          <span>{t('settings.accounts.switchTo')}</span>
                        </button>
                        <button
                          type="button"
                          className="button button--small button--ghost"
                          disabled={busy}
                          aria-label={t('settings.accounts.remove')}
                          onClick={() => onDelete(acc)}
                        >
                          <Trash2 size={11} aria-hidden="true" />
                        </button>
                      </>
                    ) : null}
                  </div>
                </footer>
              </article>
            );
          })}
        </div>
      )}

      <div className="accounts-add-key-box">
        <div className="accounts-add-key-box__head">
          <span className="accounts-add-key-box__title">
            {t('settings.accounts.addApiKeyHeading')}
          </span>
          {onOpenRelays ? (
            <button
              type="button"
              className="button button--small button--ghost"
              data-testid="codex-open-relays-btn"
              onClick={onOpenRelays}
            >
              <span>{t('settings.accounts.manageRelaysShortcut')}</span>
              <ArrowUpRight size={11} aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <div className="accounts-add-key-box__row">
          <input
            type="text"
            className="settings-text-input"
            value={label}
            placeholder={t('settings.accounts.labelPlaceholder')}
            onChange={(e) => setLabel(e.target.value)}
          />
          <input
            type="password"
            className="settings-text-input"
            value={apiKey}
            placeholder={t('settings.accounts.apiKeyPlaceholder')}
            onChange={(e) => setApiKey(e.target.value)}
          />
          <button
            type="button"
            className="button button--small button--primary"
            disabled={busy || apiKey.trim().length < 10}
            data-testid="codex-add-apikey-btn"
            onClick={() => {
              onAddApiKey(label.trim(), apiKey.trim());
              setLabel('');
              setApiKey('');
            }}
          >
            <Plus size={11} aria-hidden="true" />
            <span>{t('settings.accounts.addKeyBtn')}</span>
          </button>
        </div>
        <p className="accounts-note">{t('settings.accounts.manageRelaysHint')}</p>
      </div>
    </section>
  );
}
