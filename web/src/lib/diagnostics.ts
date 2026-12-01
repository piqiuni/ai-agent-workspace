import type { GatewayStatus } from './desktop';

export interface DiagnosticsRow {
  label: string;
  value: string;
  tone?: 'warn';
}

export interface DiagnosticsView {
  rows: DiagnosticsRow[];
  phase: string;
  canRestartGateway: boolean;
  canOpenLogs: boolean;
  canQuitApp: boolean;
}

/** The quit confirmation must name the Gateway stop, not just the window. */
export const QUIT_APP_CONFIRMATION =
  'Quit AI Agent Workspace? The local Gateway will stop and this window will close.';

/**
 * Derive the log directory from the Gateway log path for display. Only the
 * parent is shown; the drawer never accepts or opens a caller-provided path.
 */
export function logsDirectory(logPath: string): string {
  const value = logPath.trim().replace(/[\\/]+$/, '');
  if (!value) return '';
  const index = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'));
  return index > 0 ? value.slice(0, index) : '';
}

export function describeDiagnostics(
  status: GatewayStatus | null,
  nativeShell: boolean,
): DiagnosticsView {
  const gateway = status
    ? [status.phase, status.version ?? ''].filter(Boolean).join(' \u00b7 ')
    : 'unknown';
  const gatewayRow: DiagnosticsRow = { label: 'Gateway', value: gateway };
  if (status?.phase === 'failed') gatewayRow.tone = 'warn';
  return {
    rows: [
      { label: 'App', value: status?.productVersion || 'unknown' },
      gatewayRow,
      { label: 'URL', value: status?.baseUrl || 'unavailable' },
      { label: 'Logs', value: logsDirectory(status?.logPath ?? '') || 'unavailable' },
    ],
    phase: status?.phase ?? 'unknown',
    canRestartGateway: nativeShell,
    canOpenLogs: nativeShell,
    canQuitApp: nativeShell,
  };
}
