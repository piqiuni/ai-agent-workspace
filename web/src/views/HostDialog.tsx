import { useEffect, useRef, useState } from 'react';
import '../i18n/dialogCatalogs';
import { FileDown, Gauge, RefreshCw, Sparkles, Trash2, X } from 'lucide-react';
import {
  api,
  type CodexSshTransport,
  type Host,
  type HostConfigInventory,
  type HostInput,
  type HostKind,
  type HostTelemetry,
  type ProbeResult,
  type ProviderId,
  type SshConfigImportResult,
} from '../lib/api';
import {
  detectHostAssistIssue,
  dispatchLaunchAssistSession,
} from '../lib/agentAssistPrompts';
import { formatRelative } from '../lib/format';
import { buildHostFormInput, normalizeCodexSshTransport } from '../lib/hostForm';
import { providersSupportedByHostKind } from '../lib/hostProviders';
import {
  loadHostSshExtras,
  removeHostSshExtras,
  saveHostSshExtras,
  type HostSshExtras,
} from '../lib/prefs';
import {
  defaultSshImportSelection,
  importableSshCandidates,
  selectedSshHostInputs,
  toggleSshImportSelection,
} from '../lib/sshConfigImport';
import { FieldError, IconButton, Spinner, StatusDot } from '../components/ui';
import { useT } from '../i18n/store';
import { startVisibilityInterval } from '../lib/visibilityInterval';
import '../i18n/settingsCatalogs';
import { KINDS, messageOf, shouldApplyTelemetryResponse } from './hostDialog/constants';
import {
  ConnectionModeCards,
  type ConnectionGuideMode,
} from './hostDialog/ConnectionModeCards';
import { HostConnectionFields } from './hostDialog/HostConnectionFields';
import { HostStatusPanels } from './hostDialog/HostStatusPanels';
import { HostProviderToggles } from './hostDialog/HostProviderToggles';
import { SshImportPanel } from './hostDialog/SshImportPanel';
import {
  deselectAllVisibleSshAliases,
  invertVisibleSshAliases,
  selectAllVisibleSshAliases,
} from './hostDialog/sshImportHelpers';

