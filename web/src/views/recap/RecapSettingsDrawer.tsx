import { useEffect, useState } from 'react';
import { useT } from '../../i18n/store';
import '../../i18n/recapCatalogs';
import '../../i18n/recapMirrorCatalogs';
import type { HostProviderCapability, ModelInfo } from '../../lib/api/types';
import type { RecapCliProvider, RecapSettings } from '../../lib/api/recap';
import { RecapMirrorAndExecutorSettings } from './RecapMirrorAndExecutorSettings';
import type { RecapScheduleRecord, UpdateRecapScheduleInput } from '../../lib/api/recapSchedule';
import { RecapScheduleSection } from './RecapScheduleSection';
import { RecapScopePicker } from './RecapScopePicker';

export interface RecapSettingsDrawerProps {
  settings: RecapSettings;
  dateKey: string;
  onDateKeyChange: (next: string) => void;
  hosts: Array<{ id: string; name: string }>;
  workspaces: Array<{ id: string; label: string }>;
  autoLoad?: boolean;
  initialProviderCapabilities?: readonly HostProviderCapability[];
  initialHostModels?: readonly ModelInfo[];
  saving?: boolean;
  message?: string | null;
  error?: string | null;
  onSave: (next: RecapSettings) => void | Promise<void>;
  onClose: () => void;
  schedule?: RecapScheduleRecord | null;
  savingSchedule?: boolean;
  scheduleMessage?: string | null;
  scheduleError?: string | null;
  onSaveSchedule?: (input: UpdateRecapScheduleInput) => void | Promise<void>;
}

const CLI_PROVIDERS: readonly RecapCliProvider[] = ['codex', 'claude-code', 'agy'];

export function RecapSettingsDrawer({
  settings,
  dateKey,
  onDateKeyChange,
  hosts,
  workspaces,
  autoLoad = true,
  initialProviderCapabilities = [],
  initialHostModels = [],
  saving = false,
  message = null,
  error = null,
  onSave,
  onClose,
  schedule = null,
  savingSchedule = false,
  scheduleMessage = null,
  scheduleError = null,
  onSaveSchedule,
}: RecapSettingsDrawerProps) {
  const { t } = useT();
  const [draft, setDraft] = useState<RecapSettings>(settings);

  useEffect(() => {
    setDraft(settings);
  }, [settings]);

  return (
    <aside className="recap-settings-drawer" data-recap-settings-drawer="true" aria-label={t('recap.settings.title')}>
      <div className="recap-card-header">
        <div className="recap-meta-row">
          <h3 className="recap-card-title">{t('recap.settings.title')}</h3>
          <span className="recap-scope-badge recap-scope-badge--collected">
            {t('recap.settings.readOnlyBadge')}
          </span>
        </div>
        <button type="button" className="recap-btn" onClick={onClose}>
          {t('recap.settings.close')}
        </button>
      </div>

      <div className="recap-scope-grid">
        <label className="recap-scope-field">
          <span className="recap-scope-label">{t('recap.settings.executorLabel')}</span>
          <select
            className="recap-scope-input"
            data-recap-executor-select="true"
            value={draft.executorKind}
            onChange={(e) =>
              setDraft({ ...draft, executorKind: e.target.value as RecapSettings['executorKind'] })
            }
          >
            <option value="cli-agent">{t('recap.settings.executorCliAgent')}</option>
            <option value="direct-model">{t('recap.mirror.executorDirectModel')}</option>
          </select>
        </label>

        {draft.executorKind === 'cli-agent' ? (
          <>
            <label className="recap-scope-field">
              <span className="recap-scope-label">{t('recap.settings.hostLabel')}</span>
              <select
                className="recap-scope-input"
                data-recap-host-select="true"
                value={draft.cliHostId ?? ''}
                onChange={(e) => setDraft({ ...draft, cliHostId: e.target.value || null })}
              >
                <option value="">{t('recap.settings.hostAuto')}</option>
                {hosts.map((host) => (
                  <option key={host.id} value={host.id}>{host.name}</option>
                ))}
              </select>
            </label>

            <label className="recap-scope-field">
              <span className="recap-scope-label">{t('recap.settings.providerLabel')}</span>
              <select
                className="recap-scope-input"
                data-recap-provider-select="true"
                value={draft.cliProvider}
                onChange={(e) => {
                  const nextProvider = e.target.value as RecapCliProvider;
                  setDraft({
                    ...draft,
                    cliProvider: nextProvider,
                    cliModel: nextProvider === draft.cliProvider ? draft.cliModel : null,
                  });
                }}
              >
                {CLI_PROVIDERS.map((provider) => (
                  <option key={provider} value={provider}>{provider}</option>
                ))}
              </select>
            </label>
          </>
        ) : null}

        <label className="recap-scope-field">
          <span className="recap-scope-label">{t('recap.settings.timeoutLabel')}</span>
          <input
            type="number"
            min={5}
            max={600}
            className="recap-scope-input"
            data-recap-timeout-input="true"
            value={Math.round(draft.timeoutMs / 1000)}
            onChange={(e) => {
              const sec = Math.max(5, Math.min(600, Math.round(Number(e.target.value) || 120)));
              setDraft({ ...draft, timeoutMs: sec * 1000 });
            }}
          />
        </label>

        {draft.executorKind === 'cli-agent' ? (
          <label className="recap-scope-field">
            <span className="recap-scope-label">{t('recap.settings.effortLabel')}</span>
            <input
              type="text"
              className="recap-scope-input"
              placeholder={t('recap.settings.effortPlaceholder')}
              value={draft.cliEffort ?? ''}
              onChange={(e) => setDraft({ ...draft, cliEffort: e.target.value || null })}
            />
          </label>
        ) : null}
      </div>

      <RecapMirrorAndExecutorSettings
        draft={draft}
        onDraftChange={setDraft}
        hosts={hosts}
        autoLoad={autoLoad}
        initialProviderCapabilities={initialProviderCapabilities}
        initialHostModels={initialHostModels}
      />

      <label className="recap-scope-field">
        <span className="recap-scope-label">{t('recap.settings.promptLabel')}</span>
        <textarea
          className="recap-notes-textarea"
          data-recap-prompt-template="true"
          value={draft.promptTemplate}
          onChange={(e) => setDraft({ ...draft, promptTemplate: e.target.value })}
        />
      </label>

      <RecapScopePicker
        scope={draft.scope}
        onScopeChange={(scope) => setDraft({ ...draft, scope })}
        dateKey={dateKey}
        onDateKeyChange={onDateKeyChange}
        timeZone={draft.timeZone}
        onTimeZoneChange={(timeZone) => setDraft({ ...draft, timeZone })}
        cutoverHour={draft.cutoverHour}
        onCutoverHourChange={(cutoverHour) => setDraft({ ...draft, cutoverHour })}
        hosts={hosts}
        workspaces={workspaces}
      />

      <div className="recap-meta-row">
        <button
          type="button"
          className="recap-btn recap-btn--primary"
          data-recap-settings-save="true"
          disabled={saving}
          onClick={() => void onSave(draft)}
        >
          {saving ? t('recap.settings.saving') : t('recap.settings.save')}
        </button>
        {message ? <span className="recap-scope-muted">{message}</span> : null}
        {error ? <span className="recap-scope-error" role="alert">{error}</span> : null}
      </div>

      {schedule && onSaveSchedule ? (
        <RecapScheduleSection
          schedule={schedule}
          saving={savingSchedule}
          message={scheduleMessage}
          error={scheduleError}
          onSave={onSaveSchedule}
        />
      ) : null}
    </aside>
  );
}
