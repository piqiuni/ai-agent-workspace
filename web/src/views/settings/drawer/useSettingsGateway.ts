import { useCallback, useEffect, useState } from 'react';
import { desktopBridge, type GatewayStatus } from '../../../lib/desktop';
import { describeDiagnostics } from '../../../lib/diagnostics';
import type { Translator } from '../../../i18n/store';
import { messageOf } from './helpers';

export function useSettingsGateway({ t }: { t: Translator['t'] }) {
  const [gatewayStatus, setGatewayStatus] = useState<GatewayStatus | null>(null);
  const [gatewayBusy, setGatewayBusy] = useState(false);
  const [gatewayError, setGatewayError] = useState('');
  const [logsError, setLogsError] = useState('');
  const [quitConfirm, setQuitConfirm] = useState(false);
  const [quitBusy, setQuitBusy] = useState(false);
  const [quitError, setQuitError] = useState('');

  const refreshGatewayStatus = useCallback(async () => {
    try {
      const status = await desktopBridge.gatewayStatus();
      setGatewayStatus(status);
    } catch {
      setGatewayStatus(null);
    }
  }, []);

  useEffect(() => {
    let active = true;
    void desktopBridge
      .gatewayStatus()
      .then((status) => {
        if (active) setGatewayStatus(status);
      })
      .catch(() => {
        if (active) setGatewayStatus(null);
      });
    return () => {
      active = false;
    };
  }, []);

  const restartGateway = async () => {
    if (!desktopBridge.hasNativeShell) return;
    setGatewayBusy(true);
    setGatewayError('');
    try {
      const status = await desktopBridge.restartGateway();
      if (!status) throw new Error(t('settings.error.gatewayNoStatus'));
      setGatewayStatus(status);
      if (status.phase === 'failed') {
        setGatewayError(status.message ?? t('settings.error.gatewayRestartFailed'));
      }
    } catch (cause) {
      setGatewayError(messageOf(cause, t('settings.error.restartGateway')));
    } finally {
      setGatewayBusy(false);
    }
  };

  const openLogs = async () => {
    setLogsError('');
    const result = await desktopBridge.openLogsDir();
    if (!result) {
      setLogsError(t('settings.error.logsDesktopOnly'));
      return;
    }
    if (!result.ok) {
      setLogsError(result.error?.message ?? t('settings.error.openLogs'));
    }
  };

  const quitApp = async () => {
    setQuitBusy(true);
    setQuitError('');
    try {
      const accepted = await desktopBridge.quitApp();
      if (!accepted) setQuitError(t('settings.error.quitDesktopOnly'));
    } catch (cause) {
      setQuitError(messageOf(cause, t('settings.error.quit')));
    } finally {
      setQuitBusy(false);
    }
  };

  const diagnostics = describeDiagnostics(gatewayStatus, desktopBridge.hasNativeShell, t);

  return {
    diagnostics,
    gatewayStatus,
    gatewayBusy,
    gatewayError,
    logsError,
    quitConfirm,
    quitBusy,
    quitError,
    refreshGatewayStatus,
    restartGateway,
    openLogs,
    quitApp,
    setQuitConfirm,
    setQuitError,
  };
}