export { shouldApplyTelemetryResponse };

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
  const [proxyModeSelected, setProxyModeSelected] = useState(
    () => (host?.kind ?? 'local') === 'local' && Boolean(host?.proxySocket?.trim()),
  );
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
  const [providers, setProviders] = useState<ProviderId[]>(
    Array.isArray(host?.providers)
      ? host.providers
      : providersSupportedByHostKind(host?.kind ?? 'local'),
  );
  const [sshExtras, setSshExtras] = useState<HostSshExtras>(() => loadHostSshExtras(host?.id));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [probe, setProbe] = useState<ProbeResult | null>(null);
  const [telemetry, setTelemetry] = useState<HostTelemetry | null>(null);
  const [inventory, setInventory] = useState<HostConfigInventory | null>(null);
  const [savedHost, setSavedHost] = useState<Host | null>(host);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const deleteTriggerRef = useRef<HTMLButtonElement | null>(null);
  const cancelDeleteRef = useRef<HTMLButtonElement | null>(null);
  const telemetryRequestRef = useRef(0);
  const proxySocketRef = useRef<HTMLInputElement | null>(null);
  const [sshImportOpen, setSshImportOpen] = useState(initialImportOpen);
  const [sshConfig, setSshConfig] = useState<SshConfigImportResult | null>(null);
  const [sshConfigError, setSshConfigError] = useState('');
  const [sshConfigBusy, setSshConfigBusy] = useState(false);
  const [sshSelectedAliases, setSshSelectedAliases] = useState<string[]>([]);

  const handleSelectGuideMode = (mode: ConnectionGuideMode) => {
    if (mode === 'local-proxy') {
      setKind('local');
      setProxyModeSelected(true);
      window.setTimeout(() => proxySocketRef.current?.focus(), 0);
      return;
    }
    setProxyModeSelected(false);
    setKind(mode);
  };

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
      providers,
    });
    if (result.error) setError(result.error);
    return result.input;
  };

  const readInventory = async (id: string) => {
    try {
      setInventory(await api.hostConfigInventory(id));
    } catch {
      setInventory(null);
    }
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
      saveHostSshExtras(result.host.id, sshExtras);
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

  const closeDeleteConfirm = (restoreFocus: boolean) => {
    setConfirmDelete(false);
    if (restoreFocus) {
      window.setTimeout(() => deleteTriggerRef.current?.focus(), 0);
    }
  };

  const remove = async () => {
    if (!savedHost || busy) return;
    setBusy(true);
    setError('');
    try {
      await api.deleteHost(savedHost.id);
      removeHostSshExtras(savedHost.id);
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
    setProxyModeSelected(false);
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
    } catch {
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
      if (shouldApplyTelemetryResponse(requestId, telemetryRequestRef.current)) {
        setTelemetry(result.telemetry);
      }
    } catch (cause) {
      if (shouldApplyTelemetryResponse(requestId, telemetryRequestRef.current)) {
        setError(messageOf(cause, t('dialog.host.error.telemetry')));
      }
    } finally {
      if (interactive) setBusy(false);
    }
  };

  useEffect(() => {
    if (!telemetry || !savedHost || savedHost.enabled === false) return undefined;
    const stop = startVisibilityInterval(() => {
      void readTelemetry({ interactive: false });
    }, 15_000, { pauseOnBlur: true, immediate: false });
    return () => {
      stop();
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
    const allowed =
      kind === 'local' || kind === 'ssh'
        ? ['codex', 'agy', 'claude-code']
        : kind === 'agent'
          ? ['codex', 'agy']
          : ['codex'];
    setProviders((current) => current.filter((provider) => allowed.includes(provider)));
  }, [kind]);

  useEffect(() => {
    if (confirmDelete) cancelDeleteRef.current?.focus();
  }, [confirmDelete]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      if (confirmDelete) {
        closeDeleteConfirm(true);
        return;
      }
      onClose();
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [confirmDelete, onClose]);

  useEffect(() => {
    if (!initialImportOpen) return;
    setKind('ssh');
    setProxyModeSelected(false);
    void loadSshConfig();
  }, [initialImportOpen]);

  const sshImportable = sshConfig ? importableSshCandidates(sshConfig.candidates) : [];
  const sshSelectedCount = sshImportable.filter((candidate) =>
    sshSelectedAliases.includes(candidate.alias),
  ).length;
  const assistIssue = detectHostAssistIssue({
    host: {
      name: savedHost?.name ?? name,
      kind,
      sshTarget,
      sshPort: sshPort ? Number(sshPort) || null : null,
      wsUrl,
      enabled: savedHost?.enabled ?? enabled,
      error: savedHost?.error,
      errorKind: savedHost?.errorKind,
    },
    probe,
    errorText: error || sshConfigError,
  });

  const handleLaunchAssist = () => {
    if (!assistIssue) return;
    dispatchLaunchAssistSession({
      prompt: assistIssue.prompt,
      hostName: assistIssue.hostName,
      kind: assistIssue.kind,
    });
    onClose();
  };

  return (
    <div className="dialog-layer" role="presentation">
      <div
        className="dialog dialog--host"
        role="dialog"
        aria-modal="true"
        aria-labelledby="host-dialog-title"
      >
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
                  onClick={() => {
                    setProxyModeSelected(false);
                    setKind(option.kind);
                  }}
                >
                  {t(option.title)}
                </button>
              ))}
            </div>
            <span className="field-hint">
              {t(KINDS.find((item) => item.kind === kind)?.hint ?? 'dialog.host.localHint')}
            </span>
          </div>

          <ConnectionModeCards
            kind={kind}
            proxySocket={proxySocket}
            proxySelected={proxyModeSelected}
            onSelectMode={handleSelectGuideMode}
            t={t}
          />

          <div className="ssh-import-entry">
            <button
              type="button"
              className="button button--small button--ghost"
              onClick={openSshImport}
            >
              <FileDown size={12} aria-hidden="true" />
              {t('dialog.host.importSsh')}
            </button>
            <span className="field-hint">{t('dialog.host.importSshHint')}</span>
          </div>

          {sshImportOpen ? (
            <SshImportPanel
              sshConfig={sshConfig}
              sshConfigBusy={sshConfigBusy}
              sshConfigError={sshConfigError}
              sshImportable={sshImportable}
              sshSelectedAliases={sshSelectedAliases}
              sshSelectedCount={sshSelectedCount}
              onReload={() => void loadSshConfig()}
              onClose={() => setSshImportOpen(false)}
              onToggleAlias={(alias) =>
                setSshSelectedAliases((current) => toggleSshImportSelection(current, alias))
              }
              onSelectAllVisible={(visible) =>
                setSshSelectedAliases((current) => selectAllVisibleSshAliases(current, visible))
              }
              onDeselectAllVisible={(visible) =>
                setSshSelectedAliases((current) => deselectAllVisibleSshAliases(current, visible))
              }
              onInvertVisible={(visible) =>
                setSshSelectedAliases((current) => invertVisibleSshAliases(current, visible))
              }
              onImportSelected={() => void importSelectedSshHosts()}
              t={t}
            />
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

          <div className="form-row">
            <span className="field-label">{t('dialog.host.providers')}</span>
            <HostProviderToggles
              kind={kind}
              providers={providers}
              onChange={setProviders}
              t={t}
            />
            <span className="field-hint">{t('dialog.host.providersHint')}</span>
          </div>

          <HostConnectionFields
            hostNameLabel={name}
            kind={kind}
            sshTarget={sshTarget}
            setSshTarget={setSshTarget}
            sshPort={sshPort}
            setSshPort={setSshPort}
            sshKeyPath={sshKeyPath}
            setSshKeyPath={setSshKeyPath}
            sshKnownHostsPath={sshKnownHostsPath}
            setSshKnownHostsPath={setSshKnownHostsPath}
            codexSshTransport={codexSshTransport}
            setCodexSshTransport={setCodexSshTransport}
            wsUrl={wsUrl}
            setWsUrl={setWsUrl}
            codexHome={codexHome}
            setCodexHome={setCodexHome}
            codexBin={codexBin}
            setCodexBin={setCodexBin}
            claudeBin={claudeBin}
            setClaudeBin={setClaudeBin}
            agyBin={agyBin}
            setAgyBin={setAgyBin}
            claudeHome={claudeHome}
            setClaudeHome={setClaudeHome}
            proxySocket={proxySocket}
            setProxySocket={setProxySocket}
            proxySocketRef={proxySocketRef}
            sshExtras={sshExtras}
            setSshExtras={setSshExtras}
            t={t}
          />

          <HostStatusPanels
            probe={probe}
            inventory={inventory}
            telemetry={telemetry}
            t={t}
          />

          {savedHost?.error ? <div className="field-error">{savedHost.error}</div> : null}
          {assistIssue ? (
            <div className="host-assist-callout" data-testid="host-dialog-assist-callout">
              <span className="host-assist-callout__copy">
                {t('dialog.host.aiAssistHint')}
              </span>
              <button
                type="button"
                className="button button--small button--accent host-assist-btn"
                data-testid="host-dialog-assist-btn"
                onClick={handleLaunchAssist}
              >
                <Sparkles size={12} aria-hidden="true" />
                <span>{t('common.action.aiAssistTroubleshoot')}</span>
              </button>
            </div>
          ) : null}
        </div>

        {error || confirmDelete ? (
          <div className="dialog-foot-bar" data-testid="host-dialog-foot-bar">
            <FieldError>{error}</FieldError>
            {confirmDelete ? (
              <div
                id="host-dialog-confirm-bar"
                className="confirm-bar"
                role="region"
                aria-label={t('dialog.host.deleteConfirm', {
                  name: savedHost?.name ?? t('common.label.host'),
                })}
                data-testid="host-dialog-confirm-bar"
              >
                <span>
                  {t('dialog.host.deleteConfirm', {
                    name: savedHost?.name ?? t('common.label.host'),
                  })}
                </span>
                <button
                  ref={cancelDeleteRef}
                  type="button"
                  className="button button--small"
                  onClick={() => closeDeleteConfirm(true)}
                >
                  {t('common.action.cancel')}
                </button>
                <button
                  type="button"
                  className="button button--small button--danger"
                  disabled={busy}
                  data-testid="host-dialog-confirm-delete-btn"
                  onClick={() => void remove()}
                >
                  {t('common.action.delete')}
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        <footer className="dialog-foot">
          {savedHost ? (
            <button
              ref={deleteTriggerRef}
              type="button"
              className="button button--small button--ghost"
              disabled={busy}
              aria-expanded={confirmDelete}
              aria-controls={confirmDelete ? 'host-dialog-confirm-bar' : undefined}
              data-testid="host-dialog-delete-btn"
              onClick={() => setConfirmDelete((current) => !current)}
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
