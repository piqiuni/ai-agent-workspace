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
import { DEVICE_PAIRING_NOTE } from '../../lib/devicePairing';
import { describeRemoteEntryView } from '../../lib/remoteEntry';
import type { SettingsPanelProps } from './view';

export function SecurityPanel({ snapshot, actions }: SettingsPanelProps) {
  const admin = snapshot.user.role === 'admin';
  return (
    <>
      <section className="settings-section" data-settings-section="device-pairing">
        <div className="settings-section-head">
          <KeyRound size={13} aria-hidden="true" />
          <h3 className="settings-section-title">Device pairing</h3>
          <span className="settings-section-count">no grant</span>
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
                  <span className="device-pairing-label">Code</span>
                  <code>{snapshot.pairingView.pending.code}</code>
                </div>
                <span className="device-pairing-expiry">
                  {snapshot.pairingView.pending.expiryLabel}
                </span>
              </div>
            ) : null}
            <p className="device-pairing-note">{DEVICE_PAIRING_NOTE}</p>
            {snapshot.pairingWarnings.length > 0 ? (
              <ul className="device-pairing-warnings">
                {snapshot.pairingWarnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            ) : null}
            <div className="settings-pref-row device-pairing-actions">
              <span className="settings-pref-label">Intent</span>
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
                Create pairing intent
              </button>
            </div>
            <FieldError>{snapshot.devicePairingError}</FieldError>
          </>
        ) : snapshot.devicePairingError ? (
          <div className="settings-loading">{snapshot.devicePairingError}</div>
        ) : (
          <div className="settings-loading">Loading device pairing status</div>
        )}
      </section>

      <section className="settings-section" data-settings-section="remote-entry">
        <div className="settings-section-head">
          <ShieldCheck size={13} aria-hidden="true" />
          <h3 className="settings-section-title">Remote entry</h3>
          <span className="settings-section-count">read-only</span>
        </div>
        {snapshot.remoteEntry ? (
          <>
            <div className="remote-entry-list">
              {describeRemoteEntryView(snapshot.remoteEntry).rows.map((row) => (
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
            {snapshot.remoteEntry.warnings.length > 0 ? (
              <ul className="remote-entry-warnings">
                {snapshot.remoteEntry.warnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            ) : null}
          </>
        ) : snapshot.remoteEntryError ? (
          <div className="settings-loading">{snapshot.remoteEntryError}</div>
        ) : (
          <div className="settings-loading">Loading remote entry status</div>
        )}
      </section>

      <section className="settings-section" data-settings-section="labs">
        <div className="settings-section-head">
          <FlaskConical size={13} aria-hidden="true" />
          <h3 className="settings-section-title">Labs</h3>
          <span className="settings-section-count">review-only</span>
        </div>
        <div className="settings-pref-row">
          <span className="settings-pref-label">Delegate task</span>
          <button
            type="button"
            className="button button--small button--ghost settings-head-action"
            title="Creates a review plan only; it does not run an agent."
            onClick={actions.onDelegateTask}
          >
            <FileDiff size={12} aria-hidden="true" />
            Plan
          </button>
        </div>
        <p className="settings-note">
          Creates a review plan only; it does not run an agent.
        </p>
        <div className="settings-pref-row">
          <span className="settings-pref-label">Execution diffs</span>
          <button
            type="button"
            className="button button--small button--ghost settings-head-action"
            onClick={() => actions.setDelegationReviewOpen(true)}
          >
            <FileDiff size={12} aria-hidden="true" />
            Review
          </button>
        </div>
      </section>

      {admin ? (
        <section className="settings-section" data-settings-section="users">
          <div className="settings-section-head">
            <Users size={13} aria-hidden="true" />
            <h3 className="settings-section-title">Users</h3>
            <span className="settings-section-count">{snapshot.users.length}</span>
          </div>
          {snapshot.loadingUsers ? (
            <div className="settings-loading">Loading users</div>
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
                      label={`Change password for ${member.username}`}
                      onClick={() => {
                        actions.setPasswordFor(member.id);
                        actions.setNewPassword('');
                        actions.setDeleteFor(null);
                      }}
                    />
                    <IconButton
                      icon={Trash2}
                      label={`Delete ${member.username}`}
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
                        placeholder="New password"
                        aria-label={`New password for ${member.username}`}
                        onChange={(event) => actions.setNewPassword(event.target.value)}
                      />
                      <button
                        type="button"
                        className="button button--small"
                        onClick={() => actions.setPasswordFor(null)}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="button button--small"
                        disabled={snapshot.busy || !snapshot.newPassword}
                        onClick={actions.savePassword}
                      >
                        Save
                      </button>
                    </div>
                  ) : null}
                  {snapshot.deleteFor === member.id ? (
                    <div className="user-inline-form">
                      <span>Delete {member.username}?</span>
                      <button
                        type="button"
                        className="button button--small"
                        onClick={() => actions.setDeleteFor(null)}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="button button--small button--danger"
                        disabled={snapshot.busy}
                        onClick={actions.removeUser}
                      >
                        Delete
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
              placeholder="Username"
              aria-label="New username"
              onChange={(event) => actions.setUsername(event.target.value)}
            />
            <input
              type="password"
              value={snapshot.password}
              placeholder="Password"
              aria-label="New password"
              onChange={(event) => actions.setPassword(event.target.value)}
            />
            <select
              value={snapshot.role}
              aria-label="New user role"
              onChange={(event) => actions.setRole(event.target.value)}
            >
              <option value="member">member</option>
              <option value="admin">admin</option>
            </select>
            <button
              type="button"
              className="button button--small"
              disabled={snapshot.busy || !snapshot.username.trim() || !snapshot.password}
              onClick={actions.createUser}
            >
              <Plus size={13} aria-hidden="true" />
              Add user
            </button>
          </div>
        </section>
      ) : null}
    </>
  );
}
