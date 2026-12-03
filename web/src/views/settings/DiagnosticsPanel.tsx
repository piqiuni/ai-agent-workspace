import { FolderOpen, Power, RefreshCw, Wrench } from 'lucide-react';
import { FieldError, Spinner } from '../../components/ui';
import type { SettingsPanelProps } from './view';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';

export function DiagnosticsPanel({ snapshot, actions }: SettingsPanelProps) {
  const { t } = useT();
  return (
    <section className="settings-section" data-settings-section="diagnostics">
      <div className="settings-section-head">
        <Wrench size={13} aria-hidden="true" />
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
            className="button button--small button--danger"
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
    </section>
  );
}
