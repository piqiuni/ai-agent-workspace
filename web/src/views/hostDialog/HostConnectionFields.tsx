import { useState, type RefObject } from 'react';
import { ChevronDown, ChevronRight, Copy } from 'lucide-react';
import type { CodexSshTransport, HostKind } from '../../lib/api';
import type { HostSshExtras } from '../../lib/prefs';
import { CODEX_SSH_TRANSPORT_OPTIONS, normalizeCodexSshTransport } from '../../lib/hostForm';
import type { Translator } from '../../i18n/store';
import {
  buildSshConfigSnippet,
  composeSshTarget,
  parseSshTarget,
} from './sshImportHelpers';

export function HostConnectionFields({
  hostNameLabel,
  kind,
  sshTarget,
  setSshTarget,
  sshPort,
  setSshPort,
  sshKeyPath,
  setSshKeyPath,
  sshKnownHostsPath,
  setSshKnownHostsPath,
  codexSshTransport,
  setCodexSshTransport,
  wsUrl,
  setWsUrl,
  codexHome,
  setCodexHome,
  codexBin,
  setCodexBin,
  claudeBin,
  setClaudeBin,
  agyBin,
  setAgyBin,
  claudeHome,
  setClaudeHome,
  proxySocket,
  setProxySocket,
  proxySocketRef,
  sshExtras,
  setSshExtras,
  t,
}: {
  hostNameLabel: string;
  kind: HostKind;
  sshTarget: string;
  setSshTarget: (value: string) => void;
  sshPort: string;
  setSshPort: (value: string) => void;
  sshKeyPath: string;
  setSshKeyPath: (value: string) => void;
  sshKnownHostsPath: string;
  setSshKnownHostsPath: (value: string) => void;
  codexSshTransport: CodexSshTransport;
  setCodexSshTransport: (value: CodexSshTransport) => void;
  wsUrl: string;
  setWsUrl: (value: string) => void;
  codexHome: string;
  setCodexHome: (value: string) => void;
  codexBin: string;
  setCodexBin: (value: string) => void;
  claudeBin: string;
  setClaudeBin: (value: string) => void;
  agyBin: string;
  setAgyBin: (value: string) => void;
  claudeHome: string;
  setClaudeHome: (value: string) => void;
  proxySocket: string;
  setProxySocket: (value: string) => void;
  proxySocketRef?: RefObject<HTMLInputElement | null>;
  sshExtras: HostSshExtras;
  setSshExtras: (next: HostSshExtras) => void;
  t: Translator['t'];
}) {
  const [advancedOpen, setAdvancedOpen] = useState(true);
  const [extendedSshOpen, setExtendedSshOpen] = useState(false);
  const [snippetCopied, setSnippetCopied] = useState(false);
  const parsedTarget = parseSshTarget(sshTarget);

  const sshSnippet = buildSshConfigSnippet({
    alias: hostNameLabel,
    sshTarget,
    sshPort,
    sshKeyPath,
    sshKnownHostsPath,
    extras: sshExtras,
  });

  const copySnippet = () => {
    void navigator.clipboard?.writeText(sshSnippet).then(() => {
      setSnippetCopied(true);
      window.setTimeout(() => setSnippetCopied(false), 1800);
    });
  };

  return (
    <div className="host-fields-sections">
      <div className="host-field-group">
        <div className="host-field-group-head">
          <span className="host-field-group-title">{t('settings.hostFields.basicGroup')}</span>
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
                <label className="field-label" htmlFor="ssh-hostname">
                  {t('settings.hostFields.sshHostName')}
                </label>
                <input
                  id="ssh-hostname"
                  value={parsedTarget.hostName}
                  placeholder={t('settings.hostFields.sshHostNamePlaceholder')}
                  onChange={(event) =>
                    setSshTarget(composeSshTarget(parsedTarget.user, event.target.value))
                  }
                />
              </div>
              <div className="form-row">
                <label className="field-label" htmlFor="ssh-user">
                  {t('settings.hostFields.sshUser')}
                </label>
                <input
                  id="ssh-user"
                  value={parsedTarget.user}
                  placeholder={t('settings.hostFields.sshUserPlaceholder')}
                  onChange={(event) =>
                    setSshTarget(composeSshTarget(event.target.value, parsedTarget.hostName))
                  }
                />
              </div>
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

        {kind === 'local' ? (
          <div className="form-row">
            <label className="field-label" htmlFor="proxy-socket">
              {t('dialog.host.proxySocket')}
            </label>
            <input
              ref={proxySocketRef}
              id="proxy-socket"
              value={proxySocket}
              placeholder={t('settings.hostFields.proxySocketPlaceholder')}
              onChange={(event) => setProxySocket(event.target.value)}
            />
            <span className="field-hint">{t('settings.hostFields.proxySocketHint')}</span>
          </div>
        ) : null}
      </div>

      <div className="host-field-group">
        <button
          type="button"
          className="host-field-group-toggle"
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((open) => !open)}
        >
          {advancedOpen ? (
            <ChevronDown size={13} aria-hidden="true" />
          ) : (
            <ChevronRight size={13} aria-hidden="true" />
          )}
          <span className="host-field-group-title">{t('settings.hostFields.advancedGroup')}</span>
        </button>

        {advancedOpen ? (
          <div className="host-field-group-body">
            {kind === 'ssh' ? (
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
              <div className="form-grid">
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
              </div>
            ) : null}

            <div className="form-grid">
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
                <label className="field-label" htmlFor="host-default-workdir">
                  {t('settings.hostFields.defaultWorkdir')}
                </label>
                <input
                  id="host-default-workdir"
                  value={sshExtras.defaultWorkdir}
                  placeholder={t('settings.hostFields.defaultWorkdirPlaceholder')}
                  onChange={(event) =>
                    setSshExtras({ ...sshExtras, defaultWorkdir: event.target.value })
                  }
                />
              </div>
            </div>

            {kind !== 'local' ? (
              <div className="form-row">
                <label className="field-label" htmlFor="proxy-socket">
                  {t('dialog.host.proxySocket')}
                </label>
                <input
                  ref={proxySocketRef}
                  id="proxy-socket"
                  value={proxySocket}
                  placeholder={t('dialog.host.optional')}
                  onChange={(event) => setProxySocket(event.target.value)}
                />
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {kind === 'ssh' ? (
        <div className="host-field-group">
          <button
            type="button"
            className="host-field-group-toggle"
            aria-expanded={extendedSshOpen}
            onClick={() => setExtendedSshOpen((open) => !open)}
          >
            {extendedSshOpen ? (
              <ChevronDown size={13} aria-hidden="true" />
            ) : (
              <ChevronRight size={13} aria-hidden="true" />
            )}
            <span className="host-field-group-title">{t('settings.hostFields.sshOptionsGroup')}</span>
          </button>

          {extendedSshOpen ? (
            <div className="host-field-group-body">
              <p className="field-hint">{t('settings.hostFields.sshOptionsNote')}</p>
              <div className="form-grid">
                <div className="form-row">
                  <label className="field-label" htmlFor="ssh-proxy-jump">
                    {t('settings.hostFields.proxyJump')}
                  </label>
                  <input
                    id="ssh-proxy-jump"
                    value={sshExtras.proxyJump}
                    placeholder={t('settings.hostFields.proxyJumpPlaceholder')}
                    onChange={(event) =>
                      setSshExtras({ ...sshExtras, proxyJump: event.target.value })
                    }
                  />
                </div>
                <div className="form-row">
                  <label className="field-label" htmlFor="ssh-strict-host-key">
                    {t('settings.hostFields.strictHostKeyChecking')}
                  </label>
                  <select
                    id="ssh-strict-host-key"
                    value={sshExtras.strictHostKeyChecking}
                    onChange={(event) =>
                      setSshExtras({
                        ...sshExtras,
                        strictHostKeyChecking: event.target.value as HostSshExtras['strictHostKeyChecking'],
                      })
                    }
                  >
                    <option value="">{t('settings.hostFields.strictDefault')}</option>
                    <option value="yes">{t('settings.hostFields.strictYes')}</option>
                    <option value="accept-new">{t('settings.hostFields.strictAcceptNew')}</option>
                    <option value="no">{t('settings.hostFields.strictNo')}</option>
                  </select>
                </div>
              </div>

              <div className="form-grid">
                <div className="form-row">
                  <label className="field-label" htmlFor="ssh-connect-timeout">
                    {t('settings.hostFields.connectTimeout')}
                  </label>
                  <input
                    id="ssh-connect-timeout"
                    type="number"
                    min={1}
                    max={300}
                    value={sshExtras.connectTimeout}
                    placeholder="10"
                    onChange={(event) =>
                      setSshExtras({ ...sshExtras, connectTimeout: event.target.value })
                    }
                  />
                </div>
                <div className="form-row">
                  <label className="field-label" htmlFor="ssh-keepalive">
                    {t('settings.hostFields.serverAliveInterval')}
                  </label>
                  <input
                    id="ssh-keepalive"
                    type="number"
                    min={1}
                    max={600}
                    value={sshExtras.serverAliveInterval}
                    placeholder="30"
                    onChange={(event) =>
                      setSshExtras({ ...sshExtras, serverAliveInterval: event.target.value })
                    }
                  />
                </div>
              </div>

              <label className="host-checkbox-row" htmlFor="ssh-forward-agent">
                <input
                  id="ssh-forward-agent"
                  type="checkbox"
                  checked={sshExtras.forwardAgent}
                  onChange={(event) =>
                    setSshExtras({ ...sshExtras, forwardAgent: event.target.checked })
                  }
                />
                <span>{t('settings.hostFields.forwardAgent')}</span>
              </label>

              <div className="ssh-snippet-box">
                <div className="ssh-snippet-head">
                  <span>{t('settings.hostFields.sshSnippetTitle')}</span>
                  <button
                    type="button"
                    className="button button--small button--ghost"
                    onClick={copySnippet}
                  >
                    <Copy size={12} aria-hidden="true" />
                    {snippetCopied ? t('common.action.copied') : t('common.action.copy')}
                  </button>
                </div>
                <pre className="ssh-snippet-code">
                  <code>{sshSnippet}</code>
                </pre>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
