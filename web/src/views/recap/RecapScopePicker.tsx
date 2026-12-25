import { useState } from 'react';
import { useT } from '../../i18n/store';
import '../../i18n/recapCatalogs';
import {
  previewRecapCollection,
  type PreviewRecapCollectionInput,
  type RecapCollectionPreview,
  type RecapHostCoverage,
  type RecapScopeConfig,
  type RecapScopeMode,
} from '../../lib/api/recap';

export interface RecapScopePickerProps {
  scope: RecapScopeConfig;
  onScopeChange: (next: RecapScopeConfig) => void;
  dateKey: string;
  onDateKeyChange: (next: string) => void;
  timeZone: string;
  onTimeZoneChange: (next: string) => void;
  cutoverHour: number;
  onCutoverHourChange: (next: number) => void;
  hosts: Array<{ id: string; name: string }>;
  workspaces: Array<{ id: string; label: string }>;
  providers?: string[];
  preview?: RecapCollectionPreview | null;
  onPreview?: (input: PreviewRecapCollectionInput) => Promise<RecapCollectionPreview>;
  onPreviewLoaded?: (preview: RecapCollectionPreview) => void;
  loading?: boolean;
  error?: string | null;
}

const DEFAULT_PROVIDERS = ['codex', 'claude-code', 'agy', 'paseo', 'direct-model'];

function toggleInList(list: string[], value: string): string[] {
  return list.includes(value) ? list.filter((item) => item !== value) : [...list, value];
}

