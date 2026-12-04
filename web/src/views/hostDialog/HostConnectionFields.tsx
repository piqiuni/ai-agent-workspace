import type { CodexSshTransport, HostKind } from '../../lib/api';
import { CODEX_SSH_TRANSPORT_OPTIONS, normalizeCodexSshTransport } from '../../lib/hostForm';
import type { Translator } from '../../i18n/store';

export function HostConnectionFields({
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
  t,
}: {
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
  t: Translator['t'];
}) {
  return (
    <>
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
                  CODEX_SSH_TRANSPORT_OPTIONS.find((option) => option.value === codexSshTransport)
                    ?.hint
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
    </>
  );
}
