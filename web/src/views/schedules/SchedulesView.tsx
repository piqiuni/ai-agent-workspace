import * as React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CalendarClock,
  Download,
  ExternalLink,
  History,
  Bot,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Sparkles,
  SquareTerminal,
  Trash2,
} from 'lucide-react';
import {
  api,
  ApiError,
  type CreateScheduledTaskRequest,
  type Host,
  type ProviderId,
  type ScheduledTaskRecord,
  type ScheduledTaskRunRecord,
} from '../../lib/api';
import { useT } from '../../i18n/store';
import { Spinner } from '../../components/ui';
import { ScheduleEditorDialog } from './ScheduleEditorDialog';
import { ScheduleConfirmation, type ScheduleReview } from './ScheduleConfirmation';
import { SCHEDULE_STARTER_TEMPLATES } from './scheduleTemplates';

const PROVIDER_TAB_LABEL = { codex: 'Codex', agy: 'AGY', 'claude-code': 'Claude' } as const;
const PROVIDER_ICON = { codex: SquareTerminal, agy: Sparkles, 'claude-code': Bot } as const;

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
  const [prefill, setPrefill] = useState<Partial<CreateScheduledTaskRequest> | null>(null);
  const [saving, setSaving] = useState(false);
  const [editorError, setEditorError] = useState('');
  const [pending, setPending] = useState<Record<string, 'run' | 'toggle' | 'delete'>>({});
  const listRevision = useRef(0);
  const historyRevision = useRef(0);
  const runFocus = useRef(0);
  const [expandedRunsId, setExpandedRunsId] = useState<string | null>(null);
  const [runsById, setRunsById] = useState<Record<string, ScheduledTaskRunRecord[]>>({});
  const [runsLoadingId, setRunsLoadingId] = useState<string | null>(null);

  const [importOpen, setImportOpen] = useState(false);
  const [review, setReview] = useState<ScheduleReview | null>(null);
  const importHosts = hosts.filter(h => h.enabled !== false && (h.kind === 'local' || h.kind === 'ssh'));
  const [importHostId, setImportHostId] = useState('');
  const hostAvailable = importHosts.some(h => h.id === importHostId);
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof api.codexAutomations>> | null>(null);
  const candidates = hostAvailable && preview?.hostId === importHostId ? preview.items : [];
  const [scan, setScan] = useState(0);
  const [candidatesLoading, setCandidatesLoading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importSummary, setImportSummary] = useState('');

  const hostById = useMemo(() => new Map(hosts.map((h) => [h.id, h])), [hosts]);

  const loadSchedules = useCallback(async () => {
    const revision = ++listRevision.current;
    setLoading(true);
    setError('');
    try {
      const res = await api.schedules();
      if (revision === listRevision.current) setSchedules(res.schedules);
    } catch (cause) {
      if (revision === listRevision.current) setError(errorMessage(cause, t('schedules.error.load')));
    } finally {
      if (revision === listRevision.current) setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (!autoLoad) return;
    void loadSchedules();
  }, [autoLoad, loadSchedules]);

  useEffect(() => {
    setPreview(null);
    if (!importOpen || !hostAvailable) {
      setCandidatesLoading(false);
      return;
    }
    let active = true;
    setCandidatesLoading(true);
    void api.codexAutomations(importHostId).then(res => {
      if (!active) return;
      if (res.hostId !== importHostId || !res.previewVersion) {
        setError(t('schedules.import.stale'));
        return;
      }
      setPreview(res);
    }).catch(cause => {
      if (active) setError(errorMessage(cause, t('schedules.error.importDiscover')));
    }).finally(() => {
      if (active) setCandidatesLoading(false);
    });
    return () => { active = false; };
  }, [importOpen, importHostId, hostAvailable, scan, t]);

  const finishAction = (id: string) => setPending(prev => {
    const next = { ...prev };
    delete next[id];
    return next;
  });

  const visibleSchedules = useMemo(() => {
    if (providerFilter === 'all') return schedules;
    return schedules.filter((item) => item.provider === providerFilter);
  }, [schedules, providerFilter]);

  const handleSave = async (payload: CreateScheduledTaskRequest, editId?: string) => {
    if (saving) return;
    setSaving(true);
    setEditorError('');
    try {
      if (editId) {
        const res = await api.updateSchedule(editId, payload);
        setSchedules((prev) => prev.map((item) => (item.id === editId ? res.schedule : item)));
      } else {
        const res = await api.createSchedule(payload);
        setSchedules((prev) => [res.schedule, ...prev.filter(row => row.id !== res.schedule.id)]);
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
    setPending(prev => ({ ...prev, [item.id]: 'toggle' }));
    try {
      const res = await api.updateSchedule(item.id, { enabled: !item.enabled });
      setSchedules((prev) => prev.map((row) => (row.id === item.id ? res.schedule : row)));
    } catch (cause) {
      setError(errorMessage(cause, t('schedules.error.save')));
    } finally {
      finishAction(item.id);
    }
  };

  const handleRunNow = async (item: ScheduledTaskRecord) => {
    const focus = ++runFocus.current;
    setPending(prev => ({ ...prev, [item.id]: 'run' }));
    setError('');
    try {
      const res = await api.runScheduleNow(item.id);
      setSchedules((prev) => prev.map((row) => (row.id === item.id ? res.schedule : row)));
      setRunsById((prev) => ({
        ...prev,
        [item.id]: [res.run, ...(prev[item.id] ?? []).filter((r) => r.id !== res.run.id)],
      }));
      if (focus === runFocus.current) {
        historyRevision.current++;
        setRunsLoadingId(null);
        setExpandedRunsId(item.id);
      }
    } catch (cause) {
      setError(errorMessage(cause, t('schedules.error.run')));
    } finally {
      finishAction(item.id);
    }
  };

  const handleDelete = async (item: ScheduledTaskRecord) => {
    setPending(prev => ({ ...prev, [item.id]: 'delete' }));
    try {
      await api.deleteSchedule(item.id);
      setSchedules((prev) => prev.filter((row) => row.id !== item.id));
    } catch (cause) {
      setError(errorMessage(cause, t('schedules.error.delete')));
    } finally {
      finishAction(item.id);
    }
  };

  const handleToggleRuns = async (item: ScheduledTaskRecord) => {
    runFocus.current++;
    const revision = ++historyRevision.current;
    if (expandedRunsId === item.id) {
      setExpandedRunsId(null);
      return;
    }
    setExpandedRunsId(item.id);
    setRunsLoadingId(item.id);
    try {
      const res = await api.scheduleRuns(item.id);
      if (revision !== historyRevision.current) return;
      setRunsById((prev) => ({ ...prev, [item.id]: res.runs }));
    } catch (cause) {
      if (revision === historyRevision.current) setError(errorMessage(cause, t('schedules.error.load')));
    } finally {
      if (revision === historyRevision.current) setRunsLoadingId(null);
    }
  };

  const busy = Object.keys(pending).length > 0 || saving || importing;
  const canImport = !busy && !loading && !candidatesLoading && candidates.length > 0;
  const reviewImport = (id?: string) => {
    if (!canImport || !preview || preview.hostId !== importHostId) return;
    const selected = candidates.filter(c => id === undefined || c.id === id);
    if (!selected.length) return;
    setReview({ kind: 'import', host: hostById.get(importHostId)?.name ?? importHostId,
      hostId: importHostId, items: selected, version: preview.previewVersion });
  };
  const confirmReview = async () => {
    if (!review) return;
    if (review.kind === 'delete') return handleDelete(review.task);
    if (!canImport || review.hostId !== importHostId || review.version !== preview?.previewVersion) {
      setError(t('schedules.import.stale'));
      return;
    }
    setImporting(true);
    setError('');
    setImportSummary('');
    try {
      const res = await api.importCodexAutomations({
        hostId: importHostId,
        ids: review.items.map(c => c.id),
        previewVersion: review.version,
      });
      setImportSummary(
        t('schedules.import.summary', {
          imported: res.imported,
          updated: res.updated,
          skipped: res.skipped,
        }),
      );
      await loadSchedules();
    } catch (cause) {
      setError(cause instanceof ApiError && cause.status === 409
        ? t('schedules.import.stale') : errorMessage(cause, t('schedules.error.importRun')));
    } finally {
      setPreview(null);
      setScan(n => n + 1);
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
            disabled={loading || busy}
          >
            <RefreshCw size={13} aria-hidden="true" />
            <span>{t('common.action.refresh')}</span>
          </button>
          <button
            type="button"
            className="button button--ghost button--small schedules-head__import-btn"
            data-schedules-import-toggle="true"
            disabled={importing || (!importOpen && !importHosts.length)}
            aria-expanded={importOpen}
            onClick={() => {
              if (!importOpen && !hostAvailable) {
                setImportHostId((importHosts.find(h => h.kind === 'local') ?? importHosts[0])!.id);
              }
              setImportSummary('');
              setError('');
              setImportOpen(!importOpen);
            }}
          >
            <Download size={13} aria-hidden="true" />
            <span>{t('schedules.import.button')}</span>
          </button>
          <button
            type="button"
            className="button button--accent button--small schedules-head__create-btn"
            data-schedules-create="true"
            disabled={loading || importing || !hosts.some(h => h.enabled !== false)}
            onClick={() => {
              setEditing(null);
              setPrefill(null);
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
              {key === 'all' ? t('schedules.filter.allShort') : PROVIDER_TAB_LABEL[key]}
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
                  disabled={importing}
                  value={hostAvailable ? importHostId : ''}
                  onChange={(e) => {
                    setPreview(null);
                    setImportSummary('');
                    setError('');
                    setImportHostId(e.target.value);
                  }}
                >
                  {!hostAvailable && <option value="" disabled>{t('schedules.field.host')}</option>}
                  {importHosts
                    .map((h) => (
                      <option key={h.id} value={h.id}>
                        {h.name} ({h.kind})
                      </option>
                    ))}
                </select>
              ) : null}
              <button type="button" className="button button--ghost button--small"
                title={t('common.action.refresh')} aria-label={t('common.action.refresh')}
                disabled={!hostAvailable || candidatesLoading || importing}
                onClick={() => { setError(''); setPreview(null); setScan(n => n + 1); }}>
                <RefreshCw size={14} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="button button--accent button--small"
                disabled={!canImport}
                onClick={() => reviewImport()}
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
                    disabled={!canImport}
                    onClick={() => reviewImport(cand.id)}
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
          {hosts.some(h => h.enabled !== false) ? (
            <div className="schedules-starter-grid" data-testid="schedules-starter-templates">
              <span className="schedules-editor__presets-label">{t('schedules.tpl.heading')}</span>
              <div className="canvas-list">
                {SCHEDULE_STARTER_TEMPLATES.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    className="canvas-row schedules-tpl-row"
                    data-schedule-template={tpl.id}
                    onClick={() => {
                      setEditing(null);
                      setPrefill({
                        name: t(tpl.nameKey),
                        provider: tpl.provider,
                        scheduleKind: tpl.kind,
                        scheduleExpr: tpl.expr,
                        prompt: t(tpl.promptKey),
                      });
                      setEditorError('');
                      setEditorOpen(true);
                    }}
                  >
                    <span className="schedules-tpl-row__icon" aria-hidden="true">
                      {React.createElement(PROVIDER_ICON[tpl.provider], { size: 16 })}
                    </span>
                    <div className="canvas-row__main">
                      <div className="canvas-row__head">
                        <span className="canvas-row__title">{t(tpl.nameKey)}</span>
                        <span className="canvas-chip">{PROVIDER_TAB_LABEL[tpl.provider]}</span>
                      </div>
                      <p className="canvas-row__meta">{t(tpl.descKey)}</p>
                    </div>
                    <span className="button button--small schedules-tpl-row__use" aria-hidden="true">
                      {t('schedules.tpl.use')}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="schedules-list">
          {visibleSchedules.map((item) => {
            const host = hostById.get(item.hostId);
            const isExpanded = expandedRunsId === item.id;
            const locked = importing || !!pending[item.id];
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
                        {PROVIDER_TAB_LABEL[item.provider]}
                      </span>
                      <span className="schedules-badge schedules-badge--source">
                        {item.source === 'codex-import'
                          ? t('schedules.source.codexImport')
                          : t('schedules.source.sovrel')}
                      </span>
                      {item.lastStatus ? (
                        <span className={`schedules-status schedules-status--${item.lastStatus}`}>
                          {item.lastStatus === 'succeeded'
                            ? t('schedules.status.succeeded')
                            : item.lastStatus === 'running'
                              ? t('schedules.status.running')
                              : item.lastStatus === 'failed'
                                ? t('schedules.status.failed')
                                : item.lastStatus === 'queued'
                                  ? t('schedules.status.queued')
                                  : item.lastStatus}
                        </span>
                      ) : null}
                    </div>
                    <h3>{item.name}</h3>
                  </div>

                  <button
                    type="button"
                    className={`toggle${item.enabled ? ' is-on' : ''}`}
                    aria-pressed={item.enabled}
                    disabled={locked}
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
                    {t('schedules.meta.spec')}:{' '}
                    <code>
                      {item.scheduleKind === 'interval'
                        ? t('schedules.kind.interval')
                        : item.scheduleKind === 'rrule'
                          ? t('schedules.kind.rrule')
                          : 'Cron'}
                      {' · '}
                      {item.scheduleExpr.replace(/^RRULE:/i, '')}
                    </code>{' '}
                    ({item.timezone})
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
                    disabled={locked}
                    onClick={() => void handleRunNow(item)}
                  >
                    {pending[item.id] === 'run' ? <Spinner size={12} /> : <Play size={12} aria-hidden="true" />}
                    <span>{t('schedules.action.runNow')}</span>
                  </button>
                  <button
                    type="button"
                    className="button button--ghost button--small"
                    aria-label={t('schedules.action.history')}
                    aria-expanded={isExpanded}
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
                    disabled={locked}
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
                    disabled={locked}
                    title={t('common.action.delete')}
                    onClick={() => setReview({ kind: 'delete', task: item })}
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

      {review && <ScheduleConfirmation review={review} onCancel={() => setReview(null)}
        onConfirm={() => void confirmReview()} />}
      <ScheduleEditorDialog
        open={editorOpen}
        hosts={hosts}
        initial={editing}
        prefill={prefill}
        saving={saving}
        error={editorError}
        onClose={() => {
          setEditorOpen(false);
          setEditing(null);
          setPrefill(null);
        }}
        onSave={handleSave}
      />
    </section>
  );
}
