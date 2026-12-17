import * as React from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CalendarClock,
  Download,
  ExternalLink,
  History,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import {
  api,
  ApiError,
  type CodexAutomationCandidate,
  type CreateScheduledTaskRequest,
  type Host,
  type ProviderId,
  type ScheduledTaskRecord,
  type ScheduledTaskRunRecord,
} from '../../lib/api';
import { useT } from '../../i18n/store';
import { Spinner } from '../../components/ui';
import { ScheduleEditorDialog } from './ScheduleEditorDialog';

export interface SchedulesViewProps {
  hosts: Host[];
  onOpenSession: (hostId: string, sessionId: string) => void;
  initialSchedules?: ScheduledTaskRecord[];
  autoLoad?: boolean;
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

function formatStamp(ms: number | null, fallback: string): string {
  if (!ms || !Number.isFinite(ms)) return fallback;
  return new Date(ms).toLocaleString();
}

export function SchedulesView({
  hosts,
  onOpenSession,
  initialSchedules,
  autoLoad = true,
}: SchedulesViewProps) {
  const { t } = useT();
  const [schedules, setSchedules] = useState<ScheduledTaskRecord[]>(initialSchedules ?? []);
  const [loading, setLoading] = useState(autoLoad && initialSchedules === undefined);
  const [error, setError] = useState('');
  const [providerFilter, setProviderFilter] = useState<'all' | ProviderId>('all');
  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<ScheduledTaskRecord | null>(null);
  const [saving, setSaving] = useState(false);
  const [editorError, setEditorError] = useState('');
  const [runningId, setRunningId] = useState<string | null>(null);
  const [expandedRunsId, setExpandedRunsId] = useState<string | null>(null);
  const [runsById, setRunsById] = useState<Record<string, ScheduledTaskRunRecord[]>>({});
  const [runsLoadingId, setRunsLoadingId] = useState<string | null>(null);

  const [importOpen, setImportOpen] = useState(false);
  const [importHostId, setImportHostId] = useState<string>(() => {
    return hosts.find((h) => h.kind === 'local')?.id ?? hosts[0]?.id ?? '';
  });
  const [candidates, setCandidates] = useState<CodexAutomationCandidate[]>([]);
  const [candidatesLoading, setCandidatesLoading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importSummary, setImportSummary] = useState('');

  const hostById = useMemo(() => new Map(hosts.map((h) => [h.id, h])), [hosts]);

  const loadSchedules = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api.schedules();
      setSchedules(res.schedules);
    } catch (cause) {
      setError(errorMessage(cause, t('schedules.error.load')));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (!autoLoad) return;
    void loadSchedules();
  }, [autoLoad, loadSchedules]);

  useEffect(() => {
    if (!importHostId && hosts.length > 0) {
      setImportHostId(hosts.find((h) => h.kind === 'local')?.id ?? hosts[0]!.id);
    }
  }, [hosts, importHostId]);

  const loadCodexCandidates = useCallback(async (targetHostId?: string) => {
    setCandidatesLoading(true);
    setError('');
    try {
      const res = await api.codexAutomations(targetHostId || undefined);
      setCandidates(res.items);
    } catch (cause) {
      setError(errorMessage(cause, t('schedules.error.importDiscover')));
    } finally {
      setCandidatesLoading(false);
    }
  }, [t]);

  const visibleSchedules = useMemo(() => {
    if (providerFilter === 'all') return schedules;
    return schedules.filter((item) => item.provider === providerFilter);
  }, [schedules, providerFilter]);

  const handleSave = async (payload: CreateScheduledTaskRequest, editId?: string) => {
    setSaving(true);
    setEditorError('');
    try {
      if (editId) {
        const res = await api.updateSchedule(editId, payload);
        setSchedules((prev) => prev.map((item) => (item.id === editId ? res.schedule : item)));
      } else {
        const res = await api.createSchedule(payload);
        setSchedules((prev) => [res.schedule, ...prev]);
      }
      setEditorOpen(false);
      setEditing(null);
    } catch (cause) {
      setEditorError(errorMessage(cause, t('schedules.error.save')));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (item: ScheduledTaskRecord) => {
    try {
      const res = await api.updateSchedule(item.id, { enabled: !item.enabled });
      setSchedules((prev) => prev.map((row) => (row.id === item.id ? res.schedule : row)));
    } catch (cause) {
      setError(errorMessage(cause, t('schedules.error.save')));
    }
  };

  const handleRunNow = async (item: ScheduledTaskRecord) => {
    setRunningId(item.id);
    setError('');
    try {
      const res = await api.runScheduleNow(item.id);
      setSchedules((prev) => prev.map((row) => (row.id === item.id ? res.schedule : row)));
      setRunsById((prev) => ({
        ...prev,
        [item.id]: [res.run, ...(prev[item.id] ?? []).filter((r) => r.id !== res.run.id)],
      }));
      setExpandedRunsId(item.id);
    } catch (cause) {
      setError(errorMessage(cause, t('schedules.error.run')));
    } finally {
      setRunningId(null);
    }
  };

  const handleDelete = async (item: ScheduledTaskRecord) => {
    try {
      await api.deleteSchedule(item.id);
      setSchedules((prev) => prev.filter((row) => row.id !== item.id));
    } catch (cause) {
      setError(errorMessage(cause, t('schedules.error.delete')));
    }
  };

  const handleToggleRuns = async (item: ScheduledTaskRecord) => {
    if (expandedRunsId === item.id) {
      setExpandedRunsId(null);
      return;
    }
    setExpandedRunsId(item.id);
    setRunsLoadingId(item.id);
    try {
      const res = await api.scheduleRuns(item.id);
      setRunsById((prev) => ({ ...prev, [item.id]: res.runs }));
    } catch (cause) {
      setError(errorMessage(cause, t('schedules.error.load')));
    } finally {
      setRunsLoadingId(null);
    }
  };

  const handleImportAll = async (ids?: string[]) => {
    setImporting(true);
    setError('');
    setImportSummary('');
    try {
      const res = await api.importCodexAutomations({
        hostId: importHostId || undefined,
        ids,
      });
      setImportSummary(
        t('schedules.import.summary', {
          imported: res.imported,
          updated: res.updated,
          skipped: res.skipped,
        }),
      );
      await loadSchedules();
      await loadCodexCandidates(importHostId);
    } catch (cause) {
      setError(errorMessage(cause, t('schedules.error.importRun')));
    } finally {
      setImporting(false);
    }
  };

  return (
    <section className="schedules-view" data-schedules-view="true">
      <header className="schedules-head">
        <div className="schedules-head__title">
          <div className="schedules-head__icon">
            <CalendarClock size={18} aria-hidden="true" />
          </div>
          <div>
            <h2>{t('schedules.title')}</h2>
            <p>{t('schedules.subtitle')}</p>
          </div>
        </div>
        <div className="schedules-head__actions">
          <button
            type="button"
            className="button button--ghost button--small"
            onClick={() => void loadSchedules()}
            disabled={loading}
          >
            <RefreshCw size={13} aria-hidden="true" />
            <span>{t('common.action.refresh')}</span>
          </button>
          <button
            type="button"
            className="button button--ghost button--small"
            data-schedules-import-toggle="true"
            onClick={() => {
              const next = !importOpen;
              setImportOpen(next);
              if (next) void loadCodexCandidates(importHostId);
            }}
          >
            <Download size={13} aria-hidden="true" />
            <span>{t('schedules.import.button')}</span>
          </button>
          <button
            type="button"
            className="button button--accent button--small"
            data-schedules-create="true"
            disabled={hosts.length === 0}
            onClick={() => {
              setEditing(null);
              setEditorError('');
              setEditorOpen(true);
            }}
          >
            <Plus size={13} aria-hidden="true" />
            <span>{t('schedules.newButton')}</span>
          </button>
        </div>
      </header>

      <div className="schedules-toolbar">
        <div className="segmented" role="group" aria-label={t('schedules.filter.label')}>
          {(['all', 'codex', 'agy', 'claude-code'] as const).map((key) => (
            <button
              key={key}
              type="button"
              className={`segment${providerFilter === key ? ' segment--active' : ''}`}
              aria-pressed={providerFilter === key}
              onClick={() => setProviderFilter(key)}
            >
              {key === 'all' ? t('schedules.filter.all') : key === 'claude-code' ? 'Claude' : key.toUpperCase()}
            </button>
          ))}
        </div>
        <span className="schedules-toolbar__count">
          {t('schedules.count', { count: visibleSchedules.length })}
        </span>
      </div>

      {error ? (
        <div className="schedules-error" role="alert">
          {error}
        </div>
      ) : null}

      {importOpen ? (
        <section className="schedules-import-panel" data-schedules-import-panel="true">
          <div className="schedules-import-panel__head">
            <div>
              <h3>{t('schedules.import.title')}</h3>
              <p>{t('schedules.import.desc')}</p>
            </div>
            <div className="schedules-import-panel__controls">
              {hosts.length > 0 ? (
                <select
                  aria-label={t('schedules.field.host')}
                  value={importHostId}
                  onChange={(e) => {
                    setImportHostId(e.target.value);
                    void loadCodexCandidates(e.target.value);
                  }}
                >
                  {hosts
                    .filter((h) => h.kind === 'local' || h.kind === 'ssh')
                    .map((h) => (
                      <option key={h.id} value={h.id}>
                        {h.name} ({h.kind})
                      </option>
                    ))}
                </select>
              ) : null}
              <button
                type="button"
                className="button button--accent button--small"
                disabled={importing || candidates.length === 0}
                onClick={() => void handleImportAll()}
              >
                {importing ? <Spinner size={12} /> : <Download size={12} aria-hidden="true" />}
                <span>{t('schedules.import.importAll')}</span>
              </button>
            </div>
          </div>

          {importSummary ? (
            <div className="schedules-import-panel__status" role="status">
              {importSummary}
            </div>
          ) : null}

          {candidatesLoading ? (
            <div className="schedules-loading">
              <Spinner size={14} />
              <span>{t('schedules.import.scanning')}</span>
            </div>
          ) : candidates.length === 0 ? (
            <p className="schedules-empty-note">{t('schedules.import.empty')}</p>
          ) : (
            <div className="schedules-import-list">
              {candidates.map((cand) => (
                <article key={cand.id} className="schedules-import-row">
                  <div className="schedules-import-row__main">
                    <div className="schedules-import-row__title">
                      <strong>{cand.name}</strong>
                      <span className="schedules-badge schedules-badge--source">{cand.status}</span>
                      {cand.alreadyImported ? (
                        <span className="schedules-badge schedules-badge--imported">
                          {t('schedules.import.importedBadge')}
                        </span>
                      ) : null}
                    </div>
                    <div className="schedules-import-row__meta">
                      <code>{cand.rrule}</code>
                      {cand.cwds.length > 0 ? <span>{cand.cwds.join(', ')}</span> : null}
                    </div>
                    <p className="schedules-import-row__prompt">{cand.prompt}</p>
                  </div>
                  <button
                    type="button"
                    className="button button--ghost button--small"
                    disabled={importing}
                    onClick={() => void handleImportAll([cand.id])}
                  >
                    {cand.alreadyImported
                      ? t('schedules.import.resyncOne')
                      : t('schedules.import.importOne')}
                  </button>
                </article>
              ))}
            </div>
          )}
        </section>
      ) : null}

      {loading ? (
        <div className="schedules-loading">
          <Spinner size={16} />
          <span>{t('schedules.loading')}</span>
        </div>
      ) : visibleSchedules.length === 0 ? (
        <div className="schedules-empty">
          <CalendarClock size={26} aria-hidden="true" />
          <h3>{t('schedules.emptyTitle')}</h3>
          <p>{t('schedules.emptyDesc')}</p>
        </div>
      ) : (
        <div className="schedules-list">
          {visibleSchedules.map((item) => {
            const host = hostById.get(item.hostId);
            const isExpanded = expandedRunsId === item.id;
            const runs = runsById[item.id] ?? [];
            return (
              <article
                key={item.id}
                className={`schedule-card${item.enabled ? '' : ' schedule-card--paused'}`}
                data-schedule-id={item.id}
              >
                <div className="schedule-card__top">
                  <div className="schedule-card__identity">
                    <div className="schedule-card__badges">
                      <span className={`provider-pill provider-pill--${item.provider}`}>
                        {item.provider}
                      </span>
                      <span className="schedules-badge schedules-badge--source">
                        {item.source === 'codex-import'
                          ? t('schedules.source.codexImport')
                          : t('schedules.source.sovrel')}
                      </span>
                      {item.lastStatus ? (
                        <span className={`schedules-status schedules-status--${item.lastStatus}`}>
                          {item.lastStatus}
                        </span>
                      ) : null}
                    </div>
                    <h3>{item.name}</h3>
                  </div>

                  <button
                    type="button"
                    className={`toggle${item.enabled ? ' is-on' : ''}`}
                    aria-pressed={item.enabled}
                    aria-label={t('schedules.toggleLabel', { name: item.name })}
                    onClick={() => void handleToggleEnabled(item)}
                  >
                    <span className="toggle-knob" aria-hidden="true" />
                  </button>
                </div>

                <p className="schedule-card__prompt">{item.prompt}</p>

                <div className="schedule-card__meta">
                  <span>
                    {t('schedules.meta.host')}: <strong>{host?.name ?? item.hostId}</strong>
                  </span>
                  {item.cwd ? (
                    <span>
                      {t('schedules.meta.cwd')}: <code>{item.cwd}</code>
                    </span>
                  ) : null}
                  <span>
                    {t('schedules.meta.spec')}: <code>{item.scheduleKind.toUpperCase()}: {item.scheduleExpr.replace(/^RRULE:/i, '')}</code> (
                    {item.timezone})
                  </span>
                  <span>
                    {t('schedules.meta.nextRun')}:{' '}
                    {item.enabled
                      ? formatStamp(item.nextRunAt, t('schedules.meta.unscheduled'))
                      : t('schedules.meta.paused')}
                  </span>
                  <span>
                    {t('schedules.meta.lastRun')}:{' '}
                    {formatStamp(item.lastRunAt, t('schedules.meta.never'))}
                  </span>
                </div>

                <div className="schedule-card__actions">
                  <button
                    type="button"
                    className="button button--accent button--small"
                    disabled={runningId === item.id}
                    onClick={() => void handleRunNow(item)}
                  >
                    {runningId === item.id ? <Spinner size={12} /> : <Play size={12} aria-hidden="true" />}
                    <span>{t('schedules.action.runNow')}</span>
                  </button>
                  <button
                    type="button"
                    className="button button--ghost button--small"
                    aria-label={t('schedules.action.history')}
                    title={t('schedules.action.history')}
                    onClick={() => void handleToggleRuns(item)}
                  >
                    <History size={15} aria-hidden="true" />
                    <span className="schedule-card__secondary-label">{t('schedules.action.history')}</span>
                  </button>
                  {item.lastSessionId ? (
                    <button
                      type="button"
                      className="button button--ghost button--small"
                      onClick={() => onOpenSession(item.hostId, item.lastSessionId!)}
                    >
                      <ExternalLink size={12} aria-hidden="true" />
                      <span>{t('schedules.action.openSession')}</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="button button--ghost button--small"
                    aria-label={t('common.action.edit')}
                    title={t('common.action.edit')}
                    onClick={() => {
                      setEditing(item);
                      setEditorError('');
                      setEditorOpen(true);
                    }}
                  >
                    <Pencil size={15} aria-hidden="true" />
                    <span className="schedule-card__secondary-label">{t('common.action.edit')}</span>
                  </button>
                  <button
                    type="button"
                    className="button button--ghost button--small schedule-card__delete"
                    aria-label={t('common.action.delete')}
                    title={t('common.action.delete')}
                    onClick={() => void handleDelete(item)}
                  >
                    <Trash2 size={12} aria-hidden="true" />
                  </button>
                </div>

                {isExpanded ? (
                  <div className="schedule-runs" data-schedule-runs={item.id}>
                    {runsLoadingId === item.id ? (
                      <div className="schedules-loading">
                        <Spinner size={12} />
                        <span>{t('schedules.runs.loading')}</span>
                      </div>
                    ) : runs.length === 0 ? (
                      <p className="schedules-empty-note">{t('schedules.runs.empty')}</p>
                    ) : (
                      runs.map((run) => (
                        <div key={run.id} className="schedule-run-row">
                          <span className={`schedules-status schedules-status--${run.status}`}>
                            {run.status}
                          </span>
                          <span className="schedules-badge schedules-badge--source">
                            {run.trigger}
                          </span>
                          <span className="schedule-run-row__time">
                            {formatStamp(run.startedAt, '')}
                          </span>
                          <span className="schedule-run-row__detail">
                            {run.error || run.summary || run.sessionId || ''}
                          </span>
                          {run.sessionId ? (
                            <button
                              type="button"
                              className="button button--ghost button--small"
                              onClick={() => onOpenSession(run.hostId, run.sessionId!)}
                            >
                              <ExternalLink size={12} aria-hidden="true" />
                              <span>{t('schedules.action.openSession')}</span>
                            </button>
                          ) : null}
                        </div>
                      ))
                    )}
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      )}

      <ScheduleEditorDialog
        open={editorOpen}
        hosts={hosts}
        initial={editing}
        saving={saving}
        error={editorError}
        onClose={() => {
          setEditorOpen(false);
          setEditing(null);
        }}
        onSave={handleSave}
      />
    </section>
  );
}
