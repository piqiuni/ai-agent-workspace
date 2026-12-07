import type {
  HostKind,
  HostProviderAuthGroup,
  HostProviderAuthProvider,
  ProbeResult,
} from './api';
import type { EffectiveHostStatus } from './environmentsSummary';

export const SOVREL_LAUNCH_ASSIST_SESSION_EVENT = 'sovrel:launch-assist-session';

export type AssistSessionKind = 'host-connection' | 'host-cli';

export interface LaunchAssistSessionDetail {
  prompt: string;
  hostName: string;
  kind: AssistSessionKind;
}

export interface HostAssistTarget {
  name?: string | null;
  kind?: HostKind;
  sshTarget?: string | null;
  sshPort?: number | null;
  wsUrl?: string | null;
  enabled?: boolean;
  status?: string;
  error?: string | null;
  errorKind?: string | null;
}

export interface HostAssistRecommendation {
  kind: AssistSessionKind;
  hostName: string;
  prompt: string;
}

const PROVIDER_LABELS: Record<HostProviderAuthProvider['provider'], string> = {
  codex: 'Codex',
  agy: 'AGY',
  'claude-code': 'Claude',
};

const CONNECTION_PROBE_KINDS = new Set([
  'unreachable',
  'auth-required',
  'host-key',
  'timeout',
  'transport',
]);

function cleanText(value: string | null | undefined, fallback: string): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim() || fallback;
}

export function resolveHostTargetLabel(host: HostAssistTarget): string {
  const sshTarget = String(host.sshTarget ?? '').trim();
  if (sshTarget) {
    return host.sshPort && !sshTarget.includes(':') ? `${sshTarget}:${host.sshPort}` : sshTarget;
  }
  const wsUrl = String(host.wsUrl ?? '').trim();
  if (wsUrl) return wsUrl;
  return host.kind === 'local' ? '本机 (localhost)' : cleanText(host.name, '目标主机');
}

export function buildHostConnectionAssistPrompt(options: {
  name?: string | null;
  target?: string | null;
  error?: string | null;
}): string {
  const name = cleanText(options.name, '未命名主机');
  const target = cleanText(options.target, name);
  const error = cleanText(options.error, '连接失败或超时');
  return (
    `请使用本机终端或工具，帮我测试 SSH 连接到 ${target}（主机：${name}），` +
    `排查当前无法连接的原因（错误：${error}），检查网络连通性、SSH 端口、` +
    `~/.ssh/config 别名、私钥权限及认证方式，并给出具体修复方案。`
  );
}

export function buildHostCliAssistPrompt(options: {
  name?: string | null;
  target?: string | null;
  missingProviders?: readonly string[];
  error?: string | null;
}): string {
  const name = cleanText(options.name, '未命名主机');
  const target = cleanText(options.target, name);
  const base =
    `请通过 SSH 连接到 ${target}（主机：${name}），排查 Codex / AGY / Claude CLI 的安装路径、` +
    `非交互式 SSH PATH（如 ~/.local/bin、nvm、npm-global）及登录状态，` +
    `给出定位结论、配置修复或安装命令建议。`;
  const parts: string[] = [];
  if (options.missingProviders?.length) parts.push(`异常 CLI：${options.missingProviders.join(' / ')}`);
  const err = String(options.error ?? '').replace(/\s+/g, ' ').trim();
  if (err) parts.push(`探测信息：${err}`);
  return parts.length > 0 ? `${base}（${parts.join('；')}）` : base;
}

export function detectHostAssistIssue(options: {
  host: HostAssistTarget;
  hostStatus?: EffectiveHostStatus;
  probe?: ProbeResult | null;
  cliGroup?: HostProviderAuthGroup | null;
  errorText?: string | null;
}): HostAssistRecommendation | null {
  const { host, hostStatus, probe, cliGroup, errorText } = options;
  const hostName = cleanText(host.name, '未命名主机');
  const target = resolveHostTargetLabel(host);
  const explicitError = String(errorText ?? '').replace(/\s+/g, ' ').trim();

  const conn = (err?: string | null): HostAssistRecommendation => ({
    kind: 'host-connection',
    hostName,
    prompt: buildHostConnectionAssistPrompt({ name: hostName, target, error: err }),
  });
  const cli = (providers: readonly string[], err?: string | null): HostAssistRecommendation => ({
    kind: 'host-cli',
    hostName,
    prompt: buildHostCliAssistPrompt({ name: hostName, target, missingProviders: providers, error: err }),
  });

  if (explicitError && (!probe || probe.ok)) return conn(explicitError);
  if (host.enabled === false && !explicitError) return null;
  if (probe && !probe.ok && !probe.disabled) {
    return probe.kind === 'cli-missing'
      ? cli(['Codex'], probe.detail)
      : conn(probe.detail || host.error || explicitError);
  }
  if (hostStatus === 'offline' || hostStatus === 'auth-required') {
    return conn(host.error || hostStatus);
  }

  const rows = cliGroup?.providers ?? [];
  const connRow = rows.find((row) => row.errorKind && CONNECTION_PROBE_KINDS.has(row.errorKind));
  if (connRow) return conn(host.error || connRow.errorKind);

  const cliIssues = rows.filter(
    (row) =>
      row.availability === 'missing' ||
      row.availability === 'unknown' ||
      row.loginStatus === 'unauthenticated' ||
      (row.errorKind !== null && row.errorKind !== 'not-configured'),
  );
  if (hostStatus === 'degraded' || host.errorKind === 'cli-missing' || cliIssues.length > 0) {
    const names = cliIssues.length > 0 ? cliIssues.map((r) => PROVIDER_LABELS[r.provider]) : ['Codex'];
    return cli(names, host.error);
  }
  return host.error ? conn(host.error) : null;
}

export function dispatchLaunchAssistSession(detail: LaunchAssistSessionDetail): boolean {
  if (typeof window === 'undefined' || typeof CustomEvent !== 'function') return false;
  window.dispatchEvent(new CustomEvent<LaunchAssistSessionDetail>(SOVREL_LAUNCH_ASSIST_SESSION_EVENT, { detail }));
  return true;
}
