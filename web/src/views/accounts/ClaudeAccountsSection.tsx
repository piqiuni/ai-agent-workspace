import { useState } from 'react';
import { ArrowUpRight, CheckCircle2, KeyRound, Pencil, Trash2 } from 'lucide-react';
import type {
  ClaudeAccountSummary,
  ClaudeAccountsOverview,
} from '../../lib/api/providerAccounts';
import { formatRelative } from '../../lib/format';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';

export interface ClaudeAccountsSectionProps {
  claude: ClaudeAccountsOverview;
  busy: boolean;
  onSnapshotCurrent: () => void;
  onOpenRelays?: () => void;
  onSwitch: (account: ClaudeAccountSummary) => void;
  onRename: (accountId: string, label: string) => void;
  onDelete: (account: ClaudeAccountSummary) => void;
}

export function ClaudeAccountsSection({
  claude,
  busy,
  onSnapshotCurrent,
  onOpenRelays,
  onSwitch,
  onRename,
  onDelete,
}: ClaudeAccountsSectionProps) {
  const { t } = useT();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editLabel, setEditLabel] = useState('');

  return (
    <section className="settings-section" data-testid="claude-accounts-section">
      <div className="settings-section-head">
        <KeyRound size={14} aria-hidden="true" />
        <h3 className="settings-section-title">{t('settings.accounts.claudeHeading')}</h3>
        <div className="accounts-head-actions">
          <button
            type="button"
            className="button button--small button--ghost"
            disabled={busy || !claude.currentPresent}
            data-testid="claude-snapshot-btn"
            onClick={onSnapshotCurrent}
          >
            <span>{t('settings.accounts.snapshotCurrentClaude')}</span>
          </button>
        </div>
      </div>

      <p className="accounts-note">
        {claude.currentPresent
          ? t('settings.accounts.claudePresentNote')
          : t('settings.accounts.claudeMissingNote')}
      </p>

      {claude.accounts.length === 0 ? (
        <p className="accounts-empty">{t('settings.accounts.claudeEmpty')}</p>
      ) : (
        <div className="accounts-grid">
          {claude.accounts.map((acc) => {
            const isEditing = editingId === acc.id;
            return (
              <article
                key={acc.id}
                className={`account-card${acc.isActive ? ' is-active' : ''}`}
                data-claude-account-card={acc.id}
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
                    <span className="chip">
                      {acc.authMode === 'relay'
                        ? t('settings.accounts.modeRelay')
                        : t('settings.accounts.claudeModeOAuth')}
                    </span>
                    {acc.relay ? <span className="chip">{acc.relay.authField}</span> : null}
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
                          data-claude-switch-btn={acc.id}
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

      <div className="accounts-add-key-box" data-testid="claude-relay-shortcut">
        <div className="accounts-add-key-box__head">
          <span className="accounts-note">{t('settings.accounts.manageRelaysHint')}</span>
          {onOpenRelays ? (
            <button
              type="button"
              className="button button--small button--ghost"
              data-testid="claude-open-relays-btn"
              onClick={onOpenRelays}
            >
              <span>{t('settings.accounts.manageRelaysShortcut')}</span>
              <ArrowUpRight size={11} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>
    </section>
  );
}
