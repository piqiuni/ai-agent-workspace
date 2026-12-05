import {
  Ban,
  Check,
  Copy,
  FileDiff,
  FlaskConical,
  Fingerprint,
  KeyRound,
  Plus,
  ShieldCheck,
  Trash2,
  Users,
} from 'lucide-react';
import { FieldError, IconButton, Spinner } from '../../components/ui';
import { formatRelative } from '../../lib/format';
import {
  auditScopeLabel,
  boundedDeviceAudit,
  describePairingScope,
  deviceGrants,
  grantScopeEntry,
  normalizePairingScope,
  pairingScopeHasEntry,
  requestScopeLabel,
} from '../../lib/devicePairing';
import { PROVIDER_AUTH_LABELS } from '../../lib/providerAuth';
import { describeRemoteEntryView } from '../../lib/remoteEntry';
import { PROVIDER_IDS } from '../../../../server/src/contracts.js';
import type { SettingsPanelProps } from './view';
import { VaultBackupPanel } from './VaultBackupPanel';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';

function DeviceConfirm({ title, fingerprint, scope, busy, cancel, confirm, confirmLabel }: {
  title: string; fingerprint: string; scope: string; busy: boolean; cancel: () => void; confirm: () => void; confirmLabel: string;
}) {
  const { t } = useT(); return (
    <div className="device-pairing-confirm" role="alertdialog" aria-label={title}>
      <strong>{title}</strong>
      <span>{t('settings.security.deviceConfirmationFingerprint')}</span>
      <code>{fingerprint}</code>
      <span>{t('settings.security.deviceConfirmationScope')}</span>
      <code>{scope}</code>
      <div className="device-pairing-confirm-actions">
        <button type="button" className="button button--small" autoFocus
          data-default-action="cancel" onClick={cancel}>
          {t('common.action.cancel')}
        </button>
        <button type="button" className="button button--small button--danger"
          disabled={busy} onClick={confirm}>
          {confirmLabel}
        </button>
      </div>
    </div>
  );
}

