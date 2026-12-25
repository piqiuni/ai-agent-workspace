import { useCallback, useEffect, useMemo, useState } from 'react';
import { Copy, Download, RefreshCw, Settings2 } from 'lucide-react';
import type { Host, LogicalProject } from '../../lib/api';
import { useT } from '../../i18n/store';
import '../../i18n/recapCatalogs';
import { useRecapScheduleT } from '../../i18n/recapScheduleCatalogs';
import {
  DEFAULT_RECAP_SCOPE,
  recapApi,
  type RecapDocumentRecord,
  type RecapDocumentStatus,
  type RecapRevisionRecord,
  type RecapRunRecord,
  type RecapSettings,
} from '../../lib/api/recap';
import {
  recapScheduleApi,
  type BackfillCandidate,
  type RecapScheduleRecord,
  type UpdateRecapScheduleInput,
} from '../../lib/api/recapSchedule';
import { RecapBackfillBanner } from './RecapBackfillBanner';
import { RecapDocumentPane } from './RecapDocumentPane';
import type { ParsedRecapSessionLink } from './recapMarkdown';
import { RecapSettingsDrawer } from './RecapSettingsDrawer';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../../styles/components/85-recap.css');
}

const DEFAULT_SETTINGS: RecapSettings = {
  scope: DEFAULT_RECAP_SCOPE,
  timeZone: 'UTC',
  cutoverHour: 0,
  executorKind: 'cli-agent',
  cliHostId: null,
  cliProvider: 'codex',
  cliModel: null,
  cliEffort: null,
  promptTemplate: '',
  timeoutMs: 120_000,
};

function todayDateKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function recentDateKeys(anchor: string, count = 14): string[] {
  const baseMs = Date.parse(`${anchor}T00:00:00Z`);
  if (!Number.isFinite(baseMs)) return [anchor];
  const keys: string[] = [];
  for (let i = 0; i < count; i += 1) {
    keys.push(new Date(baseMs - i * 86_400_000).toISOString().slice(0, 10));
  }
  return keys;
}

function errorMessageOf(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message ? cause.message : fallback;
}

export interface RecapViewProps {
  hosts?: Host[];
  logicalProjects?: LogicalProject[];
  onOpenSession?: (hostId: string, sessionId: string) => void;
  autoLoad?: boolean;
  initialDateKey?: string;
  initialSettings?: RecapSettings;
  initialDocuments?: RecapDocumentRecord[];
  initialSelected?: RecapDocumentRecord | null;
  initialRevisions?: RecapRevisionRecord[];
  initialRuns?: RecapRunRecord[];
  initialSettingsOpen?: boolean;
  defaultRevisionsOpen?: boolean;
  initialSchedule?: RecapScheduleRecord | null;
  initialBackfillCandidates?: BackfillCandidate[];
}

