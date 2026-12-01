import { useEffect, useState } from 'react';
import {
  Bot,
  Copy,
  FileDiff,
  Globe,
  KeyRound,
  LogOut,
  Pencil,
  Plus,
  Server,
  ShieldCheck,
  Trash2,
  Type,
  UserRound,
  Users,
  X,
} from 'lucide-react';
import {
  api,
  ApiError,
  type AgentInfo,
  type DevicePairingDescriptor,
  type Host,
  type LogicalProject,
  type RemoteEntryDescriptor,
  type User,
} from '../lib/api';
import { desktopBridge } from '../lib/desktop';
import { describeDevicePairingView, pairingIntentError } from '../lib/devicePairing';
import { formatRelative, shortId } from '../lib/format';
import { describeRemoteEntryView } from '../lib/remoteEntry';
import {
  FONT_PRESETS,
  loadFontPreset,
  setFontPreset,
  type FontPreset,
} from '../lib/prefs';
import { loadAttentionMuted, saveAttentionMuted } from '../lib/attention';
import { FieldError, IconButton, Spinner, StatusDot } from '../components/ui';
import { ProjectWorkspaceSettings } from './ProjectWorkspaceSettings';
import { ServicesDialog } from './ServicesDialog';
import { DelegationReviewDialog } from './DelegationReviewDialog';

function shortVersion(value: string | null): string {
  return value ? value.split(/\s+/)[0] ?? value : '';
}

