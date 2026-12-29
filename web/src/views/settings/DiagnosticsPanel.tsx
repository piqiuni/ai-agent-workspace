import { useState } from 'react';
import { Cpu, FolderOpen, Keyboard, Power, RefreshCw, Sparkles, Wrench } from 'lucide-react';
import { FieldError, Spinner } from '../../components/ui';
import { uiScalePercent } from '../../lib/prefs';
import {
  DEFAULT_TRANSCRIPT_TURN_WINDOW,
  captureMemoryDiagnostics,
  releaseHiddenCaches,
  type MemoryDiagnosticsSnapshot,
} from '../../lib/transcriptWindow';
import type { SettingsPanelProps } from './view';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';
import '../../i18n/quickWindowCatalogs';

export interface DiagnosticsPanelProps extends SettingsPanelProps {
  onOpenShortcuts?: () => void;
  onOpenQuickWindow?: () => void;
}

export function DiagnosticsPanel({
  snapshot,
  actions,
  onOpenShortcuts,
  onOpenQuickWindow,
}: DiagnosticsPanelProps) {
  const { t } = useT();
  const scalePercent = uiScalePercent(snapshot.uiFontSize);
  const [memoryStats, setMemoryStats] = useState<MemoryDiagnosticsSnapshot>(() =>
    captureMemoryDiagnostics(),
  );
  const [trimBusy, setTrimBusy] = useState(false);
  const [trimNotice, setTrimNotice] = useState('');

  const handleReleaseCaches = async () => {
    setTrimBusy(true);
    try {
      const next = await releaseHiddenCaches();
      setMemoryStats(next);
      setTrimNotice(t('settings.diagnostics.memoryReleased', { nodes: next.domNodes }));
    } finally {
      setTrimBusy(false);
    }
  };

  const heapText =
    memoryStats.jsHeapUsedMb !== null
      ? memoryStats.jsHeapLimitMb !== null
        ? `${memoryStats.jsHeapUsedMb} MB / ${memoryStats.jsHeapLimitMb} MB`
        : `${memoryStats.jsHeapUsedMb} MB`
      : t('settings.diagnostics.memoryUnavailable');

  return (
    <section className="settings-section" data-settings-section="diagnostics">
      <div className="settings-section-head">
        <Wrench size={14} aria-hidden="true" />
        <h3 className="settings-section-title">{t('settings.section.diagnostics')}</h3>
        <span className="settings-section-count">{snapshot.diagnostics.phase}</span>
      </div>
      <div className="remote-entry-list">
        {snapshot.diagnostics.rows.map((row) => (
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
        <div className="remote-entry-row">
          <span className="remote-entry-label">{t('settings.diagnostics.appearanceLabel')}</span>
          <span className="remote-entry-value">
            {`${snapshot.themeMode} · ${snapshot.themeSkin} · ${snapshot.uiFontSize}px (${scalePercent}%)`}
          </span>
        </div>
      </div>
      {snapshot.diagnostics.canRestartGateway ? (
        <div className="settings-pref-row diagnostics-actions">
          <button
            type="button"
            className="button button--small button--ghost"
            disabled={snapshot.gatewayBusy}
            onClick={actions.restartGateway}
          >
            {snapshot.gatewayBusy ? (
              <Spinner size={12} />
            ) : (
              <RefreshCw size={12} aria-hidden="true" />
            )}
            {t('common.action.restartGateway')}
          </button>
          <button
            type="button"
            className="button button--small button--ghost"
            onClick={actions.openLogs}
          >
            <FolderOpen size={12} aria-hidden="true" />
            {t('common.action.openLogs')}
          </button>
          <button
            type="button"
            className="button button--small button--danger diagnostics-actions__quit"
            onClick={() => {
              actions.setQuitError('');
              actions.setQuitConfirm(true);
            }}
          >
            <Power size={12} aria-hidden="true" />
            {t('common.action.quitApp')}
          </button>
        </div>
      ) : (
        <div className="settings-loading">
          {t('settings.diagnostics.nativeUnavailable')}
        </div>
      )}
      <FieldError>{snapshot.gatewayError || snapshot.logsError}</FieldError>
      {snapshot.quitConfirm ? (
        <div className="confirm-bar">
          <span>{t('settings.diagnostics.quitConfirm')}</span>
          <button
            type="button"
            className="button button--small"
            onClick={() => actions.setQuitConfirm(false)}
          >
            {t('common.action.cancel')}
          </button>
          <button
            type="button"
            className="button button--small button--danger"
            disabled={snapshot.quitBusy}
            onClick={actions.quitApp}
          >
            {snapshot.quitBusy ? (
              <Spinner size={12} />
            ) : (
              <Power size={12} aria-hidden="true" />
            )}
            {t('common.action.quitAndStop')}
          </button>
        </div>
      ) : null}
      <FieldError>{snapshot.quitError}</FieldError>

      <div className="diagnostics-memory-card" data-testid="diagnostics-memory-card">
        <div className="appearance-card-head">
          <Cpu size={14} aria-hidden="true" />
          <span className="appearance-card-title">
            {t('settings.diagnostics.memoryHeading')}
          </span>
        </div>
        <div className="remote-entry-list">
          <div className="remote-entry-row">
            <span className="remote-entry-label">{t('settings.diagnostics.memoryJsHeap')}</span>
            <span className="remote-entry-value">{heapText}</span>
          </div>
          <div className="remote-entry-row">
            <span className="remote-entry-label">{t('settings.diagnostics.memoryDomNodes')}</span>
            <span className="remote-entry-value">{String(memoryStats.domNodes)}</span>
          </div>
          <div className="remote-entry-row">
            <span className="remote-entry-label">
              {t('settings.diagnostics.memoryWindowCap')}
            </span>
            <span className="remote-entry-value">
              {t('settings.diagnostics.memoryWindowCapValue', {
                turns: DEFAULT_TRANSCRIPT_TURN_WINDOW,
              })}
            </span>
          </div>
        </div>
        <div className="diagnostics-memory-actions">
          <button
            type="button"
            className="button button--small button--ghost"
            disabled={trimBusy}
            onClick={() => void handleReleaseCaches()}
          >
            {trimBusy ? <Spinner size={12} /> : <Sparkles size={12} aria-hidden="true" />}
            {t('settings.diagnostics.memoryReleaseBtn')}
          </button>
          <button
            type="button"
            className="button button--small button--ghost"
            onClick={() => {
              setMemoryStats(captureMemoryDiagnostics());
              setTrimNotice('');
            }}
          >
            <RefreshCw size={12} aria-hidden="true" />
            {t('settings.diagnostics.memoryRefreshBtn')}
          </button>
          {trimNotice ? <span className="diagnostics-memory-note">{trimNotice}</span> : null}
        </div>
      </div>

      <div className="settings-shortcuts-card" data-testid="diagnostics-shortcuts-card">
        <div className="appearance-card-head">
          <Keyboard size={14} aria-hidden="true" />
          <span className="appearance-card-title">{t('settings.group.shortcuts')}</span>
          <div className="diagnostics-shortcuts-actions">
            {onOpenQuickWindow ? (
              <button
                type="button"
                className="button button--small button--ghost"
                onClick={onOpenQuickWindow}
              >
                {t('settings.quickWindow.openSection')}
              </button>
            ) : null}
            {onOpenShortcuts ? (
              <button
                type="button"
                className="button button--small button--ghost"
                onClick={onOpenShortcuts}
              >
                {t('settings.shortcuts.openFullPanel')}
              </button>
            ) : null}
          </div>
        </div>
        <p className="settings-note">{t('settings.shortcuts.diagnosticsRedirect')}</p>
      </div>
    </section>
  );
}
