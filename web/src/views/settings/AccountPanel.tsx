import { useState, type FormEvent } from 'react';
import {
  Ban,
  KeyRound,
  Laptop,
  LogOut,
  ShieldCheck,
  UserRound,
} from 'lucide-react';
import {
  api,
  ApiError,
  type GitHubAuthStatusResponse,
  type GitHubDeviceStartResponse,
  type GitHubLinkedAccount,
} from '../../lib/api';
import { shortId } from '../../lib/format';
import { FieldError, Spinner } from '../../components/ui';
import type { SettingsPanelProps } from './view';
import { GitHubAuthCard } from './GitHubAuthCard';
import { useT } from '../../i18n/store';
import '../../i18n/accountCatalogs';

export interface AccountPanelProps extends SettingsPanelProps {
  onOpenSecurity?: () => void;
  initialGitHubStatus?: GitHubAuthStatusResponse | null;
  initialGitHubFlow?: GitHubDeviceStartResponse | null;
}

export function AccountPanel({
  snapshot,
  actions,
  onOpenSecurity,
  initialGitHubStatus = null,
  initialGitHubFlow = null,
}: AccountPanelProps) {
  const { t } = useT();
  const admin = snapshot.user.role === 'admin';
  const isLocalOwner = snapshot.user.authMode === 'local-owner';
  const [linkedGitHub, setLinkedGitHub] = useState<GitHubLinkedAccount | null>(
    initialGitHubStatus?.linkedAccount ?? null,
  );
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [passwordError, setPasswordError] = useState('');
  const [passwordSuccess, setPasswordSuccess] = useState('');

  const devices = snapshot.deviceRegistry?.devices ?? [];
  const activeDevices = devices.filter((device) => device.status === 'active');

  const handleChangePassword = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setPasswordError('');
    setPasswordSuccess('');
    if (newPassword.length < 8) {
      setPasswordError(t('account.profile.passwordTooShort'));
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordError(t('account.profile.passwordMismatch'));
      return;
    }
    setPasswordBusy(true);
    try {
      await api.changeOwnPassword(currentPassword, newPassword);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setPasswordSuccess(t('account.profile.passwordUpdated'));
    } catch (cause) {
      const msg =
        cause instanceof ApiError && cause.message
          ? cause.message
          : cause instanceof Error && cause.message
            ? cause.message
            : t('account.profile.passwordFailed');
      setPasswordError(msg);
    } finally {
      setPasswordBusy(false);
    }
  };

  return (
    <>
      <section
        className="settings-section account-section"
        data-settings-section="account-profile"
        data-testid="account-profile-section"
      >
        <div className="settings-section-head">
          <UserRound size={14} aria-hidden="true" />
          <h3 className="settings-section-title">{t('account.profile.heading')}</h3>
        </div>

        <div className="account-card">
          <div className="account-row">
            {linkedGitHub?.avatarUrl ? (
              <img
                className="account-github-avatar"
                src={linkedGitHub.avatarUrl}
                alt={snapshot.user.username}
                width={36}
                height={36}
              />
            ) : (
              <div className="account-avatar">
                <UserRound size={16} aria-hidden="true" />
              </div>
            )}
            <div className="account-copy">
              <div className="account-name">{snapshot.user.username}</div>
              <div className="account-meta">
                <span className={`chip${admin ? ' chip--accent' : ''}`}>
                  {admin ? t('account.profile.roleAdmin') : t('account.profile.roleMember')}
                </span>
                {isLocalOwner ? (
                  <span className="chip" data-testid="account-local-mode-badge">
                    {t('account.profile.localModeBadge')}
                  </span>
                ) : null}
                <span className="muted">
                  {t('account.profile.userId')}:{' '}
                  {snapshot.user.id.length > 6
                    ? `•••${snapshot.user.id.slice(-4)}`
                    : shortId(snapshot.user.id, 10)}
                </span>
              </div>
            </div>
            {!isLocalOwner ? (
              <button
                type="button"
                className="button button--small button--ghost"
                disabled={snapshot.busy}
                onClick={actions.signOut}
              >
                {snapshot.busy ? <Spinner size={12} /> : <LogOut size={13} aria-hidden="true" />}
                {t('common.action.signOut')}
              </button>
            ) : null}
          </div>

          {isLocalOwner ? (
            <p className="account-card-desc" data-testid="account-local-mode-note">
              {t('account.profile.localModeNote')}
            </p>
          ) : (
            <form
              className="account-password-form"
              onSubmit={(event) => void handleChangePassword(event)}
            >
              <div className="account-subhead">
                <KeyRound size={13} aria-hidden="true" />
                <h4>{t('account.profile.passwordHeading')}</h4>
              </div>
              <p className="account-card-desc">{t('account.profile.passwordHint')}</p>
              <div className="account-password-grid">
                <label className="account-field">
                  <span>{t('account.profile.currentPassword')}</span>
                  <input
                    type="password"
                    autoComplete="current-password"
                    placeholder={t('account.profile.currentPasswordPlaceholder')}
                    value={currentPassword}
                    onChange={(event) => setCurrentPassword(event.target.value)}
                  />
                </label>
                <label className="account-field">
                  <span>{t('account.profile.newPassword')}</span>
                  <input
                    type="password"
                    autoComplete="new-password"
                    placeholder={t('account.profile.newPasswordPlaceholder')}
                    value={newPassword}
                    onChange={(event) => setNewPassword(event.target.value)}
                  />
                </label>
                <label className="account-field">
                  <span>{t('account.profile.confirmPassword')}</span>
                  <input
                    type="password"
                    autoComplete="new-password"
                    placeholder={t('account.profile.confirmPasswordPlaceholder')}
                    value={confirmPassword}
                    onChange={(event) => setConfirmPassword(event.target.value)}
                  />
                </label>
              </div>
              <div className="account-actions-row">
                <button
                  type="submit"
                  className="button button--small"
                  disabled={passwordBusy || !currentPassword || !newPassword || !confirmPassword}
                >
                  {passwordBusy ? <Spinner size={12} /> : null}
                  {t('account.profile.updatePassword')}
                </button>
              </div>
              {passwordSuccess ? <div className="account-ok-banner">{passwordSuccess}</div> : null}
              <FieldError>{passwordError}</FieldError>
            </form>
          )}
        </div>
      </section>

      <GitHubAuthCard
        isAdmin={admin}
        initialStatus={initialGitHubStatus}
        initialFlow={initialGitHubFlow}
        onLinkedChange={setLinkedGitHub}
      />

      <section
        className="settings-section account-section"
        data-settings-section="account-sessions"
        data-testid="account-sessions-section"
      >
        <div className="settings-section-head">
          <Laptop size={14} aria-hidden="true" />
          <h3 className="settings-section-title">{t('account.sessions.heading')}</h3>
          <span className="settings-section-count">
            {activeDevices.length + snapshot.agents.length + (admin ? snapshot.users.length : 0)}
          </span>
        </div>

        <div className="account-card">
          <div className="account-session-summary">
            <div className="account-session-stat">
              <span className="account-session-stat-label">
                {t('account.sessions.activeDevices')}
              </span>
              <strong>{activeDevices.length}</strong>
            </div>
            <div className="account-session-stat">
              <span className="account-session-stat-label">
                {t('account.sessions.activeAgents')}
              </span>
              <strong>{snapshot.agents.length}</strong>
            </div>
            {admin ? (
              <div className="account-session-stat">
                <span className="account-session-stat-label">
                  {t('account.sessions.workspaceUsers')}
                </span>
                <strong>{snapshot.users.length}</strong>
              </div>
            ) : null}
          </div>

          <div className="account-current-session">
            <div>
              <strong>{t('account.sessions.currentSession')}</strong>
              <p className="account-card-desc">{t('account.sessions.currentSessionDesc')}</p>
            </div>
          </div>

          {activeDevices.length === 0 ? (
            <p className="account-card-desc">{t('account.sessions.devicesEmpty')}</p>
          ) : (
            <div className="account-device-list">
              {activeDevices.slice(0, 5).map((device) => (
                <div className="account-device-item" key={device.id}>
                  <div className="account-device-item-copy">
                    <span>{device.displayLabel || device.id}</span>
                    <code>{device.keyFingerprint}</code>
                  </div>
                  {admin ? (
                    <button
                      type="button"
                      className="button button--small button--ghost"
                      disabled={snapshot.deviceRegistryBusy}
                      onClick={() => actions.revokeDevice(device.id)}
                    >
                      <Ban size={12} aria-hidden="true" />
                      {t('account.sessions.deviceRevoke')}
                    </button>
                  ) : null}
                </div>
              ))}
            </div>
          )}

          {onOpenSecurity ? (
            <div className="account-actions-row">
              <button
                type="button"
                className="button button--small button--ghost"
                onClick={onOpenSecurity}
              >
                <ShieldCheck size={12} aria-hidden="true" />
                {t('account.sessions.openSecurity')}
              </button>
            </div>
          ) : null}
        </div>
      </section>
    </>
  );
}