export function SecurityPanel({ snapshot, actions }: SettingsPanelProps) {
  const { t } = useT();
  const admin = snapshot.user.role === 'admin'; const deviceRequests = snapshot.devicePairingRequests;
  const devices = snapshot.deviceRegistry?.devices ?? []; const audit = boundedDeviceAudit(snapshot.deviceRegistry?.audit);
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

            <div className="device-pairing-scope">
              <div className="device-pairing-scope-head">
                <span className="device-pairing-label">
                  {t('settings.security.pairingScope')}
                </span>
                <span
                  className={`device-pairing-scope-state${
                    snapshot.pairingScope.length === 0
                      ? ' device-pairing-scope-state--required'
                      : ''
                  }`}
                >
                  {snapshot.pairingScope.length === 0
                    ? t('settings.security.pairingScopeRequired')
                    : t('settings.security.pairingScopeSelected', {
                        count: snapshot.pairingScope.length,
                      })}
                </span>
              </div>

              <fieldset className="device-pairing-scope-group">
                <legend>{t('settings.security.pairingHosts')}</legend>
                {snapshot.hosts.length === 0 ? (
                  <p className="device-pairing-option-empty">
                    {t('settings.security.pairingNoHosts')}
                  </p>
                ) : (
                  snapshot.hosts.map((host) => (
                    <label className="device-pairing-option" key={host.id}>
                      <input
                        type="checkbox"
                        checked={pairingScopeHasEntry(snapshot.pairingScope, {
                          type: 'host',
                          id: host.id,
                        })}
                        onChange={() =>
                          actions.togglePairingScope({ type: 'host', id: host.id })
                        }
                      />
                      <span className="device-pairing-option-text">
                        <span>{host.name}</span>
                        <code>{host.id}</code>
                      </span>
                    </label>
                  ))
                )}
              </fieldset>

              <fieldset className="device-pairing-scope-group">
                <legend>{t('settings.security.pairingProviders')}</legend>
                {PROVIDER_IDS.map((provider) => (
                  <label className="device-pairing-option" key={provider}>
                    <input
                      type="checkbox"
                      checked={pairingScopeHasEntry(snapshot.pairingScope, {
                        type: 'provider',
                        id: provider,
                      })}
                      onChange={() =>
                        actions.togglePairingScope({ type: 'provider', id: provider })
                      }
                    />
                    <span className="device-pairing-option-text">
                      <span>{PROVIDER_AUTH_LABELS[provider]}</span>
                      <code>{provider}</code>
                    </span>
                  </label>
                ))}
              </fieldset>

              {snapshot.pairingProfiles.length > 0 ? (
                <fieldset className="device-pairing-scope-group">
                  <legend>{t('settings.security.pairingProfiles')}</legend>
                  {snapshot.pairingProfiles.map((profileId) => (
                    <label className="device-pairing-option" key={profileId}>
                      <input
                        type="checkbox"
                        checked={pairingScopeHasEntry(snapshot.pairingScope, {
                          type: 'profile',
                          id: profileId,
                        })}
                        onChange={() =>
                          actions.togglePairingScope({ type: 'profile', id: profileId })
                        }
                      />
                      <span className="device-pairing-option-text">
                        <code>{profileId}</code>
                      </span>
                    </label>
                  ))}
                </fieldset>
              ) : null}
            </div>

            {snapshot.pairingView.pending ? (
              <div className="device-pairing-pending">
                {snapshot.pairingCode ? (
                  <div className="device-pairing-code">
                    <span className="device-pairing-label">{t('common.label.code')}</span>
                    <code>{snapshot.pairingCode}</code>
                    <button
                      type="button"
                      className="button button--small device-pairing-copy"
                      title={t('common.action.copy')}
                      onClick={actions.copyPairingCode}
                    >
                      <Copy size={12} aria-hidden="true" />
                      {snapshot.pairingCopied
                        ? t('common.action.copied')
                        : t('common.action.copy')}
                    </button>
                  </div>
                ) : (
                  <p className="device-pairing-code-unavailable">
                    {t('settings.security.pairingCodeUnavailable')}
                  </p>
                )}
                {snapshot.pairingCode ? (
                  <p className="device-pairing-code-note">
                    {t('settings.security.pairingCodeOnce')}
                  </p>
                ) : null}
                <span className="device-pairing-expiry">
                  {snapshot.pairingView.pending.expiryLabel}
                </span>
                {snapshot.pairingView.pending.requestedScope.length > 0 ? (
                  <div className="device-pairing-scope-readout">
                    <span>{t('settings.security.pairingRequestedScope')}</span>
                    <code>
                      {describePairingScope(
                        snapshot.pairingView.pending.requestedScope,
                        snapshot.hosts,
                      )}
                    </code>
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="device-pairing-empty">
                {t('settings.security.pairingEmpty')}
              </div>
            )}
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
                disabled={snapshot.pairingBusy || snapshot.pairingScope.length === 0}
                onClick={() => actions.createPairingIntent(snapshot.pairingScope)}
              >
                {snapshot.pairingBusy ? (
                  <Spinner size={12} />
                ) : (
                  <KeyRound size={12} aria-hidden="true" />
                )}
                {t('common.action.createPairingIntent')}
              </button>
            </div>
            <FieldError>
              {snapshot.devicePairingError}
              {snapshot.devicePairingErrorCode ? (
                <code
                  className="device-pairing-error-code"
                  aria-label={t('settings.security.pairingErrorCode')}
                >
                  {snapshot.devicePairingErrorCode}
                </code>
              ) : null}
            </FieldError>
            {admin ? (
              <div className="device-pairing-owner">
                <div className="device-pairing-owner-head">
                  <Fingerprint size={12} aria-hidden="true" /><h4>{t('settings.security.deviceOwnerApproval')}</h4>
                  <span>{t('settings.security.devicePendingCount', { count: deviceRequests.length })}</span></div>

                {deviceRequests.length === 0 ? (
                  <p className="device-pairing-registry-empty">
                    {snapshot.deviceRegistryBusy
                      ? t('settings.security.deviceRegistryLoading')
                      : t('settings.security.deviceRequestsEmpty')}
                  </p>
                ) : (
                  <div className="device-pairing-requests">
                    {deviceRequests.map((request) => {
                      const requestedScope = normalizePairingScope(request.requestedScope);
                      const selectedScope = normalizePairingScope(
                        snapshot.deviceApprovalScopes[request.id] ?? [],
                      ).filter((entry) => pairingScopeHasEntry(requestedScope, entry));
                      const selectedLabel = describePairingScope(selectedScope, snapshot.hosts);
                      return (
                        <article className="device-pairing-request" key={request.id}>
                          <div className="device-pairing-request-head">
                            <code className="device-pairing-fingerprint">
                              {request.keyFingerprint}
                            </code>
                            <span className="device-pairing-status">{request.status}</span>
                            <time className="device-pairing-request-time">
                              {formatRelative(request.submittedAt)}
                            </time>
                          </div>
                          <div className="device-pairing-request-scope">
                            <span>{t('settings.security.deviceRequestedScope')}</span>
                            <code>{requestScopeLabel(request, snapshot.hosts)}</code>
                          </div>
                          <fieldset className="device-pairing-approval">
                            <legend>{t('settings.security.deviceApprovalObjects')}</legend>
                            {requestedScope.length === 0 ? (
                              <p className="device-pairing-option-empty">
                                {t('settings.security.deviceNoRequestedObjects')}
                              </p>
                            ) : (
                              requestedScope.map((entry) => (
                                <label className="device-pairing-option" key={`${entry.type}:${entry.id}`}>
                                  <input
                                    type="checkbox"
                                    data-device-approval="true"
                                    checked={pairingScopeHasEntry(selectedScope, entry)}
                                    onChange={() =>
                                      actions.toggleDeviceApprovalScope(request.id, entry)
                                    }
                                  />
                                  <span className="device-pairing-option-text">
                                    <span>{t('settings.security.deviceApprovalSelected', {
                                      scope: describePairingScope([entry], snapshot.hosts),
                                    })}</span>
                                  </span>
                                </label>
                              ))
                            )}
                          </fieldset>
                          {snapshot.deviceApproveFor === request.id ? (
                            <DeviceConfirm
                              title={t('settings.security.deviceApproveConfirmTitle')}
                              fingerprint={request.keyFingerprint}
                              scope={selectedLabel || t('settings.security.deviceApprovalRequired')}
                              busy={snapshot.deviceRegistryBusy || selectedScope.length === 0}
                              cancel={() => actions.setDeviceApproveFor(null)}
                              confirm={() => actions.approveDeviceRequest(request.id)}
                              confirmLabel={t('settings.security.deviceApprove')}
                            />
                          ) : snapshot.deviceDenyFor === request.id ? (
                            <DeviceConfirm
                              title={t('settings.security.deviceDenyConfirmTitle')}
                              fingerprint={request.keyFingerprint}
                              scope={requestScopeLabel(request, snapshot.hosts)}
                              busy={snapshot.deviceRegistryBusy}
                              cancel={() => actions.setDeviceDenyFor(null)}
                              confirm={() => actions.denyDeviceRequest(request.id)}
                              confirmLabel={t('settings.security.deviceDeny')}
                            />
                          ) : (
                            <div className="device-pairing-request-actions">
                              <span className="device-pairing-approval-count">
                                {t('settings.security.deviceApprovalCount', {
                                  count: selectedScope.length,
                                })}
                              </span>
                              <button
                                type="button"
                                className="button button--small"
                                disabled={
                                  snapshot.deviceRegistryBusy ||
                                  selectedScope.length === 0
                                }
                                onClick={() => actions.setDeviceApproveFor(request.id)}
                              >
                                <Check size={12} aria-hidden="true" />
                                {t('settings.security.deviceApproveSelected')}
                              </button>
                              <button
                                type="button"
                                className="button button--small button--ghost"
                                disabled={snapshot.deviceRegistryBusy}
                                onClick={() => actions.setDeviceDenyFor(request.id)}
                              >
                                <Ban size={12} aria-hidden="true" />
                                {t('settings.security.deviceDeny')}
                              </button>
                            </div>
                          )}
                        </article>
                      );
                    })}
                  </div>
                )}

                <div className="device-pairing-owner-head">
                  <ShieldCheck size={12} aria-hidden="true" /><h4>{t('settings.security.deviceDevices')}</h4>
                  <span>{devices.length}</span></div>
                {devices.length === 0 ? (
                  <p className="device-pairing-registry-empty">
                    {t('settings.security.deviceDevicesEmpty')}
                  </p>
                ) : (
                  <div className="device-pairing-devices">
                    {devices.map((device) => {
                      const grants = deviceGrants(device.grants);
                      const activeGrants = grants.filter((grant) => !grant.revokedAt);
                      const activeScope = normalizePairingScope(
                        activeGrants
                          .map(grantScopeEntry)
                          .filter((entry): entry is NonNullable<typeof entry> => entry !== null),
                      );
                      const scopeLabel = describePairingScope(activeScope, snapshot.hosts);
                      return (
                        <article className="device-pairing-device" key={device.id}>
                          <div className="device-pairing-device-head">
                            <span>{device.displayLabel || device.id}</span>
                            <span className="device-pairing-status">{device.status}</span>
                          </div>
                          <code className="device-pairing-fingerprint">
                            {device.keyFingerprint}
                          </code>
                          <div className="device-pairing-request-scope">
                            <span>{t('settings.security.deviceGrants')}</span>
                            <code>
                              {scopeLabel || t('settings.security.deviceGrantsEmpty')}
                            </code>
                          </div>
                          {snapshot.deviceRevokeFor === device.id ? (
                            <DeviceConfirm
                              title={t('settings.security.deviceRevokeConfirmTitle')}
                              fingerprint={device.keyFingerprint}
                              scope={scopeLabel || t('settings.security.deviceGrantsEmpty')}
                              busy={snapshot.deviceRegistryBusy}
                              cancel={() => actions.setDeviceRevokeFor(null)}
                              confirm={() => actions.revokeDevice(device.id)}
                              confirmLabel={t('settings.security.deviceRevoke')}
                            />
                          ) : (
                            <button
                              type="button"
                              className="button button--small button--ghost device-pairing-revoke"
                              disabled={
                                snapshot.deviceRegistryBusy || device.status === 'revoked'
                              }
                              onClick={() => actions.setDeviceRevokeFor(device.id)}
                            >
                              <Ban size={12} aria-hidden="true" />
                              {t('settings.security.deviceRevoke')}
                            </button>
                          )}
                        </article>
                      );
                    })}
                  </div>
                )}

                <div className="device-pairing-owner-head">
                  <KeyRound size={12} aria-hidden="true" /><h4>{t('settings.security.deviceAudit')}</h4>
                  <span>{audit.length}</span></div>
                {audit.length === 0 ? (
                  <p className="device-pairing-registry-empty">
                    {t('settings.security.deviceAuditEmpty')}
                  </p>
                ) : (
                  <ol className="device-pairing-audit">
                    {audit.map((entry) => {
                      const scope = auditScopeLabel(entry, snapshot.hosts);
                      return (
                        <li key={entry.id}>
                          <span className="device-pairing-audit-action">
                            {entry.action}
                          </span>
                          <span className="device-pairing-audit-result">{entry.result}</span>
                          <time>{formatRelative(entry.at)}</time>
                          {scope ? <code>{scope}</code> : null}
                        </li>
                      );
                    })}
                  </ol>
                )}
                <FieldError>{snapshot.deviceRegistryError}</FieldError>
              </div>
            ) : (
              <p className="device-pairing-note">
                {t('settings.security.deviceOwnerOnly')}
              </p>
            )}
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

      <VaultBackupPanel onRestored={actions.onProjectsImported} />
    </>
  );
}