export function RecapScopePicker({
  scope,
  onScopeChange,
  dateKey,
  onDateKeyChange,
  timeZone,
  onTimeZoneChange,
  cutoverHour,
  onCutoverHourChange,
  hosts,
  workspaces,
  providers = DEFAULT_PROVIDERS,
  preview: controlledPreview,
  onPreview = previewRecapCollection,
  onPreviewLoaded,
  loading: controlledLoading,
  error: controlledError,
}: RecapScopePickerProps) {
  const { t } = useT();
  const [localPreview, setLocalPreview] = useState<RecapCollectionPreview | null>(null);
  const [localLoading, setLocalLoading] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const preview = controlledPreview !== undefined ? controlledPreview : localPreview;
  const loading = controlledLoading ?? localLoading;
  const error = controlledError !== undefined ? controlledError : localError;

  const setMode = (mode: RecapScopeMode) => {
    onScopeChange({ ...scope, mode });
  };

  const handlePreviewClick = async () => {
    setLocalLoading(true);
    setLocalError(null);
    try {
      const result = await onPreview({ dateKey, timeZone, cutoverHour, scope });
      setLocalPreview(result);
      onPreviewLoaded?.(result);
    } catch (err) {
      setLocalError(err instanceof Error && err.message ? err.message : t('recap.scope.previewError'));
    } finally {
      setLocalLoading(false);
    }
  };

  const coverageStatusLabel = (status: RecapHostCoverage['status']): string => {
    if (status === 'collected') return t('recap.scope.statusCollected');
    if (status === 'offline') return t('recap.scope.statusOffline');
    if (status === 'error') return t('recap.scope.statusError');
    return t('recap.scope.statusExcluded');
  };

  const coverageReasonLabel = (entry: RecapHostCoverage): string | null => {
    if (entry.reason === 'host_excluded') return t('recap.scope.reasonHostExcluded');
    if (entry.reason === 'host_disabled') return t('recap.scope.reasonHostDisabled');
    if (entry.reason === 'not_selected') return t('recap.scope.reasonNotSelected');
    if (entry.reason === 'source_disabled') return t('recap.scope.reasonSourceDisabled');
    if (entry.reason === 'host_offline') return t('recap.scope.reasonHostOffline');
    if (entry.reason === 'provider_error') return t('recap.scope.reasonProviderError');
    return entry.error ?? null;
  };

  const originLabel = (origin: string): string => {
    if (origin === 'recap_self') return t('recap.scope.originRecapSelf');
    if (origin === 'external') return t('recap.scope.originExternal');
    return t('recap.scope.originSovrel');
  };

  return (
    <section className="recap-scope-picker" data-recap-scope-picker="true">
      <div className="recap-scope-header">
        <h3 className="recap-scope-title">{t('recap.scope.heading')}</h3>
        <button
          type="button"
          className="recap-scope-preview-btn"
          data-recap-preview-btn="true"
          disabled={loading}
          onClick={() => void handlePreviewClick()}
        >
          {loading ? t('recap.scope.previewLoading') : t('recap.scope.previewAction')}
        </button>
      </div>

      <div className="recap-scope-section">
        <span className="recap-scope-label">{t('recap.scope.modeLabel')}</span>
        <div className="recap-scope-segmented" role="group" aria-label={t('recap.scope.modeLabel')}>
          <button
            type="button"
            data-recap-mode="sovrel_only"
            aria-pressed={scope.mode === 'sovrel_only'}
            className={`recap-scope-mode-btn${scope.mode === 'sovrel_only' ? ' recap-scope-mode-btn--active' : ''}`}
            onClick={() => setMode('sovrel_only')}
          >
            {t('recap.scope.modeSovrelOnly')}
          </button>
          <button
            type="button"
            data-recap-mode="all_hosts"
            aria-pressed={scope.mode === 'all_hosts'}
            className={`recap-scope-mode-btn${scope.mode === 'all_hosts' ? ' recap-scope-mode-btn--active' : ''}`}
            onClick={() => setMode('all_hosts')}
          >
            {t('recap.scope.modeAllHosts')}
          </button>
        </div>
        {scope.mode === 'all_hosts' ? (
          <span className="recap-scope-muted">{t('recap.scope.modeAllHostsHint')}</span>
        ) : null}
      </div>

      <div className="recap-scope-section">
        <span className="recap-scope-label">{t('recap.scope.sourcesLabel')}</span>
        <div className="recap-scope-row">
          {scope.mode === 'sovrel_only' ? (
            <label className="recap-scope-check">
              <input
                type="checkbox"
                data-recap-source="sovrelCli"
                checked={scope.includeSovrelCli}
                onChange={(e) => onScopeChange({ ...scope, includeSovrelCli: e.target.checked })}
              />
              <span>{t('recap.scope.includeSovrelCli')}</span>
            </label>
          ) : null}
          <label className="recap-scope-check">
            <input
              type="checkbox"
              data-recap-source="directModels"
              checked={scope.includeDirectModels}
              onChange={(e) => onScopeChange({ ...scope, includeDirectModels: e.target.checked })}
            />
            <span>{t('recap.scope.includeDirectModels')}</span>
          </label>
          <label className="recap-scope-check">
            <input
              type="checkbox"
              data-recap-source="meetings"
              checked={scope.includeMeetings}
              onChange={(e) => onScopeChange({ ...scope, includeMeetings: e.target.checked })}
            />
            <span>{t('recap.scope.includeMeetings')}</span>
          </label>
        </div>
      </div>

      <div className="recap-scope-section">
        <span className="recap-scope-label">{t('recap.scope.windowLabel')}</span>
        <div className="recap-scope-grid">
          <label className="recap-scope-field">
            <span className="recap-scope-muted">{t('recap.scope.dateLabel')}</span>
            <input
              type="date"
              className="recap-scope-input"
              data-recap-date="true"
              value={dateKey}
              onChange={(e) => onDateKeyChange(e.target.value)}
            />
          </label>
          <label className="recap-scope-field">
            <span className="recap-scope-muted">{t('recap.scope.timeZoneLabel')}</span>
            <input
              type="text"
              className="recap-scope-input"
              data-recap-timezone="true"
              placeholder={t('recap.scope.timeZonePlaceholder')}
              value={timeZone}
              onChange={(e) => onTimeZoneChange(e.target.value)}
            />
          </label>
          <label className="recap-scope-field">
            <span className="recap-scope-muted">{t('recap.scope.cutoverHourLabel')}</span>
            <input
              type="number"
              min={0}
              max={12}
              step={1}
              className="recap-scope-input"
              data-recap-cutover="true"
              value={cutoverHour}
              onChange={(e) => onCutoverHourChange(Math.max(0, Math.min(12, Math.trunc(Number(e.target.value) || 0))))}
            />
          </label>
        </div>
      </div>

      <div className="recap-scope-section">
        <span className="recap-scope-label">{t('recap.scope.exclusionsLabel')}</span>
        <div className="recap-scope-row">
          <label className="recap-scope-check">
            <input
              type="checkbox"
              data-recap-exclude="recapSelf"
              checked={scope.excludeRecapSelf}
              onChange={(e) => onScopeChange({ ...scope, excludeRecapSelf: e.target.checked })}
            />
            <span>{t('recap.scope.excludeRecapSelf')}</span>
          </label>
          <label className="recap-scope-check">
            <input
              type="checkbox"
              data-recap-exclude="sideChats"
              checked={scope.excludeSideChats}
              onChange={(e) => onScopeChange({ ...scope, excludeSideChats: e.target.checked })}
            />
            <span>{t('recap.scope.excludeSideChats')}</span>
          </label>
        </div>
      </div>

      <div className="recap-scope-section">
        <span className="recap-scope-label">{t('recap.scope.providersFilterLabel')}</span>
        <div className="recap-scope-row">
          {providers.map((provider) => (
            <label key={provider} className="recap-scope-check">
              <input
                type="checkbox"
                data-recap-provider={provider}
                checked={scope.providers.includes(provider)}
                onChange={() =>
                  onScopeChange({ ...scope, providers: toggleInList(scope.providers, provider) })
                }
              />
              <span>{provider}</span>
            </label>
          ))}
        </div>
      </div>

      <div className="recap-scope-section">
        <span className="recap-scope-label">{t('recap.scope.hostsFilterLabel')}</span>
        {hosts.length === 0 ? (
          <span className="recap-scope-muted">{t('recap.scope.noHosts')}</span>
        ) : (
          <div className="recap-scope-row">
            {hosts.map((host) => (
              <label key={host.id} className="recap-scope-check">
                <input
                  type="checkbox"
                  data-recap-exclude-host={host.id}
                  checked={scope.excludeHostIds.includes(host.id)}
                  onChange={() =>
                    onScopeChange({
                      ...scope,
                      excludeHostIds: toggleInList(scope.excludeHostIds, host.id),
                    })
                  }
                />
                <span>{host.name}</span>
              </label>
            ))}
          </div>
        )}
      </div>

      <div className="recap-scope-section">
        <span className="recap-scope-label">{t('recap.scope.workspacesFilterLabel')}</span>
        {workspaces.length === 0 ? (
          <span className="recap-scope-muted">{t('recap.scope.noWorkspaces')}</span>
        ) : (
          <div className="recap-scope-row">
            {workspaces.map((ws) => (
              <label key={ws.id} className="recap-scope-check">
                <input
                  type="checkbox"
                  data-recap-exclude-workspace={ws.id}
                  checked={scope.excludeWorkspaceIds.includes(ws.id)}
                  onChange={() =>
                    onScopeChange({
                      ...scope,
                      excludeWorkspaceIds: toggleInList(scope.excludeWorkspaceIds, ws.id),
                    })
                  }
                />
                <span>{ws.label}</span>
              </label>
            ))}
          </div>
        )}
      </div>

      {error ? (
        <div className="recap-scope-error" role="alert">
          {error}
        </div>
      ) : null}

      {preview ? (
        <div className="recap-scope-section" data-recap-preview-results="true">
          <div className="recap-scope-muted">
            {t('recap.scope.windowMeta', {
              start: preview.window.windowStartIso,
              end: preview.window.windowEndIso,
              hours: preview.window.durationHours,
            })}
          </div>

          <div className="recap-scope-section">
            <span className="recap-scope-label">{t('recap.scope.breakdownHeading')}</span>
            <div className="recap-scope-stats">
              <div className="recap-scope-stat">
                <span className="recap-scope-muted">{t('recap.scope.statSovrelCli')}</span>
                <strong>{preview.breakdown.sovrelCli}</strong>
              </div>
              <div className="recap-scope-stat">
                <span className="recap-scope-muted">{t('recap.scope.statDirectModels')}</span>
                <strong>{preview.breakdown.directModels}</strong>
              </div>
              <div className="recap-scope-stat">
                <span className="recap-scope-muted">{t('recap.scope.statMeetings')}</span>
                <strong>{preview.breakdown.meetings}</strong>
              </div>
              <div className="recap-scope-stat">
                <span className="recap-scope-muted">{t('recap.scope.statExternal')}</span>
                <strong>{preview.breakdown.externalSessions}</strong>
              </div>
              <div className="recap-scope-stat">
                <span className="recap-scope-muted">{t('recap.scope.statApproximate')}</span>
                <strong>{preview.breakdown.approximateCount}</strong>
              </div>
              <div className="recap-scope-stat">
                <span className="recap-scope-muted">{t('recap.scope.statExcludedRecapSelf')}</span>
                <strong>{preview.breakdown.excludedRecapSelf}</strong>
              </div>
              <div className="recap-scope-stat">
                <span className="recap-scope-muted">{t('recap.scope.statExcludedSideChats')}</span>
                <strong>{preview.breakdown.excludedSideChats}</strong>
              </div>
            </div>
          </div>

          <div className="recap-scope-section">
            <span className="recap-scope-label">{t('recap.scope.hostCoverageHeading')}</span>
            <ul className="recap-scope-list">
              {preview.hostCoverage.map((entry) => {
                const reason = coverageReasonLabel(entry);
                return (
                  <li key={entry.hostId} className="recap-scope-item" data-recap-host-status={entry.status}>
                    <div className="recap-scope-row">
                      <strong>{entry.hostName}</strong>
                      <span className={`recap-scope-badge recap-scope-badge--${entry.status}`}>
                        {coverageStatusLabel(entry.status)}
                      </span>
                      <span className="recap-scope-muted">
                        {t('recap.scope.hostCount', { count: entry.sessionCount })}
                      </span>
                      {entry.approximateCount > 0 ? (
                        <span className="recap-scope-muted">
                          {t('recap.scope.hostApprox', { count: entry.approximateCount })}
                        </span>
                      ) : null}
                    </div>
                    {reason ? <span className="recap-scope-muted">{reason}</span> : null}
                  </li>
                );
              })}
            </ul>
          </div>

          <div className="recap-scope-section">
            <span className="recap-scope-label">
              {t('recap.scope.sessionsHeading', { count: preview.sessions.length })}
            </span>
            {preview.sessions.length === 0 ? (
              <span className="recap-scope-muted">{t('recap.scope.sessionsEmpty')}</span>
            ) : (
              <ul className="recap-scope-list">
                {preview.sessions.map((session) => (
                  <li key={session.identityKey} className="recap-scope-item" data-recap-session={session.sessionId}>
                    <div className="recap-scope-row">
                      <strong>{session.title}</strong>
                      <span className="recap-scope-badge recap-scope-badge--excluded">
                        {session.provider}
                      </span>
                      <span className="recap-scope-badge recap-scope-badge--excluded">
                        {originLabel(session.origin)}
                      </span>
                      {session.timestampApproximate ? (
                        <span className="recap-scope-badge recap-scope-badge--offline">
                          {t('recap.scope.approxBadge')}
                        </span>
                      ) : null}
                    </div>
                    <div className="recap-scope-row recap-scope-muted">
                      <span>{session.hostName}</span>
                      <span>{t('recap.scope.turnsCount', { count: session.turnCount })}</span>
                      {session.cwdLabel ? <span>{session.cwdLabel}</span> : null}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {preview.meetings.length > 0 ? (
            <div className="recap-scope-section">
              <span className="recap-scope-label">
                {t('recap.scope.meetingsHeading', { count: preview.meetings.length })}
              </span>
              <ul className="recap-scope-list">
                {preview.meetings.map((meeting) => (
                  <li key={meeting.id} className="recap-scope-item" data-recap-meeting={meeting.id}>
                    <div className="recap-scope-row">
                      <strong>{meeting.title}</strong>
                      <span className="recap-scope-muted">
                        {t('recap.scope.meetingSegments', { count: meeting.segmentCount })}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {preview.warnings.length > 0 ? (
            <div className="recap-scope-section">
              <span className="recap-scope-label">{t('recap.scope.warningsHeading')}</span>
              <ul className="recap-scope-list">
                {preview.warnings.map((warning, idx) => (
                  <li key={`${idx}-${warning.slice(0, 16)}`} className="recap-scope-muted">
                    {warning}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
