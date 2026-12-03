import {
  FileDiff,
  FlaskConical,
  KeyRound,
  Plus,
  ShieldCheck,
  Trash2,
  Users,
} from 'lucide-react';
import { FieldError, IconButton, Spinner } from '../../components/ui';
import { formatRelative } from '../../lib/format';
import { describeRemoteEntryView } from '../../lib/remoteEntry';
import type { SettingsPanelProps } from './view';
import { useT } from '../../i18n/store';

export function SecurityPanel({ snapshot, actions }: SettingsPanelProps) {
  const { t } = useT();
  const admin = snapshot.user.role === 'admin';
  const remoteEntryView = snapshot.remoteEntry
    ? describeRemoteEntryView(snapshot.remoteEntry, t)
    : null;
  return (
    <>
      <section className="settings-section" data-settings-section="device-pairing">
        <div className="settings-section-head">
          <KeyRound size={13} aria-hidden="true" />
          <h3 className="settings-section-title">{t('settings.section.devicePairing')}</h3>
          <span className="settings-section-count">{t('settings.security.noGrant')}</span>
        </div>
        {snapshot.pairingView ? (
          <>
            <div className="device-pairing-list">
              {snapshot.pairingView.rows.map((row) => (
                <div className="device-pairing-row" key={row.label}>
                  <span className="device-pairing-label">{row.label}</span>
                  <span
                    className={`device-pairing-value${
                      row.tone === 'warn' ? ' device-pairing-value--warn' : ''
                    }`}
                  >
                    {row.value}
                  </span>
                </div>
              ))}
            </div>
            {snapshot.pairingView.pending ? (
              <div className="device-pairing-pending">
                <div className="device-pairing-code">
                  <span className="device-pairing-label">{t('common.label.code')}</span>
                  <code>{snapshot.pairingView.pending.code}</code>
                </div>
                <span className="device-pairing-expiry">
                  {snapshot.pairingView.pending.expiryLabel}
                </span>
              </div>
            ) : null}
            <p className="device-pairing-note">{t('settings.security.pairingNote')}</p>
            {snapshot.pairingWarnings.length > 0 ? (
              <ul className="device-pairing-warnings">
                {snapshot.pairingWarnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            ) : null}
            <div className="settings-pref-row device-pairing-actions">
              <span className="settings-pref-label">{t('common.label.intent')}</span>
              <button
                type="button"
                className="button button--small"
                disabled={snapshot.pairingBusy}
                onClick={actions.createPairingIntent}
              >
                {snapshot.pairingBusy ? (
                  <Spinner size={12} />
                ) : (
                  <KeyRound size={12} aria-hidden="true" />
                )}
                {t('common.action.createPairingIntent')}
              </button>
            </div>
            <FieldError>{snapshot.devicePairingError}</FieldError>
          </>
        ) : snapshot.devicePairingError ? (
          <div className="settings-loading">{snapshot.devicePairingError}</div>
        ) : (
          <div className="settings-loading">{t('settings.security.loadingPairing')}</div>
        )}
      </section>

      <section className="settings-section" data-settings-section="remote-entry">
        <div className="settings-section-head">
          <ShieldCheck size={13} aria-hidden="true" />
          <h3 className="settings-section-title">{t('settings.section.remoteEntry')}</h3>
          <span className="settings-section-count">{t('settings.security.readOnly')}</span>
        </div>
        {remoteEntryView ? (
          <>
            <div className="remote-entry-list">
              {remoteEntryView.rows.map((row) => (
                <div className="remote-entry-row" key={row.label}>
                  <span className="remote-entry-label">{row.label}</span>
                  <span
                    className={`remote-entry-value${
                      row.tone === 'warn' ? ' remote-entry-value--warn' : ''
                    }`}
                  >
                    {row.value}
                  </span>
                </div>
              ))}
            </div>
            <p className="settings-note">{remoteEntryView.action}</p>
            {remoteEntryView.warnings.length > 0 ? (
              <ul className="remote-entry-warnings">
                {remoteEntryView.warnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            ) : null}
          </>
        ) : snapshot.remoteEntryError ? (
          <div className="settings-loading">{snapshot.remoteEntryError}</div>
        ) : (
          <div className="settings-loading">{t('settings.security.loadingRemote')}</div>
        )}
      </section>

      <section className="settings-section" data-settings-section="labs">
        <div className="settings-section-head">
          <FlaskConical size={13} aria-hidden="true" />
          <h3 className="settings-section-title">{t('settings.section.labs')}</h3>
          <span className="settings-section-count">{t('settings.security.reviewOnly')}</span>
        </div>
        <div className="settings-pref-row">
          <span className="settings-pref-label">{t('settings.security.delegateTask')}</span>
          <button
            type="button"
            className="button button--small button--ghost settings-head-action"
            title={t('settings.security.planNote')}
            onClick={actions.onDelegateTask}
          >
            <FileDiff size={12} aria-hidden="true" />
            {t('common.action.plan')}
          </button>
        </div>
        <p className="settings-note">
          {t('settings.security.planNote')}
        </p>
        <div className="settings-pref-row">
          <span className="settings-pref-label">{t('settings.security.executionDiffs')}</span>
          <button
            type="button"
            className="button button--small button--ghost settings-head-action"
            onClick={() => actions.setDelegationReviewOpen(true)}
          >
            <FileDiff size={12} aria-hidden="true" />
            {t('common.action.review')}
          </button>
        </div>
      </section>

      {admin ? (
        <section className="settings-section" data-settings-section="users">
          <div className="settings-section-head">
            <Users size={13} aria-hidden="true" />
            <h3 className="settings-section-title">{t('settings.section.users')}</h3>
            <span className="settings-section-count">{snapshot.users.length}</span>
          </div>
          {snapshot.loadingUsers ? (
            <div className="settings-loading">{t('settings.security.loadingUsers')}</div>
          ) : (
            <div className="user-list">
              {snapshot.users.map((member) => (
                <div className="user-row" key={member.id}>
                  <span className="user-name">{member.username}</span>
                  <span
                    className={`chip${member.role === 'admin' ? ' chip--accent' : ''}`}
                  >
                    {member.role}
                  </span>
                  {member.createdAt ? (
                    <span className="user-created">
                      {formatRelative(member.createdAt)}
                    </span>
                  ) : null}
                  <div className="user-actions">
                    <IconButton
                      icon={KeyRound}
                      label={t('settings.security.changePasswordFor', { name: member.username })}
                      onClick={() => {
                        actions.setPasswordFor(member.id);
                        actions.setNewPassword('');
                        actions.setDeleteFor(null);
                      }}
                    />
                    <IconButton
                      icon={Trash2}
                      label={t('settings.security.deleteUser', { name: member.username })}
                      variant="danger"
                      onClick={() => {
                        actions.setDeleteFor(member.id);
                        actions.setPasswordFor(null);
                      }}
                    />
                  </div>
                  {snapshot.passwordFor === member.id ? (
                    <div className="user-inline-form">
                      <input
                        type="password"
                        value={snapshot.newPassword}
                        placeholder={t('settings.security.newPassword')}
                        aria-label={t('settings.security.newPasswordFor', {
                          name: member.username,
                        })}
                        onChange={(event) => actions.setNewPassword(event.target.value)}
                      />
                      <button
                        type="button"
                        className="button button--small"
                        onClick={() => actions.setPasswordFor(null)}
                      >
                        {t('common.action.cancel')}
                      </button>
                      <button
                        type="button"
                        className="button button--small"
                        disabled={snapshot.busy || !snapshot.newPassword}
                        onClick={actions.savePassword}
                      >
                        {t('common.action.save')}
                      </button>
                    </div>
                  ) : null}
                  {snapshot.deleteFor === member.id ? (
                    <div className="user-inline-form">
                      <span>{t('settings.security.deleteConfirm', { name: member.username })}</span>
                      <button
                        type="button"
                        className="button button--small"
                        onClick={() => actions.setDeleteFor(null)}
                      >
                        {t('common.action.cancel')}
                      </button>
                      <button
                        type="button"
                        className="button button--small button--danger"
                        disabled={snapshot.busy}
                        onClick={actions.removeUser}
                      >
                        {t('common.action.delete')}
                      </button>
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          )}
          <div className="create-user">
            <input
              value={snapshot.username}
              placeholder={t('settings.security.username')}
              aria-label={t('settings.security.newUsername')}
              onChange={(event) => actions.setUsername(event.target.value)}
            />
            <input
              type="password"
              value={snapshot.password}
              placeholder={t('settings.security.password')}
              aria-label={t('settings.security.newPassword')}
              onChange={(event) => actions.setPassword(event.target.value)}
            />
            <select
              value={snapshot.role}
              aria-label={t('settings.security.newUserRole')}
              onChange={(event) => actions.setRole(event.target.value)}
            >
              <option value="member">{t('settings.security.roleMember')}</option>
              <option value="admin">{t('settings.security.roleAdmin')}</option>
            </select>
            <button
              type="button"
              className="button button--small"
              disabled={snapshot.busy || !snapshot.username.trim() || !snapshot.password}
              onClick={actions.createUser}
            >
              <Plus size={13} aria-hidden="true" />
              {t('common.action.addUser')}
            </button>
          </div>
        </section>
      ) : null}
    </>
  );
}