export function SettingsDrawer({
  user,
  hosts,
  logicalProjects,
  onLogicalProjectsChange,
  onSetHostEnabled,
  onAddHost,
  onEditHost,
  onClose,
  onAttentionMutedChange,
  onSignedOut,
  onNewSession,
}: {
  user: User;
  hosts: Host[];
  logicalProjects: LogicalProject[];
  onLogicalProjectsChange: (projects: LogicalProject[]) => void;
  onSetHostEnabled: (host: Host, enabled: boolean) => Promise<Host>;
  onAddHost: () => void;
  onEditHost: (host: Host) => void;
  onClose: () => void;
  onAttentionMutedChange: (muted: boolean) => void;
  onSignedOut: () => void;
  onNewSession: (projectId: string) => void;
}) {
  const admin = user.role === 'admin';
  const [users, setUsers] = useState<User[]>([]);
  const [loading, setLoading] = useState(admin);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState('member');
  const [passwordFor, setPasswordFor] = useState<string | null>(null);
  const [newPassword, setNewPassword] = useState('');
  const [deleteFor, setDeleteFor] = useState<string | null>(null);
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [agentName, setAgentName] = useState('Local agent');
  const [agentToken, setAgentToken] = useState<{ name: string; token: string } | null>(null);
  const [revokeAgentFor, setRevokeAgentFor] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [fontPreset, setFontPresetState] = useState<FontPreset>(() => loadFontPreset());
  const [attentionMuted, setAttentionMutedState] = useState(() => loadAttentionMuted());
  const [servicesOpen, setServicesOpen] = useState(false);
  const [delegationReviewOpen, setDelegationReviewOpen] = useState(false);
  const [remoteEntry, setRemoteEntry] = useState<RemoteEntryDescriptor | null>(null);
  const [remoteEntryError, setRemoteEntryError] = useState('');
  const [devicePairing, setDevicePairing] = useState<DevicePairingDescriptor | null>(null);
  const [devicePairingError, setDevicePairingError] = useState('');
  const [pairingBusy, setPairingBusy] = useState(false);

  const toggleHost = async (host: Host) => {
    setBusy(true);
    setError('');
    try {
      await onSetHostEnabled(host, host.enabled === false);
    } catch (cause) {
      setError(messageOf(cause, `Could not update ${host.name}`));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    void api
      .agents()
      .then((result) => setAgents(result.agents))
      .catch(() => setAgents([]));
  }, []);

  useEffect(() => {
    let active = true;
    void api
      .remoteEntry()
      .then((entry) => {
        if (active) setRemoteEntry(entry);
      })
      .catch((cause: unknown) => {
        if (active) setRemoteEntryError(messageOf(cause, 'Could not load remote entry status'));
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    void api
      .devicePairing()
      .then((descriptor) => {
        if (active) setDevicePairing(descriptor);
      })
      .catch((cause: unknown) => {
        if (active) setDevicePairingError(messageOf(cause, 'Could not load device pairing status'));
      });
    return () => {
      active = false;
    };
  }, []);

  const createPairingIntent = async () => {
    setPairingBusy(true);
    setDevicePairingError('');
    try {
      const descriptor = await api.createDevicePairingIntent();
      setDevicePairing(descriptor);
    } catch (cause) {
      setDevicePairingError(
        cause instanceof ApiError
          ? pairingIntentError(cause.status, cause.message)
          : messageOf(cause, 'Could not create a pairing intent'),
      );
    } finally {
      setPairingBusy(false);
    }
  };

  const createAgent = async () => {
    setBusy(true);
    setError('');
    try {
      const result = await api.createAgent(agentName.trim() || 'Local agent');
      setAgents((current) => [
        ...current,
        {
          id: result.agent.id,
          name: result.agent.name,
          online: false,
          createdAt: Date.now(),
          lastSeenAt: null,
          hosts: 0,
        },
      ]);
      setAgentToken({ name: result.agent.name, token: result.token });
      setAgentName('Local agent');
      setCopied(false);
    } catch (cause) {
      setError(messageOf(cause, 'Could not create an agent'));
    } finally {
      setBusy(false);
    }
  };

  const revokeAgent = async (id: string) => {
    setBusy(true);
    setError('');
    try {
      await api.deleteAgent(id);
      setAgents((current) => current.filter((entry) => entry.id !== id));
      setRevokeAgentFor(null);
    } catch (cause) {
      setError(messageOf(cause, 'Could not revoke the agent'));
    } finally {
      setBusy(false);
    }
  };

  const copyToken = async () => {
    if (!agentToken) return;
    try {
      await desktopBridge.copyText(agentToken.token);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  useEffect(() => {
    if (!admin) return;
    let active = true;
    setLoading(true);
    void api.users()
      .then((result) => {
        if (active) setUsers(result.users);
      })
      .catch((cause: unknown) => {
        if (active) setError(messageOf(cause, 'Could not load users'));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [admin]);

  const signOut = async () => {
    setBusy(true);
    setError('');
    try {
      await api.logout();
      onSignedOut();
    } catch (cause) {
      setError(messageOf(cause, 'Could not sign out'));
      setBusy(false);
    }
  };

  const createUser = async () => {
    if (!username.trim() || !password) {
      setError('Username and password are required');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await api.createUser(username.trim(), password, role);
      setUsers((current) => [...current, result.user]);
      setUsername('');
      setPassword('');
      setRole('member');
    } catch (cause) {
      setError(messageOf(cause, 'Could not create user'));
    } finally {
      setBusy(false);
    }
  };

  const savePassword = async () => {
    if (!passwordFor || !newPassword) return;
    setBusy(true);
    setError('');
    try {
      await api.setUserPassword(passwordFor, newPassword);
      setPasswordFor(null);
      setNewPassword('');
    } catch (cause) {
      setError(messageOf(cause, 'Could not change password'));
    } finally {
      setBusy(false);
    }
  };

  const removeUser = async () => {
    if (!deleteFor) return;
    setBusy(true);
    setError('');
    try {
      await api.deleteUser(deleteFor);
      setUsers((current) => current.filter((item) => item.id !== deleteFor));
      setDeleteFor(null);
    } catch (cause) {
      setError(messageOf(cause, 'Could not delete user'));
    } finally {
      setBusy(false);
    }
  };

  const pairingView = devicePairing ? describeDevicePairingView(devicePairing) : null;

  return (
    <div className="settings-layer" role="presentation">
      <aside className="settings-drawer" role="dialog" aria-modal="true" aria-label="Settings">
        <header className="settings-head">
          <h2>Settings</h2>
          <IconButton icon={X} label="Close settings" onClick={onClose} />
        </header>

        <div className="settings-scroll">
          <section className="settings-section">
            <div className="settings-section-head">
              <Type size={13} aria-hidden="true" />
              <h3 className="settings-section-title">Preferences</h3>
            </div>
            <div className="settings-pref-row">
              <span className="settings-pref-label">Text size</span>
              <div className="segmented">
                {FONT_PRESETS.map((preset) => (
                  <button
                    type="button"
                    key={preset.value}
                    className={`segment${
                      fontPreset === preset.value ? ' segment--active' : ''
                    }`}
                    onClick={() => {
                      setFontPreset(preset.value);
                      setFontPresetState(preset.value);
                    }}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="settings-pref-row">
              <span className="settings-pref-label">Tray alerts</span>
              <span className="settings-pref-state">
                {attentionMuted ? 'Muted' : 'On'}
              </span>
              <button
                type="button"
                className={`toggle${attentionMuted ? '' : ' is-on'}`}
                aria-pressed={!attentionMuted}
                aria-label={attentionMuted ? 'Enable tray alerts' : 'Mute tray alerts'}
                title={attentionMuted ? 'Enable tray alerts' : 'Mute tray alerts'}
                onClick={() => {
                  const next = !attentionMuted;
                  saveAttentionMuted(next);
                  setAttentionMutedState(next);
                  onAttentionMutedChange(next);
                }}
              >
                <span className="toggle-knob" aria-hidden="true" />
              </button>
            </div>
          </section>

          <section className="settings-section">
            <div className="settings-section-head">
              <KeyRound size={13} aria-hidden="true" />
              <h3 className="settings-section-title">Device pairing</h3>
              <span className="settings-section-count">no grant</span>
            </div>
            {pairingView ? (
              <>
                <div className="device-pairing-list">
                  {pairingView.rows.map((row) => (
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
                {pairingView.pending ? (
                  <div className="device-pairing-pending">
                    <div className="device-pairing-code">
                      <span className="device-pairing-label">Code</span>
                      <code>{pairingView.pending.code}</code>
                    </div>
                    <span className="device-pairing-expiry">
                      {pairingView.pending.expiryLabel}
                    </span>
                  </div>
                ) : null}
                <p className="device-pairing-note">
                  Pairing metadata is not a login and grants no session, cookie, or Host
                  access.
                </p>
                {pairingView.warnings.length > 0 ? (
                  <ul className="device-pairing-warnings">
                    {pairingView.warnings.map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                ) : null}
                <div className="settings-pref-row device-pairing-actions">
                  <span className="settings-pref-label">Intent</span>
                  <button
                    type="button"
                    className="button button--small button--accent"
                    disabled={pairingBusy}
                    onClick={() => void createPairingIntent()}
                  >
                    {pairingBusy ? <Spinner size={12} /> : <KeyRound size={12} aria-hidden="true" />}
                    Create pairing intent
                  </button>
                </div>
                <FieldError>{devicePairingError}</FieldError>
              </>
            ) : devicePairingError ? (
              <div className="settings-loading">{devicePairingError}</div>
            ) : (
              <div className="settings-loading">Loading device pairing status</div>
            )}
          </section>

          <section className="settings-section">
            <div className="settings-section-head">
              <ShieldCheck size={13} aria-hidden="true" />
              <h3 className="settings-section-title">Remote entry</h3>
              <span className="settings-section-count">read-only</span>
            </div>
            {remoteEntry ? (
              <>
                <div className="remote-entry-list">
                  {describeRemoteEntryView(remoteEntry).rows.map((row) => (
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
                {remoteEntry.warnings.length > 0 ? (
                  <ul className="remote-entry-warnings">
                    {remoteEntry.warnings.map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                ) : null}
              </>
            ) : remoteEntryError ? (
              <div className="settings-loading">{remoteEntryError}</div>
            ) : (
              <div className="settings-loading">Loading remote entry status</div>
            )}
          </section>

          <section className="settings-section">
            <div className="settings-section-head">
              <Globe size={13} aria-hidden="true" />
              <h3 className="settings-section-title">Web services</h3>
            </div>
            <div className="settings-pref-row">
              <span className="settings-pref-label">Services</span>
              <button
                type="button"
                className="button button--small button--ghost settings-head-action"
                onClick={() => setServicesOpen(true)}
              >
                <Globe size={12} aria-hidden="true" />
                Open service
              </button>
            </div>
          </section>

          <section className="settings-section">
            <div className="settings-section-head">
              <FileDiff size={13} aria-hidden="true" />
              <h3 className="settings-section-title">Delegations</h3>
            </div>
            <div className="settings-pref-row">
              <span className="settings-pref-label">Execution diffs</span>
              <button
                type="button"
                className="button button--small button--ghost settings-head-action"
                onClick={() => setDelegationReviewOpen(true)}
              >
                <FileDiff size={12} aria-hidden="true" />
                Review
              </button>
            </div>
          </section>

          <ProjectWorkspaceSettings
            hosts={hosts}
            projects={logicalProjects}
            onProjectsChange={onLogicalProjectsChange}
            onNewSession={onNewSession}
          />

          <section className="settings-section">
            <div className="settings-section-head">
              <UserRound size={13} aria-hidden="true" />
              <h3 className="settings-section-title">Account</h3>
            </div>
            <div className="account-row">
              <div className="account-avatar">
                <UserRound size={16} aria-hidden="true" />
              </div>
              <div className="account-copy">
                <div className="account-name">{user.username}</div>
                <div className="account-meta">
                  <span className={`chip${admin ? ' chip--accent' : ''}`}>{user.role}</span>
                  <span className="muted">{shortId(user.id, 10)}</span>
                </div>
              </div>
              <button
                type="button"
                className="button button--small button--ghost"
                disabled={busy}
                onClick={() => void signOut()}
              >
                {busy ? <Spinner /> : <LogOut size={13} aria-hidden="true" />}
                Sign out
              </button>
            </div>
          </section>

          <section className="settings-section">
            <div className="settings-section-head">
              <Server size={13} aria-hidden="true" />
              <h3 className="settings-section-title">Hosts</h3>
              <span className="settings-section-count">{hosts.length}</span>
              <button
                type="button"
                className="button button--small button--ghost settings-head-action"
                onClick={onAddHost}
              >
                <Plus size={12} aria-hidden="true" />
                Add host
              </button>
            </div>
            {hosts.length === 0 ? (
              <div className="settings-loading">No hosts yet</div>
            ) : (
              <div className="host-list">
                {hosts.map((host) => {
                  const enabled = host.enabled !== false;
                  return (
                    <div
                      className={`host-item${enabled ? '' : ' host-item--off'}`}
                      key={host.id}
                    >
                      <StatusDot status={host.status} />
                      <div className="host-copy">
                        <div className="host-name">{host.name}</div>
                        <div className="host-meta">
                          <span className="chip">{host.kind}</span>
                          <span
                            className={`chip${
                              enabled && host.status === 'online' ? ' chip--ok' : ''
                            }`}
                          >
                            {enabled ? host.status : 'disabled'}
                          </span>
                          <span className="muted" title={host.serverVersion ?? undefined}>
                            {enabled
                              ? host.error ?? shortVersion(host.serverVersion) ?? ''
                              : 'hidden from rail'}
                          </span>
                        </div>
                      </div>
                      <button
                        type="button"
                        className={`toggle${enabled ? ' is-on' : ''}`}
                        aria-pressed={enabled}
                        aria-label={`${enabled ? 'Disable' : 'Enable'} ${host.name}`}
                        title={enabled ? 'Disable host' : 'Enable host'}
                        disabled={busy}
                        onClick={() => void toggleHost(host)}
                      >
                        <span className="toggle-knob" aria-hidden="true" />
                      </button>
                      <IconButton
                        icon={Pencil}
                        label={`Edit ${host.name}`}
                        onClick={() => onEditHost(host)}
                      />
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section className="settings-section">
            <div className="settings-section-head">
              <Bot size={13} aria-hidden="true" />
              <h3 className="settings-section-title">Agents</h3>
              <span className="settings-section-count">{agents.length}</span>
            </div>
            {agents.length === 0 ? (
              <div className="settings-loading">No agents paired</div>
            ) : (
              <div className="host-list">
                {agents.map((agent) => (
                  <div className="host-item" key={agent.id}>
                    <StatusDot status={agent.online ? 'online' : 'offline'} />
                    <div className="host-copy">
                      <div className="host-name">{agent.name}</div>
                      <div className="host-meta">
                        <span className="chip">{agent.hosts} hosts</span>
                        <span className={`chip${agent.online ? ' chip--ok' : ''}`}>
                          {agent.online ? 'online' : 'offline'}
                        </span>
                        {agent.lastSeenAt ? (
                          <span className="muted">{formatRelative(agent.lastSeenAt)}</span>
                        ) : null}
                      </div>
                    </div>
                    <IconButton
                      icon={Trash2}
                      label={`Revoke ${agent.name}`}
                      variant="danger"
                      onClick={() => setRevokeAgentFor(agent.id)}
                    />
                  </div>
                ))}
              </div>
            )}
            {revokeAgentFor ? (
              <div className="confirm-bar">
                <span>Revoke this agent? Its hosts will disappear.</span>
                <button
                  type="button"
                  className="button button--small"
                  onClick={() => setRevokeAgentFor(null)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="button button--small button--danger"
                  disabled={busy}
                  onClick={() => void revokeAgent(revokeAgentFor)}
                >
                  Revoke
                </button>
              </div>
            ) : null}
            <div className="create-agent">
              <input
                value={agentName}
                placeholder="Agent name"
                aria-label="Agent name"
                onChange={(event) => setAgentName(event.target.value)}
              />
              <button
                type="button"
                className="button button--small button--accent"
                disabled={busy}
                onClick={() => void createAgent()}
              >
                <Plus size={12} aria-hidden="true" />
                Create token
              </button>
            </div>
            {agentToken ? (
              <div className="agent-token">
                <div className="agent-token-head">
                  <span>{agentToken.name}</span>
                  <button
                    type="button"
                    className="button button--small"
                    onClick={() => void copyToken()}
                  >
                    <Copy size={12} aria-hidden="true" />
                    {copied ? 'Copied' : 'Copy'}
                  </button>
                </div>
                <code className="agent-token-value">{agentToken.token}</code>
              </div>
            ) : null}
          </section>

          {admin ? (
            <section className="settings-section">
              <div className="settings-section-head">
                <Users size={13} aria-hidden="true" />
                <h3 className="settings-section-title">Users</h3>
                <span className="settings-section-count">{users.length}</span>
              </div>
              {loading ? (
                <div className="settings-loading">Loading users</div>
              ) : (
                <div className="user-list">
                  {users.map((member) => (
                    <div className="user-row" key={member.id}>
                      <span className="user-name">{member.username}</span>
                      <span className={`chip${member.role === 'admin' ? ' chip--accent' : ''}`}>
                        {member.role}
                      </span>
                      {member.createdAt ? (
                        <span className="user-created">{formatRelative(member.createdAt)}</span>
                      ) : null}
                      <div className="user-actions">
                        <IconButton
                          icon={KeyRound}
                          label={`Change password for ${member.username}`}
                          onClick={() => {
                            setPasswordFor(member.id);
                            setNewPassword('');
                            setDeleteFor(null);
                          }}
                        />
                        <IconButton
                          icon={Trash2}
                          label={`Delete ${member.username}`}
                          variant="danger"
                          onClick={() => {
                            setDeleteFor(member.id);
                            setPasswordFor(null);
                          }}
                        />
                      </div>
                      {passwordFor === member.id ? (
                        <div className="user-inline-form">
                          <input
                            type="password"
                            value={newPassword}
                            placeholder="New password"
                            aria-label={`New password for ${member.username}`}
                            onChange={(event) => setNewPassword(event.target.value)}
                          />
                          <button
                            type="button"
                            className="button button--small"
                            onClick={() => setPasswordFor(null)}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            className="button button--small button--accent"
                            disabled={busy || !newPassword}
                            onClick={() => void savePassword()}
                          >
                            Save
                          </button>
                        </div>
                      ) : null}
                      {deleteFor === member.id ? (
                        <div className="user-inline-form">
                          <span>Delete {member.username}?</span>
                          <button
                            type="button"
                            className="button button--small"
                            onClick={() => setDeleteFor(null)}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            className="button button--small button--danger"
                            disabled={busy}
                            onClick={() => void removeUser()}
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
                  value={username}
                  placeholder="Username"
                  aria-label="New username"
                  onChange={(event) => setUsername(event.target.value)}
                />
                <input
                  type="password"
                  value={password}
                  placeholder="Password"
                  aria-label="New password"
                  onChange={(event) => setPassword(event.target.value)}
                />
                <select
                  value={role}
                  aria-label="New user role"
                  onChange={(event) => setRole(event.target.value)}
                >
                  <option value="member">member</option>
                  <option value="admin">admin</option>
                </select>
                <button
                  type="button"
                  className="button button--small button--accent"
                  disabled={busy || !username.trim() || !password}
                  onClick={() => void createUser()}
                >
                  <Plus size={13} aria-hidden="true" />
                  Add user
                </button>
              </div>
            </section>
          ) : null}

          <FieldError>{error}</FieldError>
        </div>
      </aside>
      {servicesOpen ? (
        <ServicesDialog
          hosts={hosts}
          initialHostId={hosts.find((host) => host.enabled !== false)?.id ?? null}
          onClose={() => setServicesOpen(false)}
        />
      ) : null}
      {delegationReviewOpen ? (
        <DelegationReviewDialog
          hosts={hosts}
          onClose={() => setDelegationReviewOpen(false)}
        />
      ) : null}
    </div>
  );
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
