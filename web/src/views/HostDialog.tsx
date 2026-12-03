import { useEffect, useRef, useState } from 'react';
import '../i18n/dialogCatalogs';
import {
  FileDown,
  Gauge,
  HardDrive,
  MemoryStick,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import {
  api,
  ApiError,
  type CodexSshTransport,
  type Host,
  type HostConfigFieldClass,
  type HostConfigInventory,
  type HostConfigInventoryProviderProbe,
  type HostConfigPathReference,
  type HostInput,
  type HostKind,
  type HostTelemetry,
  type ProbeResult,
  type ProviderProbeErrorKind,
  type SshConfigImportResult,
  type SshConfigSkipped,
} from '../lib/api';
import { formatRelative, formatTelemetryExpiry } from '../lib/format';
import {
  buildHostFormInput,
  CODEX_SSH_TRANSPORT_OPTIONS,
  normalizeCodexSshTransport,
} from '../lib/hostForm';
import {
  defaultSshImportSelection,
  importableSshCandidates,
  selectedSshHostInputs,
  toggleSshImportSelection,
} from '../lib/sshConfigImport';
import { FieldError, IconButton, Spinner, StatusDot } from '../components/ui';
import { useT } from '../i18n/store';
import '../i18n/settingsCatalogs';
import type { MessageKey } from '../i18n/types';

const KINDS: { kind: HostKind; title: MessageKey; hint: MessageKey }[] = [
  { kind: 'local', title: 'dialog.host.local', hint: 'dialog.host.localHint' },
  { kind: 'ssh', title: 'dialog.host.ssh', hint: 'dialog.host.sshHint' },
  { kind: 'ws', title: 'dialog.host.ws', hint: 'dialog.host.wsHint' },
];

const TELEMETRY_LABELS: Record<HostTelemetry['status'], MessageKey> = {
  fresh: 'dialog.host.telemetryFresh',
  stale: 'dialog.host.telemetryStale',
  offline: 'dialog.host.telemetryOffline',
  unsupported: 'dialog.host.telemetryUnsupported',
  error: 'dialog.host.telemetryError',
};

const PROBE_KIND_LABELS: Record<NonNullable<ProbeResult['kind']>, MessageKey> = {
  disabled: 'dialog.host.probeKindDisabled',
  'auth-required': 'dialog.host.probeKindLoginRequired',
  'host-key': 'dialog.host.probeKindHostKey',
  unreachable: 'dialog.host.probeKindUnreachable',
  timeout: 'dialog.host.probeKindTimeout',
  'cli-missing': 'dialog.host.probeKindCliMissing',
  'protocol-error': 'dialog.host.probeKindProtocolError',
  internal: 'dialog.host.probeKindInternal',
};

const PROVIDER_PROBE_KIND_LABELS: Record<ProviderProbeErrorKind, MessageKey> = {
  'cli-missing': 'dialog.host.probeKindCliMissing',
  'not-configured': 'dialog.host.probeKindNotConfigured',
  'unsupported-host': 'dialog.host.probeKindUnsupportedHost',
  timeout: 'dialog.host.probeKindTimeout',
  transport: 'dialog.host.probeKindTransport',
  unreachable: 'dialog.host.probeKindUnreachable',
  'auth-required': 'dialog.host.probeKindLoginRequired',
  'host-key': 'dialog.host.probeKindHostKey',
  internal: 'dialog.host.probeKindInternal',
  failed: 'dialog.host.probeKindFailed',
};

const PROVIDER_PROBE_DETAILS: Record<ProviderProbeErrorKind, MessageKey> = {
  'cli-missing': 'dialog.host.providerProbeDetailCliMissing',
  'not-configured': 'dialog.host.providerProbeDetailNotConfigured',
  'unsupported-host': 'dialog.host.providerProbeDetailUnsupportedHost',
  timeout: 'dialog.host.providerProbeDetailTimeout',
  transport: 'dialog.host.providerProbeDetailTransport',
  unreachable: 'dialog.host.providerProbeDetailUnreachable',
  'auth-required': 'dialog.host.providerProbeDetailAuthRequired',
  'host-key': 'dialog.host.providerProbeDetailHostKey',
  internal: 'dialog.host.providerProbeDetailInternal',
  failed: 'dialog.host.providerProbeDetailFailed',
};

const INVENTORY_GROUPS: { class: HostConfigFieldClass; label: MessageKey }[] = [
  { class: 'syncable', label: 'dialog.host.syncable' },
  { class: 'reference', label: 'dialog.host.references' },
  { class: 'local-only', label: 'dialog.host.localOnly' },
  { class: 'authorization', label: 'dialog.host.authorization' },
];

const PATH_STATE_LABELS: Record<HostConfigPathReference['state'], MessageKey> = {
  unset: 'dialog.host.pathStateUnset',
  not_checked: 'dialog.host.pathStateNotChecked',
  resolves: 'dialog.host.pathStateResolves',
  missing: 'dialog.host.pathStateMissing',
  unsupported: 'dialog.host.pathStateUnsupported',
  disabled: 'dialog.host.pathStateDisabled',
  timeout: 'dialog.host.pathStateTimeout',
  error: 'dialog.host.pathStateError',
  invalid: 'dialog.host.pathStateInvalid',
};

const AVAILABILITY_LABELS: Record<
  NonNullable<HostConfigInventoryProviderProbe['availability']>,
  MessageKey
> = {
  available: 'dialog.host.availabilityAvailable',
  missing: 'dialog.host.availabilityMissing',
  unsupported: 'dialog.host.availabilityUnsupported',
  unknown: 'dialog.host.availabilityUnknown',
};

export function HostDialog({
  host,
  initialImportOpen = false,
  onClose,
  onSaved,
  onDeleted,
}: {
  host: Host | null;
  initialImportOpen?: boolean;
  onClose: () => void;
  onSaved: (host: Host) => void;
  onDeleted: (id: string) => void;
}) {
  const { t } = useT();
  const [name, setName] = useState(host?.name ?? '');
  const [kind, setKind] = useState<HostKind>(host?.kind ?? 'local');
  const [enabled, setEnabled] = useState(host?.enabled !== false);
  const [sshTarget, setSshTarget] = useState(host?.sshTarget ?? '');
  const [sshPort, setSshPort] = useState(host?.sshPort ? String(host.sshPort) : '');
  const [sshKeyPath, setSshKeyPath] = useState(host?.sshKeyPath ?? '');
  const [sshKnownHostsPath, setSshKnownHostsPath] = useState(host?.sshKnownHostsPath ?? '');
  const [codexSshTransport, setCodexSshTransport] = useState<CodexSshTransport>(
    normalizeCodexSshTransport(host?.codexSshTransport),
  );
  const [wsUrl, setWsUrl] = useState(host?.wsUrl ?? '');
  const [codexHome, setCodexHome] = useState(host?.codexHome ?? '');
  const [codexBin, setCodexBin] = useState(host?.codexBin ?? '');
  const [claudeBin, setClaudeBin] = useState(host?.claudeBin ?? '');
  const [agyBin, setAgyBin] = useState(host?.agyBin ?? '');
  const [claudeHome, setClaudeHome] = useState(host?.claudeHome ?? '');
  const [proxySocket, setProxySocket] = useState(host?.proxySocket ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [probe, setProbe] = useState<ProbeResult | null>(null);
  const [telemetry, setTelemetry] = useState<HostTelemetry | null>(null);
  const [inventory, setInventory] = useState<HostConfigInventory | null>(null);
  const [savedHost, setSavedHost] = useState<Host | null>(host);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const telemetryRequestRef = useRef(0);
  const [sshImportOpen, setSshImportOpen] = useState(initialImportOpen);
  const [sshConfig, setSshConfig] = useState<SshConfigImportResult | null>(null);
  const [sshConfigError, setSshConfigError] = useState('');
  const [sshConfigBusy, setSshConfigBusy] = useState(false);
  const [sshSelectedAliases, setSshSelectedAliases] = useState<string[]>([]);

  const buildInput = (): HostInput | null => {
    const result = buildHostFormInput({
      name,
      kind,
      enabled,
      sshTarget,
      sshPort,
      sshKeyPath,
      sshKnownHostsPath,
      codexSshTransport,
      wsUrl,
      codexHome,
      codexBin,
      claudeBin,
      agyBin,
      claudeHome,
      proxySocket,
    });
    if (result.error) setError(result.error);
    return result.input;
  };

  const save = async () => {
    if (busy) return;
    setError('');
    const input = buildInput();
    if (!input) return;
    setBusy(true);
    try {
      const result = savedHost
        ? await api.updateHost(savedHost.id, input)
        : await api.createHost(input);
      setSavedHost(result.host);
      // A new Host id triggers the effect below; an edit keeps the same id.
      if (savedHost) void readInventory(result.host.id);
      onSaved(result.host);
    } catch (cause) {
      setError(messageOf(cause, t('dialog.host.error.save')));
    } finally {
      setBusy(false);
    }
  };

  const readInventory = async (id: string) => {
    try {
      setInventory(await api.hostConfigInventory(id));
    } catch {
      setInventory(null);
    }
  };

  const runProbe = async () => {
    if (!savedHost || busy) return;
    if (savedHost.enabled === false) {
      setProbe({
        ok: false,
        disabled: true,
        detail: t('dialog.host.hostDisabled'),
        code: 'conflict',
        kind: 'disabled',
      });
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await api.probeHost(savedHost.id);
      setProbe(result);
      if (savedHost) {
        const updated: Host = {
          ...savedHost,
          status: result.ok
            ? 'online'
            : result.kind === 'auth-required' || result.kind === 'host-key'
              ? 'auth-required'
              : 'offline',
          serverVersion: result.codexVersion ?? savedHost.serverVersion,
          lastSeenAt: result.ok ? Date.now() : savedHost.lastSeenAt,
          error: result.ok ? null : result.detail,
          errorKind: result.ok ? null : result.kind,
          lastErrorAt: result.ok
            ? savedHost.lastErrorAt
            : result.lastErrorAt ?? Date.now(),
        };
        setSavedHost(updated);
        onSaved(updated);
      }
    } catch (cause) {
      setError(messageOf(cause, t('dialog.host.error.probe')));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!savedHost || busy) return;
    setBusy(true);
    setError('');
    try {
      await api.deleteHost(savedHost.id);
      onDeleted(savedHost.id);
      onClose();
    } catch (cause) {
      setError(messageOf(cause, t('dialog.host.error.delete')));
    } finally {
      setBusy(false);
    }
  };

  const loadSshConfig = async () => {
    if (sshConfigBusy) return;
    setSshConfigBusy(true);
    setSshConfigError('');
    try {
      const result = await api.sshConfigHosts();
      setSshConfig(result);
      setSshSelectedAliases(defaultSshImportSelection(result.candidates));
    } catch (cause) {
      setSshConfig(null);
      setSshSelectedAliases([]);
      setSshConfigError(messageOf(cause, t('dialog.host.error.readSsh')));
    } finally {
      setSshConfigBusy(false);
    }
  };

  const openSshImport = () => {
    setKind('ssh');
    setSshImportOpen(true);
    void loadSshConfig();
  };

  const importSelectedSshHosts = async () => {
    if (!sshConfig || sshConfigBusy) return;
    const inputs = selectedSshHostInputs(sshConfig.candidates, sshSelectedAliases);
    if (inputs.length === 0) return;
    setSshConfigBusy(true);
    setSshConfigError('');
    let created = 0;
    try {
      for (const input of inputs) {
        const result = await api.createHost(input);
        created += 1;
        onSaved(result.host);
      }
    } catch (cause) {
      setSshConfigError(
        t('dialog.host.error.importSsh', {
          created,
          total: inputs.length,
        }),
      );
    } finally {
      setSshConfigBusy(false);
    }
    if (created > 0) {
      const importedNames = new Set(inputs.slice(0, created).map((input) => input.name));
      setSshSelectedAliases((current) =>
        current.filter((alias) => !importedNames.has(alias)),
      );
    }
    if (created === inputs.length) onClose();
  };

  const readTelemetry = async ({ interactive = true } = {}) => {
    if (!savedHost || (interactive && busy)) return;
    const requestId = ++telemetryRequestRef.current;
    if (interactive) {
      setBusy(true);
      setError('');
    }
    try {
      const result = await api.hostTelemetry(savedHost.id);
      if (requestId === telemetryRequestRef.current) {
        setTelemetry(result.telemetry);
      }
    } catch (cause) {
      if (requestId === telemetryRequestRef.current) {
        setError(messageOf(cause, t('dialog.host.error.telemetry')));
      }
    } finally {
      if (interactive) setBusy(false);
    }
  };

  useEffect(() => {
    if (!telemetry || !savedHost || savedHost.enabled === false) return undefined;
    const interval = window.setInterval(() => {
      void readTelemetry({ interactive: false });
    }, 15_000);
    return () => {
      window.clearInterval(interval);
      telemetryRequestRef.current += 1;
    };
  }, [savedHost?.id, savedHost?.enabled, telemetry]);

  useEffect(() => {
    if (!savedHost) {
      setInventory(null);
      return;
    }
    void readInventory(savedHost.id);
  }, [savedHost?.id]);

  useEffect(() => {
    if (!initialImportOpen) return;
    setKind('ssh');
    void loadSshConfig();
  }, [initialImportOpen]);

  const sshImportable = sshConfig ? importableSshCandidates(sshConfig.candidates) : [];
  const sshSelectedCount = sshImportable.filter((candidate) =>
    sshSelectedAliases.includes(candidate.alias),
  ).length;

  return (
    <div className="dialog-layer" role="presentation">
      <div className="dialog" role="dialog" aria-modal="true" aria-labelledby="host-dialog-title">
        <header className="dialog-head">
          <h2 id="host-dialog-title">
            {savedHost ? t('dialog.host.edit') : t('dialog.host.add')}
          </h2>
          <div className="dialog-head-meta">
            {savedHost ? (
              <>
                <StatusDot status={savedHost.status} />
                {savedHost.serverVersion ? (
                  <span className="meta-chip">{savedHost.serverVersion}</span>
                ) : null}
                {savedHost.lastSeenAt ? (
                  <span className="muted">{formatRelative(savedHost.lastSeenAt)}</span>
                ) : null}
              </>
            ) : null}
          </div>
          <IconButton icon={X} label={t('dialog.host.close')} onClick={onClose} />
        </header>

        <div className="dialog-body">
          <div className="form-row">
            <label className="field-label" htmlFor="host-name">
              {t('dialog.host.name')}
            </label>
            <input
              id="host-name"
              value={name}
              autoFocus
              placeholder="Desktop, tencent, dev..."
              onChange={(event) => setName(event.target.value)}
            />
          </div>

          <div className="form-row">
            <span className="field-label">{t('dialog.host.connection')}</span>
            <div className="segmented" role="group" aria-label={t('dialog.host.connectionKind')}>
              {KINDS.map((option) => (
                <button
                  type="button"
                  className={`segment${kind === option.kind ? ' segment--active' : ''}`}
                  key={option.kind}
                  title={t(option.hint)}
                  onClick={() => setKind(option.kind)}
                >
                  {t(option.title)}
                </button>
              ))}
            </div>
            <span className="field-hint">
              {t(KINDS.find((item) => item.kind === kind)?.hint ?? 'dialog.host.localHint')}
            </span>
          </div>

          <div className="ssh-import-entry">
            <button
              type="button"
              className="button button--small button--ghost"
              onClick={openSshImport}
            >
              <FileDown size={12} aria-hidden="true" />
              {t('dialog.host.importSsh')}
            </button>
            <span className="field-hint">
              {t('dialog.host.importSshHint')}
            </span>
          </div>

          {sshImportOpen ? (
            <div className="ssh-import-panel">
              <div className="ssh-import-head">
                <FileDown size={13} aria-hidden="true" />
                <span className="ssh-import-title">{t('dialog.host.sshConfigHosts')}</span>
                {sshConfig ? (
                  <span className="meta-chip">{sshConfig.source}</span>
                ) : null}
                <IconButton
                  icon={RefreshCw}
                  label={t('dialog.host.reloadSsh')}
                  disabled={sshConfigBusy}
                  onClick={() => void loadSshConfig()}
                />
                <IconButton
                  icon={X}
                  label={t('dialog.host.closeSsh')}
                  onClick={() => setSshImportOpen(false)}
                />
              </div>

              {sshConfigBusy && !sshConfig ? (
                <div className="settings-loading">
                  <Spinner size={12} /> {t('dialog.host.readingSsh')}
                </div>
              ) : null}
              <FieldError>{sshConfigError}</FieldError>

              {sshConfig ? (
                <>
                  {sshImportable.length === 0 ? (
                    <div className="settings-note">
                      {t('dialog.host.noImportable')}
                    </div>
                  ) : (
                    <div className="ssh-import-list">
                      {sshImportable.map((candidate) => (
                        <label className="ssh-import-row" key={candidate.alias}>
                          <input
                            type="checkbox"
                            checked={sshSelectedAliases.includes(candidate.alias)}
                            aria-label={t('dialog.host.importAlias', {
                              name: candidate.alias,
                            })}
                            onChange={() =>
                              setSshSelectedAliases((current) =>
                                toggleSshImportSelection(current, candidate.alias),
                              )
                            }
                          />
                          <span className="ssh-import-copy">
                            <span className="ssh-import-alias">{candidate.alias}</span>
                            <span className="ssh-import-target">{candidate.target}</span>
                            <span className="host-meta">
                              {candidate.user ? (
                                <span className="chip">
                                  {t('dialog.host.user', { name: candidate.user })}
                                </span>
                              ) : null}
                              {candidate.port ? (
                                <span className="chip">
                                  {t('dialog.host.port', { port: candidate.port })}
                                </span>
                              ) : null}
                              {candidate.identityFile ? (
                                <span className="muted" title={candidate.identityFile}>
                                  {t('dialog.host.key', { path: candidate.identityFile })}
                                </span>
                              ) : null}
                              {candidate.aliases.length > 1 ? (
                                <span className="chip">
                                  {t('dialog.host.aliases', {
                                    count: candidate.aliases.length,
                                  })}
                                </span>
                              ) : null}
                            </span>
                          </span>
                        </label>
                      ))}
                    </div>
                  )}

                  {sshConfig.skipped.length > 0 ? (
                    <div className="ssh-import-skips">
                      {sshConfig.skipped.map((skip, index) => (
                        <div className="ssh-import-skip" key={`${skip.reason}:${index}`}>
                          <span className="chip chip--warn">{t(sshSkipLabel(skip))}</span>
                          <span className="muted" title={skip.detail}>
                            {skip.aliases.join(', ')}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : null}

                  <div className="ssh-import-actions">
                    <span className="muted">
                      {t('dialog.host.selectedCount', {
                        selected: sshSelectedCount,
                        total: sshImportable.length,
                      })}
                    </span>
                    <button
                      type="button"
                      className="button button--small button--accent"
                      disabled={sshConfigBusy || sshSelectedCount === 0}
                      onClick={() => void importSelectedSshHosts()}
                    >
                      {sshConfigBusy ? <Spinner size={12} /> : null}
                      {sshSelectedCount === 1
                        ? t('dialog.host.importHost')
                        : t('dialog.host.importHosts', { count: sshSelectedCount })}
                    </button>
                  </div>
                </>
              ) : null}
            </div>
          ) : null}

          <div className="form-row">
            <span className="field-label">{t('dialog.host.enabled')}</span>
            <div className="host-enabled-control">
              <button
                type="button"
                className={`toggle${enabled ? ' is-on' : ''}`}
                aria-pressed={enabled}
                aria-label={
                  enabled
                    ? t('common.action.disableHostNamed', {
                        name: savedHost?.name || name || t('common.label.host'),
                      })
                    : t('common.action.enableHostNamed', {
                        name: savedHost?.name || name || t('common.label.host'),
                      })
                }
                title={
                  enabled ? t('dialog.host.disableOnSave') : t('dialog.host.enableOnSave')
                }
                onClick={() => setEnabled((current) => !current)}
              >
                <span className="toggle-knob" aria-hidden="true" />
              </button>
              <span className="host-enabled-state">
                {enabled ? t('dialog.host.enabled') : t('dialog.host.disabled')}
              </span>
            </div>
          </div>

          {kind === 'ssh' ? (
            <>
              <div className="form-row">
                <label className="field-label" htmlFor="ssh-target">
                  {t('dialog.host.sshTarget')}
                </label>
                <input
                  id="ssh-target"
                  value={sshTarget}
                  placeholder="tencent or ubuntu@1.2.3.4"
                  onChange={(event) => setSshTarget(event.target.value)}
                />
              </div>
              <div className="form-grid">
                <div className="form-row">
                  <label className="field-label" htmlFor="ssh-port">
                    {t('dialog.host.portLabel')}
                  </label>
                  <input
                    id="ssh-port"
                    type="number"
                    min={1}
                    max={65535}
                    value={sshPort}
                    placeholder={t('dialog.host.fromSshConfig')}
                    onChange={(event) => setSshPort(event.target.value)}
                  />
                </div>
                <div className="form-row">
                  <label className="field-label" htmlFor="ssh-key">
                    {t('dialog.host.keyPath')}
                  </label>
                  <input
                    id="ssh-key"
                    value={sshKeyPath}
                    placeholder={t('dialog.host.serverSidePath')}
                    onChange={(event) => setSshKeyPath(event.target.value)}
                  />
                </div>
              </div>
              <div className="form-grid">
                <div className="form-row">
                  <label className="field-label" htmlFor="ssh-known-hosts">
                    {t('dialog.host.knownHosts')}
                  </label>
                  <input
                    id="ssh-known-hosts"
                    value={sshKnownHostsPath}
                    placeholder={t('dialog.host.optionalPath')}
                    onChange={(event) => setSshKnownHostsPath(event.target.value)}
                  />
                </div>
                <div className="form-row">
                  <label className="field-label" htmlFor="codex-ssh-transport">
                    {t('dialog.host.codexTransport')}
                  </label>
                  <select
                    id="codex-ssh-transport"
                    value={codexSshTransport}
                    onChange={(event) =>
                      setCodexSshTransport(normalizeCodexSshTransport(event.target.value))
                    }
                  >
                    {CODEX_SSH_TRANSPORT_OPTIONS.map((option) => (
                      <option value={option.value} key={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  <span className="field-hint host-transport-hint">
                    {
                      CODEX_SSH_TRANSPORT_OPTIONS.find(
                        (option) => option.value === codexSshTransport,
                      )?.hint
                    }
                  </span>
                </div>
              </div>
            </>
          ) : null}

          {kind === 'ws' ? (
            <div className="form-row">
              <label className="field-label" htmlFor="ws-url">
                {t('dialog.host.wsUrl')}
              </label>
              <input
                id="ws-url"
                value={wsUrl}
                placeholder="ws://127.0.0.1:8811"
                onChange={(event) => setWsUrl(event.target.value)}
              />
            </div>
          ) : null}

          <div className="form-grid">
            <div className="form-row">
              <label className="field-label" htmlFor="codex-home">
                {t('dialog.host.codexHome')}
              </label>
              <input
                id="codex-home"
                value={codexHome}
                placeholder={t('dialog.host.optional')}
                onChange={(event) => setCodexHome(event.target.value)}
              />
            </div>
            <div className="form-row">
              <label className="field-label" htmlFor="codex-bin">
                {t('dialog.host.codexBinary')}
              </label>
              <input
                id="codex-bin"
                value={codexBin}
                placeholder={t('dialog.host.optional')}
                onChange={(event) => setCodexBin(event.target.value)}
              />
            </div>
          </div>

          {kind === 'local' || kind === 'ssh' ? (
            <>
              <div className="form-row">
                <label className="field-label" htmlFor="claude-bin">
                  {t('dialog.host.claudeBinary')}
                </label>
                <input
                  id="claude-bin"
                  value={claudeBin}
                  placeholder="claude"
                  onChange={(event) => setClaudeBin(event.target.value)}
                />
              </div>
              <div className="form-row">
                <label className="field-label" htmlFor="agy-bin">
                  {t('dialog.host.agyBinary')}
                </label>
                <input
                  id="agy-bin"
                  value={agyBin}
                  placeholder="agy"
                  onChange={(event) => setAgyBin(event.target.value)}
                />
              </div>
            </>
          ) : null}

          <div className="form-row">
            <label className="field-label" htmlFor="claude-home">
              {t('dialog.host.claudeHome')}
            </label>
            <input
              id="claude-home"
              value={claudeHome}
              placeholder="~/.claude"
              onChange={(event) => setClaudeHome(event.target.value)}
            />
          </div>

          <div className="form-row">
            <label className="field-label" htmlFor="proxy-socket">
              {t('dialog.host.proxySocket')}
            </label>
            <input
              id="proxy-socket"
              value={proxySocket}
              placeholder={t('dialog.host.optional')}
              onChange={(event) => setProxySocket(event.target.value)}
            />
          </div>

          {probe ? (
            <div className={`probe-badge probe-badge--${probe.ok ? 'ok' : 'bad'}`}>
              <span className="probe-state">
                {probe.disabled
                  ? t('dialog.host.disabled')
                  : probe.ok
                    ? t('dialog.host.reachable')
                    : t('dialog.host.unreachable')}
              </span>
              <span className="probe-detail">{probe.detail}</span>
              {probe.kind && !probe.disabled ? (
                <span className="meta-chip">{t(PROBE_KIND_LABELS[probe.kind])}</span>
              ) : null}
              {probe.codexVersion && probe.codexVersion !== probe.detail ? (
                <span className="meta-chip">{probe.codexVersion}</span>
              ) : null}
              {probe.latencyMs !== undefined ? (
                <span className="probe-latency">{probe.latencyMs} ms</span>
              ) : null}
            </div>
          ) : null}

          {inventory ? (
            <div className="config-inventory">
              <div className="telemetry-head">
                <span className="telemetry-title">{t('dialog.host.configInventory')}</span>
                <span className="telemetry-status">
                  {t('dialog.host.rev', { value: inventory.configRevision })}
                </span>
              </div>
              <div className="config-inventory-groups">
                {INVENTORY_GROUPS.map((group) => {
                  const fields = inventory.fields.filter((field) => field.class === group.class);
                  if (fields.length === 0) return null;
                  return (
                    <div className="config-inventory-row" key={group.class}>
                      <span className="config-inventory-label">
                        {t(group.label)}
                      </span>
                      <div className="config-inventory-fields">
                        {fields.map((field) => (
                          <span
                            className={`config-inventory-field${field.present ? '' : ' is-unset'}`}
                            title={
                              field.present
                                ? field.kind
                                : t('dialog.host.notConfigured', { kind: field.kind })
                            }
                            key={field.field}
                          >
                            {field.field}
                          </span>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
              {inventory.pathReferences.some((reference) => reference.state !== 'unset') ? (
                <div className="config-inventory-row">
                  <span className="config-inventory-label">{t('dialog.host.pathReferences')}</span>
                  <div className="config-inventory-fields">
                    {inventory.pathReferences
                      .filter((reference) => reference.state !== 'unset')
                      .map((reference) => (
                        <span
                          className={`config-inventory-field${
                            reference.state === 'missing' || reference.state === 'error'
                              ? ' is-bad'
                              : reference.state === 'resolves'
                                ? ' is-ok'
                                : ''
                          }`}
                          title={`${t('dialog.host.pathReferenceTitle', {
                            scope: reference.scope,
                            state: t(PATH_STATE_LABELS[reference.state]),
                          })}${reference.kind ? ` (${reference.kind})` : ''}`}
                          key={reference.field}
                        >
                          {reference.field}: {t(PATH_STATE_LABELS[reference.state])}
                        </span>
                      ))}
                  </div>
                </div>
              ) : null}
              <div className="config-inventory-row">
                <span className="config-inventory-label">{t('dialog.host.cachedProbes')}</span>
                <div className="config-inventory-fields">
                  {inventory.providerProbes.some((entry) => entry.cached) ? (
                    inventory.providerProbes
                      .filter((entry) => entry.cached)
                      .map((entry) => (
                        <span
                          className={`config-inventory-field${
                            entry.availability === 'available' ? ' is-ok' : ''
                          }`}
                          title={
                            entry.errorKind
                              ? t(PROVIDER_PROBE_DETAILS[entry.errorKind])
                              : entry.error ??
                                t('dialog.host.probeCached', { provider: entry.provider })
                          }
                          key={entry.provider}
                        >
                          {entry.provider}:{' '}
                          {t(
                            entry.availability
                              ? AVAILABILITY_LABELS[entry.availability]
                              : 'dialog.host.availabilityUnknown',
                          )}
                          {entry.version ? ` ${entry.version}` : ''}
                          {entry.errorKind
                            ? ` · ${t(PROVIDER_PROBE_KIND_LABELS[entry.errorKind])}`
                            : ''}
                        </span>
                      ))
                  ) : (
                    <span className="config-inventory-field is-unset">
                      {t('dialog.host.noneYet')}
                    </span>
                  )}
                </div>
              </div>
              {inventory.unknownFields.length > 0 ? (
                <div className="config-inventory-row">
                  <span className="config-inventory-label">{t('dialog.host.unrecognized')}</span>
                  <div className="config-inventory-fields">
                    {inventory.unknownFields.map((field) => (
                      <span
                        className="config-inventory-field is-bad"
                        title={t('dialog.host.unknownStoredField')}
                        key={field.field}
                      >
                        {field.field} ({field.valueType})
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {telemetry ? (
            <div className={`telemetry-panel telemetry-panel--${telemetry.status}`}>
              <div className="telemetry-head">
                <span className="telemetry-title">{t('dialog.host.resources')}</span>
                <span className={`telemetry-status telemetry-status--${telemetry.status}`}>
                  {t(TELEMETRY_LABELS[telemetry.status])}
                </span>
              </div>
              <div className="telemetry-meta">
                {telemetry.sampledAt ? (
                  <span className="muted">
                    {t('dialog.host.sampled', {
                      value: formatRelative(telemetry.sampledAt),
                    })}
                  </span>
                ) : null}
                {formatTelemetryExpiry(telemetry.expiresAt) ? (
                  <span className="muted">{formatTelemetryExpiry(telemetry.expiresAt)}</span>
                ) : null}
              </div>
              {telemetry.error ? <div className="field-error">{telemetry.error}</div> : null}
              {telemetry.memory || telemetry.disk || telemetry.cpuPercent !== null ? (
                <div className="telemetry-grid">
                  {telemetry.cpuPercent !== null ? (
                    <div className="telemetry-metric">
                      <Gauge size={13} aria-hidden="true" />
                      <span>CPU</span>
                      <strong>{telemetry.cpuPercent}%</strong>
                    </div>
                  ) : null}
                  {telemetry.memory ? (
                    <div className="telemetry-metric">
                      <MemoryStick size={13} aria-hidden="true" />
                      <span>{t('settings.hosts.metricMemory')}</span>
                      <strong>{telemetry.memory.percent}%</strong>
                      <small>{formatBytes(telemetry.memory.usedBytes)} / {formatBytes(telemetry.memory.totalBytes)}</small>
                    </div>
                  ) : null}
                  {telemetry.disk ? (
                    <div className="telemetry-metric">
                      <HardDrive size={13} aria-hidden="true" />
                      <span>{t('settings.hosts.metricDisk')}</span>
                      <strong>{telemetry.disk.percent}%</strong>
                      <small>{formatBytes(telemetry.disk.usedBytes)} / {formatBytes(telemetry.disk.totalBytes)}</small>
                    </div>
                  ) : null}
                </div>
              ) : null}
              {telemetry.gpu === null ? (
                <span className="field-hint">{t('dialog.host.gpuUnavailable')}</span>
              ) : null}
            </div>
          ) : null}

          {savedHost?.error ? <div className="field-error">{savedHost.error}</div> : null}
          <FieldError>{error}</FieldError>

          {confirmDelete ? (
            <div className="confirm-bar">
              <span>
                {t('dialog.host.deleteConfirm', {
                  name: savedHost?.name ?? t('common.label.host'),
                })}
              </span>
              <button
                type="button"
                className="button button--small"
                onClick={() => setConfirmDelete(false)}
              >
                {t('common.action.cancel')}
              </button>
              <button
                type="button"
                className="button button--small button--danger"
                disabled={busy}
                onClick={() => void remove()}
              >
                {t('common.action.delete')}
              </button>
            </div>
          ) : null}
        </div>

        <footer className="dialog-foot">
          {savedHost ? (
            <button
              type="button"
              className="button button--small button--ghost"
              disabled={busy}
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 size={13} aria-hidden="true" />
              {t('common.action.delete')}
            </button>
          ) : null}
          <button
            type="button"
            className="button button--small"
            disabled={busy || !savedHost || savedHost.enabled === false}
            onClick={() => void runProbe()}
          >
            {busy ? <Spinner /> : <RefreshCw size={13} aria-hidden="true" />}
            {t('dialog.host.probe')}
          </button>
          <button
            type="button"
            className="button button--small button--ghost"
            disabled={busy || !savedHost || savedHost.enabled === false}
            onClick={() => void readTelemetry()}
          >
            {busy ? <Spinner /> : <Gauge size={13} aria-hidden="true" />}
            {t('dialog.host.resourcesAction')}
          </button>
          <button
            type="button"
            className="button button--small button--accent"
            disabled={busy}
            onClick={() => void save()}
          >
            {busy ? <Spinner /> : null}
            {t('common.action.save')}
          </button>
        </footer>
      </div>
    </div>
  );
}

export function shouldApplyTelemetryResponse(requestId: number, currentRequestId: number): boolean {
  return requestId === currentRequestId;
}

function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value < 1024 ** 2) return `${Math.round(value / 1024)} KB`;
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  return `${(value / 1024 ** 3).toFixed(1)} GB`;
}

function sshSkipLabel(skip: SshConfigSkipped): MessageKey {
  if (skip.reason === 'wildcard') return 'dialog.host.skippedWildcard';
  if (skip.reason === 'duplicate') return 'dialog.host.skippedDuplicate';
  return 'dialog.host.skippedInvalid';
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