export function RecapView({
  hosts = [],
  logicalProjects = [],
  onOpenSession,
  autoLoad = true,
  initialDateKey,
  initialSettings = DEFAULT_SETTINGS,
  initialDocuments = [],
  initialSelected = null,
  initialRevisions = [],
  initialRuns = [],
  initialSettingsOpen = false,
  defaultRevisionsOpen = false,
  initialSchedule = null,
  initialBackfillCandidates = [],
}: RecapViewProps) {
  const { t } = useT();
  const { t: ts } = useRecapScheduleT();
  const [selectedDate, setSelectedDate] = useState(
    initialDateKey || initialSelected?.periodKey || todayDateKey(),
  );
  const [settings, setSettings] = useState<RecapSettings>(initialSettings);
  const [documents, setDocuments] = useState<RecapDocumentRecord[]>(initialDocuments);
  const [selectedDoc, setSelectedDoc] = useState<RecapDocumentRecord | null>(initialSelected);
  const [revisions, setRevisions] = useState<RecapRevisionRecord[]>(initialRevisions);
  const [runs, setRuns] = useState<RecapRunRecord[]>(initialRuns);
  const [settingsOpen, setSettingsOpen] = useState(initialSettingsOpen);
  const [generating, setGenerating] = useState(false);
  const [savingNotes, setSavingNotes] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [unknownWarn, setUnknownWarn] = useState(false);
  const [notesMessage, setNotesMessage] = useState<string | null>(null);
  const [notesError, setNotesError] = useState<string | null>(null);
  const [settingsMessage, setSettingsMessage] = useState<string | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [schedule, setSchedule] = useState<RecapScheduleRecord | null>(initialSchedule);
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [scheduleMessage, setScheduleMessage] = useState<string | null>(null);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const [backfillCandidates, setBackfillCandidates] = useState<BackfillCandidate[]>(initialBackfillCandidates);
  const [backfillingKey, setBackfillingKey] = useState<string | null>(null);
  const [backfillMessage, setBackfillMessage] = useState<string | null>(null);
  const [backfillError, setBackfillError] = useState<string | null>(null);

  const hostOptions = useMemo(
    () => hosts.map((host) => ({ id: host.id, name: host.name || host.id })),
    [hosts],
  );
  const workspaceOptions = useMemo(
    () =>
      logicalProjects.map((project) => ({
        id: project.id,
        label: project.name || project.id,
      })),
    [logicalProjects],
  );

  const docsByDate = useMemo(() => {
    const map = new Map<string, RecapDocumentRecord>();
    for (const doc of documents) {
      if (doc.periodKind === 'daily') map.set(doc.periodKey, doc);
    }
    return map;
  }, [documents]);

  const timelineDates = useMemo(() => {
    const set = new Set<string>([selectedDate, ...recentDateKeys(todayDateKey(), 14)]);
    for (const doc of documents) {
      if (doc.periodKind === 'daily') set.add(doc.periodKey);
    }
    return [...set].sort((a, b) => b.localeCompare(a));
  }, [documents, selectedDate]);

  const loadDateDetails = useCallback(async (dateKey: string) => {
    setError(null);
    setNotesMessage(null);
    setNotesError(null);
    setUnknownWarn(false);
    try {
      const [docRes, revRes, runRes] = await Promise.all([
        recapApi.getDocument('daily', dateKey),
        recapApi.listRevisions('daily', dateKey),
        recapApi.listRuns(dateKey, 10),
      ]);
      setSelectedDoc(docRes.document);
      setRevisions(revRes.revisions);
      setRuns(runRes.runs);
    } catch {
      setSelectedDoc(null);
      setRevisions([]);
      setRuns([]);
    }
  }, []);

  useEffect(() => {
    if (!autoLoad) return;
    let cancelled = false;
    void Promise.all([
      recapApi.getSettings(),
      recapApi.listDocuments('daily', 90),
      recapScheduleApi.getSchedule().catch(() => null),
      recapScheduleApi.getBackfillCandidates().catch(() => null),
    ])
      .then(([settingsRes, docsRes, scheduleRes, backfillRes]) => {
        if (cancelled) return;
        setSettings(settingsRes.settings);
        setDocuments(docsRes.documents);
        if (scheduleRes) setSchedule(scheduleRes.schedule);
        if (backfillRes) setBackfillCandidates(backfillRes.candidates);
        const target = initialDateKey || docsRes.documents[0]?.periodKey || todayDateKey();
        setSelectedDate(target);
        if (docsRes.documents.some((doc) => doc.periodKey === target)) {
          void loadDateDetails(target);
        }
      })
      .catch((cause) => {
        if (!cancelled) setError(errorMessageOf(cause, t('recap.view.loadError')));
      });
    return () => {
      cancelled = true;
    };
  }, [autoLoad, initialDateKey, loadDateDetails, t]);

  const handleSelectDate = (dateKey: string) => {
    setSelectedDate(dateKey);
    setNotice(null);
    if (autoLoad) {
      void loadDateDetails(dateKey);
    } else {
      const existing = docsByDate.get(dateKey) ?? null;
      setSelectedDoc(existing);
    }
  };

  const handleGenerate = async () => {
    setGenerating(true);
    setError(null);
    setNotice(null);
    setUnknownWarn(false);
    try {
      const result = await recapApi.generateDaily(selectedDate);
      setRuns((prev) => [result.run, ...prev.filter((r) => r.id !== result.run.id)]);
      if (result.outcome === 'unknown') {
        setUnknownWarn(true);
        return;
      }
      if (result.document) {
        setSelectedDoc(result.document);
        setDocuments((prev) => [
          result.document!,
          ...prev.filter((d) => !(d.periodKind === 'daily' && d.periodKey === selectedDate)),
        ]);
        const revRes = await recapApi.listRevisions('daily', selectedDate);
        setRevisions(revRes.revisions);
      }
    } catch (cause) {
      const errObj = cause as { code?: string };
      if (errObj?.code === 'operation_outcome_unknown') {
        setUnknownWarn(true);
      } else {
        setError(errorMessageOf(cause, t('recap.view.generateError')));
      }
    } finally {
      setGenerating(false);
    }
  };

  const handleSaveNotes = async (notesMarkdown: string) => {
    setSavingNotes(true);
    setNotesMessage(null);
    setNotesError(null);
    try {
      const res = await recapApi.updateNotes('daily', selectedDate, notesMarkdown);
      setSelectedDoc(res.document);
      setDocuments((prev) => [
        res.document,
        ...prev.filter((d) => !(d.periodKind === 'daily' && d.periodKey === selectedDate)),
      ]);
      const revRes = await recapApi.listRevisions('daily', selectedDate);
      setRevisions(revRes.revisions);
      setNotesMessage(t('recap.doc.notesSaved'));
    } catch (cause) {
      setNotesError(errorMessageOf(cause, t('recap.doc.notesError')));
    } finally {
      setSavingNotes(false);
    }
  };

  const handleSaveSettings = async (next: RecapSettings) => {
    setSavingSettings(true);
    setSettingsMessage(null);
    setSettingsError(null);
    try {
      const res = await recapApi.saveSettings(next);
      setSettings(res.settings);
      setSettingsMessage(t('recap.settings.saved'));
    } catch (cause) {
      setSettingsError(errorMessageOf(cause, t('recap.settings.saveError')));
    } finally {
      setSavingSettings(false);
    }
  };

  const handleSaveSchedule = async (input: UpdateRecapScheduleInput) => {
    setSavingSchedule(true);
    setScheduleMessage(null);
    setScheduleError(null);
    try {
      const res = await recapScheduleApi.saveSchedule(input);
      setSchedule(res.schedule);
      setScheduleMessage(ts('recap.schedule.saved'));
    } catch (cause) {
      setScheduleError(errorMessageOf(cause, ts('recap.schedule.saveError')));
    } finally {
      setSavingSchedule(false);
    }
  };

  const handleBackfill = async (candidate: BackfillCandidate) => {
    const key = `${candidate.periodKind}:${candidate.periodKey}`;
    setBackfillingKey(key);
    setBackfillMessage(null);
    setBackfillError(null);
    setUnknownWarn(false);
    try {
      const res = await recapScheduleApi.backfillDocument(candidate.periodKind, candidate.periodKey);
      if (res.outcome === 'unknown') {
        setUnknownWarn(true);
        setBackfillError(ts('recap.backfill.unknown'));
        return;
      }
      if (res.document) {
        const updated = res.document;
        setDocuments((prev) => [
          updated,
          ...prev.filter((d) => !(d.periodKind === updated.periodKind && d.periodKey === updated.periodKey)),
        ]);
        if (updated.periodKey === selectedDate) {
          setSelectedDoc(updated);
          setRuns((prev) => [res.run, ...prev.filter((r) => r.id !== res.run.id)]);
          const revRes = await recapApi.listRevisions(updated.periodKind, updated.periodKey);
          setRevisions(revRes.revisions);
        }
      }
      const nextCandidates = autoLoad
        ? (await recapScheduleApi.getBackfillCandidates().catch(() => null))?.candidates
        : undefined;
      if (nextCandidates) {
        setBackfillCandidates(nextCandidates);
      } else {
        setBackfillCandidates((prev) =>
          prev.filter((item) => !(item.periodKind === candidate.periodKind && item.periodKey === candidate.periodKey)),
        );
      }
      setBackfillMessage(
        ts(
          res.outcome === 'succeeded' ? 'recap.backfill.doneReady' : 'recap.backfill.donePartial',
          { period: candidate.periodKey, hits: res.cacheHits, misses: res.cacheMisses },
        ),
      );
    } catch (cause) {
      const errObj = cause as { code?: string };
      if (errObj?.code === 'operation_outcome_unknown') {
        setUnknownWarn(true);
        setBackfillError(ts('recap.backfill.unknown'));
      } else {
        setBackfillError(errorMessageOf(cause, ts('recap.backfill.error')));
      }
    } finally {
      setBackfillingKey(null);
    }
  };

  const handleCopyMd = async () => {
    if (!selectedDoc) return;
    setError(null);
    try {
      await navigator.clipboard.writeText(selectedDoc.fullMarkdown);
      setNotice(t('recap.view.copiedMd'));
    } catch {
      setError(t('recap.view.copyError'));
    }
  };

  const handleDownloadMd = () => {
    if (!selectedDoc) return;
    const blob = new Blob([selectedDoc.fullMarkdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `recap-${selectedDoc.periodKey}.md`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const handleOpenSessionLink = (link: ParsedRecapSessionLink) => {
    if (link.provider === 'direct-model') {
      setNotice(t('recap.view.directModelHint', { id: link.nativeId }));
      return;
    }
    onOpenSession?.(link.hostId, link.sessionId);
  };

  const statusLabel = (status: RecapDocumentStatus | 'missing'): string => {
    if (status === 'ready') return t('recap.view.statusReady');
    if (status === 'partial') return t('recap.view.statusPartial');
    if (status === 'empty') return t('recap.view.statusEmpty');
    return t('recap.view.statusMissing');
  };

  const latestRun = runs[0] ?? null;

  return (
    <div className="recap-view" data-recap-view="true">
      <header className="recap-toolbar">
        <div className="recap-toolbar-heading">
          <div className="recap-toolbar-title-row">
            <h2 className="recap-toolbar-title">{selectedDate}</h2>
            <span className="recap-scope-badge recap-scope-badge--excluded">
              {statusLabel(selectedDoc?.status ?? 'missing')}
            </span>
          </div>
          <span className="recap-scope-muted">{t('recap.view.boundaryHint')}</span>
        </div>

        <div className="recap-toolbar-actions">
          <button
            type="button"
            className="recap-btn recap-btn--primary"
            data-recap-generate-btn="true"
            disabled={generating}
            onClick={() => void handleGenerate()}
          >
            <RefreshCw size={14} aria-hidden="true" />
            <span>
              {generating
                ? t('recap.view.generating')
                : selectedDoc
                  ? t('recap.view.regenerate')
                  : t('recap.view.generate')}
            </span>
          </button>
          <button
            type="button"
            className="recap-btn"
            data-recap-settings-toggle="true"
            aria-expanded={settingsOpen}
            onClick={() => setSettingsOpen((open) => !open)}
          >
            <Settings2 size={14} aria-hidden="true" />
            <span>{t('recap.view.settings')}</span>
          </button>
          <button
            type="button"
            className="recap-btn"
            data-recap-copy-btn="true"
            disabled={!selectedDoc}
            onClick={() => void handleCopyMd()}
          >
            <Copy size={14} aria-hidden="true" />
            <span>{t('recap.view.copyMd')}</span>
          </button>
          <button
            type="button"
            className="recap-btn"
            data-recap-download-btn="true"
            disabled={!selectedDoc}
            onClick={handleDownloadMd}
          >
            <Download size={14} aria-hidden="true" />
            <span>{t('recap.view.downloadMd')}</span>
          </button>
        </div>
      </header>

      {unknownWarn ? (
        <div className="recap-banner recap-banner--warn" role="alert" data-recap-unknown-banner="true">
          {t('recap.view.unknownBanner')}
        </div>
      ) : null}
      {error ? (
        <div className="recap-banner recap-banner--error" role="alert">
          {error}
        </div>
      ) : null}
      {notice ? <div className="recap-banner">{notice}</div> : null}

      <RecapBackfillBanner
        candidates={backfillCandidates}
        selectedDateKey={selectedDate}
        backfillingKey={backfillingKey}
        statusMessage={backfillMessage}
        errorMessage={backfillError}
        onBackfill={handleBackfill}
      />

      <div className="recap-layout">
        <aside className="recap-sidebar" aria-label={t('recap.view.timelineHeading')}>
          <span className="recap-scope-label">{t('recap.view.timelineHeading')}</span>
          <ul className="recap-timeline" data-recap-timeline="true">
            {timelineDates.map((dateKey) => {
              const doc = docsByDate.get(dateKey);
              const status: RecapDocumentStatus | 'missing' = doc?.status ?? 'missing';
              const active = dateKey === selectedDate;
              return (
                <li key={dateKey}>
                  <button
                    type="button"
                    className={`recap-date-item${active ? ' recap-date-item--active' : ''}`}
                    data-recap-date-item={dateKey}
                    data-recap-date-status={status}
                    aria-current={active ? 'date' : undefined}
                    onClick={() => handleSelectDate(dateKey)}
                  >
                    <span>{dateKey}</span>
                    <span
                      className={`recap-status-dot${status !== 'missing' ? ` recap-status-dot--${status}` : ''}`}
                      title={statusLabel(status)}
                    />
                  </button>
                </li>
              );
            })}
          </ul>
        </aside>

        <div className="recap-main">
          {settingsOpen ? (
            <RecapSettingsDrawer
              settings={settings}
              dateKey={selectedDate}
              onDateKeyChange={handleSelectDate}
              hosts={hostOptions}
              workspaces={workspaceOptions}
              saving={savingSettings}
              message={settingsMessage}
              error={settingsError}
              onSave={handleSaveSettings}
              onClose={() => setSettingsOpen(false)}
              schedule={schedule}
              savingSchedule={savingSchedule}
              scheduleMessage={scheduleMessage}
              scheduleError={scheduleError}
              onSaveSchedule={handleSaveSchedule}
            />
          ) : null}

          {selectedDoc ? (
            <RecapDocumentPane
              document={selectedDoc}
              revisions={revisions}
              latestRun={latestRun}
              savingNotes={savingNotes}
              notesMessage={notesMessage}
              notesError={notesError}
              onSaveNotes={handleSaveNotes}
              onOpenSessionLink={handleOpenSessionLink}
              defaultRevisionsOpen={defaultRevisionsOpen}
            />
          ) : (
            <section className="recap-empty-card" data-recap-empty-state="true">
              <h3 className="recap-card-title">{t('recap.view.emptyStateTitle')}</h3>
              <p className="recap-scope-muted">{t('recap.view.emptyStateBody')}</p>
              <button
                type="button"
                className="recap-btn recap-btn--primary"
                disabled={generating}
                onClick={() => void handleGenerate()}
              >
                {generating ? t('recap.view.generating') : t('recap.view.generate')}
              </button>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
