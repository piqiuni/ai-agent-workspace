import type { CodexSshTransport, Host, HostInput, HostKind, ProviderId } from './api';
import { PROVIDER_IDS } from '../../../server/src/contracts.js';
import { providersSupportedByHostKind } from './hostProviders';

export interface HostFormDraft {
  name: string;
  kind: HostKind;
  enabled: boolean;
  sshTarget: string;
  sshPort: string;
  sshKeyPath: string;
  sshKnownHostsPath: string;
  codexSshTransport: CodexSshTransport;
  wsUrl: string;
  codexHome: string;
  codexBin: string;
  claudeBin: string;
  agyBin: string;
  claudeHome: string;
  proxySocket: string;
  providers: ProviderId[];
}

export const DEFAULT_CODEX_SSH_TRANSPORT: CodexSshTransport = 'proxy';

export const CODEX_SSH_TRANSPORT_OPTIONS: ReadonlyArray<{
  value: CodexSshTransport;
  label: string;
  hint: string;
}> = [
  {
    value: 'proxy',
    label: 'Proxy (default)',
    hint: 'Starts codex app-server proxy over SSH.',
  },
  {
    value: 'managed-websocket',
    label: 'Managed WebSocket (advanced)',
    hint: 'Starts a loopback app-server over SSH. Service pages remain HTTP-only; this does not enable SSH WebSocket/HMR in the UI.',
  },
];

export function normalizeCodexSshTransport(
  value: string | null | undefined,
): CodexSshTransport {
  return value === 'managed-websocket'
    ? 'managed-websocket'
    : DEFAULT_CODEX_SSH_TRANSPORT;
}

export function hostFormDraft(host: Host | null): HostFormDraft {
  return {
    name: host?.name ?? '',
    kind: host?.kind ?? 'local',
    enabled: host?.enabled !== false,
    sshTarget: host?.sshTarget ?? '',
    sshPort: host?.sshPort ? String(host.sshPort) : '',
    sshKeyPath: host?.sshKeyPath ?? '',
    sshKnownHostsPath: host?.sshKnownHostsPath ?? '',
    codexSshTransport: normalizeCodexSshTransport(host?.codexSshTransport),
    wsUrl: host?.wsUrl ?? '',
    codexHome: host?.codexHome ?? '',
    codexBin: host?.codexBin ?? '',
    claudeBin: host?.claudeBin ?? '',
    agyBin: host?.agyBin ?? '',
    claudeHome: host?.claudeHome ?? '',
    proxySocket: host?.proxySocket ?? '',
    providers: Array.isArray(host?.providers)
      ? PROVIDER_IDS.filter((provider) => host.providers!.includes(provider))
      : [...PROVIDER_IDS],
  };
}

export interface HostFormResult {
  input: HostInput | null;
  error: string | null;
}

export function buildHostFormInput(draft: HostFormDraft): HostFormResult {
  if (!draft.name.trim()) return { input: null, error: 'Name is required' };
  if (draft.kind === 'ssh' && !draft.sshTarget.trim()) {
    return { input: null, error: 'SSH target is required' };
  }
  if (draft.kind === 'ws' && !draft.wsUrl.trim()) {
    return { input: null, error: 'WS URL is required' };
  }

  const port = draft.sshPort.trim() ? Number(draft.sshPort) : undefined;
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    return { input: null, error: 'SSH port must be between 1 and 65535' };
  }

  const input: HostInput = {
    name: draft.name.trim(),
    kind: draft.kind,
    codexHome: draft.codexHome.trim() || undefined,
    codexBin: draft.codexBin.trim() || undefined,
    claudeHome: draft.claudeHome.trim(),
    proxySocket: draft.proxySocket.trim() || undefined,
    enabled: draft.enabled,
    providers: providersSupportedByHostKind(draft.kind).filter((provider) =>
      draft.providers.includes(provider),
    ),
  };

  if (draft.kind === 'ssh') {
    input.sshTarget = draft.sshTarget.trim();
    // Explicit nulls so PATCH can clear a stored optional value; an omitted key
    // would be merged with the existing Host config and silently kept.
    input.sshPort = port ?? null;
    input.sshKeyPath = draft.sshKeyPath.trim() || null;
    input.sshKnownHostsPath = draft.sshKnownHostsPath.trim() || null;
    input.codexSshTransport = normalizeCodexSshTransport(draft.codexSshTransport);
  } else if (draft.kind === 'ws') {
    input.wsUrl = draft.wsUrl.trim();
  }

  if (draft.kind === 'local' || draft.kind === 'ssh') {
    // Explicit null clears a stored path. The Claude terminal only reads the
    // Host field; on SSH it is the remote executable path.
    const claudeBin = draft.claudeBin.trim();
    if (claudeBin.length > 1024 || /[\u0000-\u001f]/.test(claudeBin)) {
      return { input: null, error: 'Claude binary path is invalid' };
    }
    input.claudeBin = claudeBin || null;
    const agyBin = draft.agyBin.trim();
    if (agyBin.length > 1024 || /[\u0000-\u001f]/.test(agyBin)) {
      return { input: null, error: 'AGY binary path is invalid' };
    }
    input.agyBin = agyBin || null;
  }

  return { input, error: null };
}
