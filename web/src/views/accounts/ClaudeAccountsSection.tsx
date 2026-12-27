import { useState } from 'react';
import { CheckCircle2, KeyRound, Pencil, Plus, Trash2 } from 'lucide-react';
import type {
  ClaudeAccountSummary,
  ClaudeAccountsOverview,
  ClaudeAuthEnvField,
} from '../../lib/api/providerAccounts';
import { formatRelative } from '../../lib/format';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';

export interface AddClaudeRelayPayload {
  label: string;
  baseUrl: string;
  apiKey: string;
  authField: ClaudeAuthEnvField;
  defaultModel?: string;
  syncModelGateway: boolean;
  syncRelayQuota: boolean;
}

export interface ClaudeAccountsSectionProps {
  claude: ClaudeAccountsOverview;
  busy: boolean;
  onSnapshotCurrent: () => void;
  onAddRelay: (payload: AddClaudeRelayPayload) => void;
  onSwitch: (account: ClaudeAccountSummary) => void;
  onRename: (accountId: string, label: string) => void;
  onDelete: (account: ClaudeAccountSummary) => void;
}

export function ClaudeAccountsSection({
  claude,
  busy,
  onSnapshotCurrent,
  onAddRelay,
  onSwitch,
  onRename,
  onDelete,
}: ClaudeAccountsSectionProps) {
  const { t } = useT();
  const [label, setLabel] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [authField, setAuthField] = useState<ClaudeAuthEnvField>('ANTHROPIC_AUTH_TOKEN');
  const [defaultModel, setDefaultModel] = useState('');
  const [syncModelGateway, setSyncModelGateway] = useState(false);
  const [syncRelayQuota, setSyncRelayQuota] = useState(false);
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

      <div className="accounts-add-key-box" data-testid="claude-relay-form">
        <span className="accounts-add-key-box__title">
          {t('settings.accounts.claudeAddRelayHeading')}
        </span>
        <div className="accounts-relay-grid">
          <input
            type="text"
            className="settings-text-input"
            value={label}
            placeholder={t('settings.accounts.labelPlaceholder')}
            onChange={(e) => setLabel(e.target.value)}
          />
          <input
            type="url"
            className="settings-text-input"
            value={baseUrl}
            placeholder={t('settings.accounts.relayBaseUrlPlaceholder')}
            aria-label={t('settings.accounts.relayBaseUrl')}
            onChange={(e) => setBaseUrl(e.target.value)}
          />
          <input
            type="password"
            className="settings-text-input"
            value={apiKey}
            placeholder={t('settings.accounts.apiKeyPlaceholder')}
            onChange={(e) => setApiKey(e.target.value)}
          />
          <select
            className="settings-select"
            value={authField}
            aria-label={t('settings.accounts.claudeAuthField')}
            onChange={(e) => setAuthField(e.target.value as ClaudeAuthEnvField)}
          >
            <option value="ANTHROPIC_AUTH_TOKEN">{t('settings.accounts.claudeAuthToken')}</option>
            <option value="ANTHROPIC_API_KEY">{t('settings.accounts.claudeApiKey')}</option>
          </select>
          <input
            type="text"
            className="settings-text-input"
            value={defaultModel}
            placeholder={t('settings.accounts.relayDefaultModelPlaceholder')}
            aria-label={t('settings.accounts.relayDefaultModel')}
            onChange={(e) => setDefaultModel(e.target.value)}
          />
        </div>
        <div className="accounts-sync-checks">
          <label className="accounts-inline-check">
            <input
              type="checkbox"
              checked={syncModelGateway}
              onChange={(e) => setSyncModelGateway(e.target.checked)}
            />
            <span>{t('settings.accounts.relaySyncModelGateway')}</span>
          </label>
          <label className="accounts-inline-check">
            <input
              type="checkbox"
              checked={syncRelayQuota}
              onChange={(e) => setSyncRelayQuota(e.target.checked)}
            />
            <span>{t('settings.accounts.relaySyncRelayQuota')}</span>
          </label>
          <button
            type="button"
            className="button button--small button--primary"
            disabled={busy || !baseUrl.trim() || apiKey.trim().length < 8}
            data-testid="claude-add-relay-btn"
            onClick={() => {
              onAddRelay({
                label: label.trim(),
                baseUrl: baseUrl.trim(),
                apiKey: apiKey.trim(),
                authField,
                defaultModel: defaultModel.trim() || undefined,
                syncModelGateway,
                syncRelayQuota,
              });
              setLabel('');
              setBaseUrl('');
              setApiKey('');
              setDefaultModel('');
            }}
          >
            <Plus size={11} aria-hidden="true" />
            <span>{t('settings.accounts.addRelayBtn')}</span>
          </button>
        </div>
      </div>
    </section>
  );
}
