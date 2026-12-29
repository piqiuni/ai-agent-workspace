import { useCallback, useEffect, useMemo, useState } from 'react';
import { Copy, Download, NotebookPen, RefreshCw, Settings2 } from 'lucide-react';
import { ActivityCanvasHead } from '../../components/ActivityCanvasHead';
import { api, type Host, type HostProviderCapability, type LogicalProject } from '../../lib/api';
import { useT } from '../../i18n/store';
import '../../i18n/recapCatalogs';
import '../../i18n/recapMirrorCatalogs';
import { useRecapRollupT } from '../../i18n/recapRollupCatalogs';
import { useRecapScheduleT } from '../../i18n/recapScheduleCatalogs';
import {
  DEFAULT_RECAP_SCOPE,
  recapApi,
  type RecapCliProvider,
  type RecapDocumentRecord,
  type RecapDocumentStatus,
  type RecapRevisionRecord,
  type RecapRunRecord,
  type RecapSettings,
} from '../../lib/api/recap';
import {
  recapRollupApi,
  type GenerateRollupResponse,
  type RecapViewPeriodKind,
  type RollupGapReport,
  type RollupMissingStrategy,
} from '../../lib/api/recapRollups';
import {
  recapScheduleApi,
  type BackfillCandidate,
  type RecapScheduleRecord,
  type UpdateRecapScheduleInput,
} from '../../lib/api/recapSchedule';
import { RecapActivityHeatmap } from './RecapActivityHeatmap';
import { RecapBackfillBanner } from './RecapBackfillBanner';
import { RecapDocumentPane } from './RecapDocumentPane';
import { RecapEmptyCard } from './RecapEmptyCard';
import type { ParsedRecapSessionLink } from './recapMarkdown';
import { RecapPeriodTabs } from './RecapPeriodTabs';
import { RecapProviderSwitcher } from './RecapProviderSwitcher';
import { RecapSettingsDrawer } from './RecapSettingsDrawer';
import {
  isoWeekKeyForDate,
  periodKeyForDate,
  recentPeriodKeys,
  todayDateKeyUtc,
} from './rollupPeriodUtils';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../../styles/components/85-recap.css')
    .then(() => import('../../styles/components/85b-recap-combobox.css'));
}

function detectDefaultTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

const DEFAULT_SETTINGS: RecapSettings = {
  scope: DEFAULT_RECAP_SCOPE,
  timeZone: detectDefaultTimeZone(),
  cutoverHour: 0,
  executorKind: 'cli-agent',
  cliHostId: null,
  cliProvider: 'codex',
  cliModel: null,
  cliEffort: null,
  promptTemplate: '',
  timeoutMs: 120_000,
};

function errorMessageOf(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message ? cause.message : fallback;
}

function initialPeriodMap(initialKind: RecapViewPeriodKind, initialKey?: string): Record<RecapViewPeriodKind, string> {
  const today = todayDateKeyUtc();
  return {
    daily: initialKind === 'daily' && initialKey ? initialKey : today,
    weekly: initialKind === 'weekly' && initialKey ? initialKey : periodKeyForDate('weekly', today),
    monthly: initialKind === 'monthly' && initialKey ? initialKey : periodKeyForDate('monthly', today),
    yearly: initialKind === 'yearly' && initialKey ? initialKey : periodKeyForDate('yearly', today),
  };
}

export interface RecapViewProps {
  hosts?: Host[];
  logicalProjects?: LogicalProject[];
  onOpenSession?: (hostId: string, sessionId: string) => void;
  autoLoad?: boolean;
  initialDateKey?: string;
  initialPeriodKind?: RecapViewPeriodKind;
  initialGapReport?: RollupGapReport | null;
  initialSettings?: RecapSettings;
  initialDocuments?: RecapDocumentRecord[];
  initialSelected?: RecapDocumentRecord | null;
  initialRevisions?: RecapRevisionRecord[];
  initialRuns?: RecapRunRecord[];
  initialSettingsOpen?: boolean;
  defaultRevisionsOpen?: boolean;
  initialSchedule?: RecapScheduleRecord | null;
  initialBackfillCandidates?: BackfillCandidate[];
  initialProviderCapabilities?: readonly HostProviderCapability[];
}

export function RecapView({
  hosts = [],
  logicalProjects = [],
  onOpenSession,
  autoLoad = true,
  initialDateKey,
  initialPeriodKind,
  initialGapReport = null,
  initialSettings = DEFAULT_SETTINGS,
  initialDocuments = [],
  initialSelected = null,
  initialRevisions = [],
  initialRuns = [],
  initialSettingsOpen = false,
  defaultRevisionsOpen = false,
  initialSchedule = null,
  initialBackfillCandidates = [],
  initialProviderCapabilities = [],
}: RecapViewProps) {
  const { t } = useT();
  const { t: tr } = useRecapRollupT();
  const { t: ts } = useRecapScheduleT();
  const startKind: RecapViewPeriodKind =
    initialPeriodKind ??
    (initialSelected && initialSelected.periodKind !== 'custom' ? initialSelected.periodKind : 'daily');
  const startKey = initialDateKey || initialSelected?.periodKey || undefined;
  const [activeKind, setActiveKind] = useState<RecapViewPeriodKind>(startKind);
  const [selectedByKind, setSelectedByKind] = useState<Record<RecapViewPeriodKind, string>>(
    () => initialPeriodMap(startKind, startKey),
  );
  const selectedKey = selectedByKind[activeKind];
  const [gapReport, setGapReport] = useState<RollupGapReport | null>(initialGapReport);
  const [gapNotice, setGapNotice] = useState<string | null>(null);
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
  const [providerCapabilities, setProviderCapabilities] = useState<readonly HostProviderCapability[]>(initialProviderCapabilities);
  const [switchingProvider, setSwitchingProvider] = useState(false);
  const [backfillingKey, setBackfillingKey] = useState<string | null>(null);
  const [backfillMessage, setBackfillMessage] = useState<string | null>(null);
  const [backfillError, setBackfillError] = useState<string | null>(null);

  const hostOptions = useMemo(() => hosts.map((host) => ({ id: host.id, name: host.name || host.id })), [hosts]);
  const workspaceOptions = useMemo(
    () => logicalProjects.map((project) => ({ id: project.id, label: project.name || project.id })),
    [logicalProjects],
  );

  const docsByKey = useMemo(() => {
    const map = new Map<string, RecapDocumentRecord>();
    for (const doc of documents) {
      if (doc.periodKind === activeKind) map.set(doc.periodKey, doc);
    }
    return map;
  }, [activeKind, documents]);

  const timelineKeys = useMemo(() => {
    const anchor = periodKeyForDate(activeKind, todayDateKeyUtc());
    const set = new Set<string>([selectedKey, ...recentPeriodKeys(activeKind, anchor)]);
    for (const doc of documents) {
      if (doc.periodKind === activeKind) set.add(doc.periodKey);
    }
    return [...set].sort((a, b) => b.localeCompare(a));
  }, [activeKind, documents, selectedKey]);

  const loadPeriodDetails = useCallback(async (kind: RecapViewPeriodKind, key: string) => {
    setError(null);
    setNotesMessage(null);
    setNotesError(null);
    setUnknownWarn(false);
    setGapNotice(null);
    if (kind !== 'daily') {
      void recapRollupApi.getGaps(kind, key).then((res) => setGapReport(res.gaps)).catch(() => setGapReport(null));
    } else {
      setGapReport(null);
    }
    try {
      const [docRes, revRes, runRes] = await Promise.all([
        recapApi.getDocument(kind, key),
        recapApi.listRevisions(kind, key),
        recapApi.listRuns(key, 10),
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
      recapApi.listDocuments(startKind, 90),
      recapScheduleApi.getSchedule().catch(() => null),
      recapScheduleApi.getBackfillCandidates().catch(() => null),
    ])
      .then(([settingsRes, docsRes, scheduleRes, backfillRes]) => {
        if (cancelled) return;
        setSettings(settingsRes.settings);
        setDocuments(docsRes.documents);
        if (scheduleRes) setSchedule(scheduleRes.schedule);
        if (backfillRes) setBackfillCandidates(backfillRes.candidates);
        const target = initialDateKey || docsRes.documents[0]?.periodKey || periodKeyForDate(startKind, todayDateKeyUtc());
        setSelectedByKind((prev) => ({ ...prev, [startKind]: target }));
        if (startKind !== 'daily' || docsRes.documents.some((doc) => doc.periodKey === target)) {
          void loadPeriodDetails(startKind, target);
        }
      })
      .catch((cause) => {
        if (!cancelled) setError(errorMessageOf(cause, t('recap.view.loadError')));
      });
    return () => { cancelled = true; };
  }, [autoLoad, initialDateKey, loadPeriodDetails, startKind, t]);

  const handleSelectPeriodKey = (key: string) => {
    setSelectedByKind((prev) => ({ ...prev, [activeKind]: key }));
    setNotice(null);
    if (autoLoad) {
      void loadPeriodDetails(activeKind, key);
    } else {
      setSelectedDoc(docsByKey.get(key) ?? null);
    }
  };

  const handleSelectKind = (nextKind: RecapViewPeriodKind) => {
    if (nextKind === activeKind) return;
    setActiveKind(nextKind);
    setNotice(null);
    setGapNotice(null);
    const targetKey = selectedByKind[nextKind];
    if (!autoLoad) {
      const existing = documents.find((d) => d.periodKind === nextKind && d.periodKey === targetKey) ?? null;
      setSelectedDoc(existing);
      if (nextKind === 'daily') setGapReport(null);
      return;
    }
    void recapApi.listDocuments(nextKind, 90)
      .then((res) => {
        setDocuments((prev) => [
          ...res.documents,
          ...prev.filter((d) => d.periodKind !== nextKind),
        ]);
        const key = res.documents[0]?.periodKey ?? targetKey;
        setSelectedByKind((prev) => ({ ...prev, [nextKind]: key }));
        void loadPeriodDetails(nextKind, key);
      })
      .catch(() => void loadPeriodDetails(nextKind, targetKey));
  };

  const handleGenerate = async (missingStrategy: RollupMissingStrategy = 'disclose_gaps') => {
    setGenerating(true);
    setError(null);
    setNotice(null);
    setGapNotice(null);
    setUnknownWarn(false);
    try {
      const result = activeKind === 'daily'
        ? await recapApi.generateDaily(selectedKey)
        : await recapRollupApi.generate(activeKind, selectedKey, missingStrategy);
      const rollupResult = activeKind === 'daily' ? null : (result as GenerateRollupResponse);
      setRuns((prev) => [result.run, ...prev.filter((r) => r.id !== result.run.id)]);
      if (rollupResult?.gaps) setGapReport(rollupResult.gaps);
      if (rollupResult?.backfilledChildren && rollupResult.backfilledChildren.length > 0) {
        setGapNotice(tr('recap.rollup.gapBackfilledNotice', { count: rollupResult.backfilledChildren.length }));
      }
      if (result.outcome === 'unknown') {
        setUnknownWarn(true);
        return;
      }
      if (result.document) {
        setSelectedDoc(result.document);
        setDocuments((prev) => [
          result.document!,
          ...prev.filter((d) => !(d.periodKind === activeKind && d.periodKey === selectedKey)),
        ]);
        const revRes = await recapApi.listRevisions(activeKind, selectedKey);
        setRevisions(revRes.revisions);
      }
    } catch (cause) {
      const errObj = cause as { code?: string };
      if (errObj?.code === 'operation_outcome_unknown') setUnknownWarn(true);
      else setError(errorMessageOf(cause, t('recap.view.generateError')));
    } finally {
      setGenerating(false);
    }
  };

  const handleSaveNotes = async (notesMarkdown: string) => {
    setSavingNotes(true);
    setNotesMessage(null);
    setNotesError(null);
    try {
      const res = await recapApi.updateNotes(activeKind, selectedKey, notesMarkdown);
      setSelectedDoc(res.document);
      setDocuments((prev) => [
        res.document,
        ...prev.filter((d) => !(d.periodKind === activeKind && d.periodKey === selectedKey)),
      ]);
      const revRes = await recapApi.listRevisions(activeKind, selectedKey);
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
        if (updated.periodKind === activeKind && updated.periodKey === selectedKey) {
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

  const timelineHeading =
    activeKind === 'weekly'
      ? tr('recap.rollup.timelineWeekly')
      : activeKind === 'monthly'
        ? tr('recap.rollup.timelineMonthly')
        : activeKind === 'yearly'
          ? tr('recap.rollup.timelineYearly')
          : t('recap.view.timelineHeading');

  const generateLabel = selectedDoc
    ? t('recap.view.regenerate')
    : activeKind === 'weekly'
      ? tr('recap.rollup.generateWeekly')
      : activeKind === 'monthly'
        ? tr('recap.rollup.generateMonthly')
        : activeKind === 'yearly'
          ? tr('recap.rollup.generateYearly')
          : t('recap.view.generate');

  const emptyStateBody =
    activeKind === 'weekly'
      ? tr('recap.rollup.emptyWeekly')
      : activeKind === 'monthly'
        ? tr('recap.rollup.emptyMonthly')
        : activeKind === 'yearly'
          ? tr('recap.rollup.emptyYearly')
          : t('recap.view.emptyStateBody');

  const effectiveCliHostId = settings.cliHostId || hosts[0]?.id || null;
  const effectiveCliHostName = useMemo(
    () => hosts.find((host) => host.id === effectiveCliHostId)?.name ?? null,
    [effectiveCliHostId, hosts],
  );

  useEffect(() => {
    if (!autoLoad) return;
    let active = true;
    void api
      .providerCapabilities(effectiveCliHostId ?? undefined)
      .then((res) => {
        if (active) setProviderCapabilities(res.providers ?? []);
      })
      .catch(() => {
        if (active) setProviderCapabilities([]);
      });
    return () => { active = false; };
  }, [autoLoad, effectiveCliHostId]);

  const handleQuickSwitchProvider = async (nextProvider: RecapCliProvider) => {
    if (nextProvider === settings.cliProvider) return;
    const prev = settings;
    const optimistic: RecapSettings = { ...settings, cliProvider: nextProvider, cliModel: null };
    setSettings(optimistic);
    setError(null);
    if (!autoLoad) return;
    setSwitchingProvider(true);
    try {
      const res = await recapApi.saveSettings({ cliProvider: nextProvider, cliModel: null });
      setSettings(res.settings);
    } catch (cause) {
      setSettings(prev);
      setError(errorMessageOf(cause, t('recap.settings.saveError')));
    } finally {
      setSwitchingProvider(false);
    }
  };

  const handleJumpDailyFromHeatmap = (dateKey: string) => {
    setSelectedByKind((prev) => ({ ...prev, daily: dateKey }));
    setNotice(null);
    if (activeKind !== 'daily') {
      setActiveKind('daily');
      if (autoLoad) {
        void recapApi.listDocuments('daily', 90)
          .then((res) => {
            setDocuments((prev) => [...res.documents, ...prev.filter((d) => d.periodKind !== 'daily')]);
            void loadPeriodDetails('daily', dateKey);
          })
          .catch(() => void loadPeriodDetails('daily', dateKey));
      } else {
        setSelectedDoc(documents.find((d) => d.periodKind === 'daily' && d.periodKey === dateKey) ?? null);
        setGapReport(null);
      }
      return;
    }
    handleSelectPeriodKey(dateKey);
  };

  const latestRun = runs[0] ?? null;

  return (
    <div className="recap-view" data-recap-view="true">
      <ActivityCanvasHead
        icon={<NotebookPen size={16} />}
        title={t('shell.activity.recap')}
        description={`${t('shell.activity.recapDesc')} · ${t('recap.view.boundaryHint')}`}
        badge={
          <span className="recap-head-meta">
            <span className="recap-period-pill">{selectedKey}</span>
            <span className="recap-scope-badge recap-scope-badge--excluded">
              {statusLabel(selectedDoc?.status ?? 'missing')}
            </span>
          </span>
        }
        actions={
          <div className="recap-toolbar-actions">
            {settings.executorKind === 'cli-agent' ? (
              <RecapProviderSwitcher
                value={settings.cliProvider}
                hostId={effectiveCliHostId}
                hostName={effectiveCliHostName}
                providerCapabilities={providerCapabilities}
                disabled={generating || switchingProvider}
                compact
                onChange={(provider) => void handleQuickSwitchProvider(provider)}
                testId="recap-toolbar-provider-switcher"
              />
            ) : null}
            {selectedDoc ? (
              <button
                type="button"
                className="recap-btn recap-btn--primary"
                data-recap-generate-btn="true"
                disabled={generating}
                onClick={() => void handleGenerate()}
              >
                <RefreshCw size={14} aria-hidden="true" />
                <span>{generating ? t('recap.view.generating') : generateLabel}</span>
              </button>
            ) : null}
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
              className={`recap-btn recap-btn--ghost${selectedDoc ? '' : ' recap-btn--tucked'}`}
              data-recap-copy-btn="true"
              disabled={!selectedDoc}
              onClick={() => void handleCopyMd()}
            >
              <Copy size={14} aria-hidden="true" />
              <span>{t('recap.view.copyMd')}</span>
            </button>
            <button
              type="button"
              className={`recap-btn recap-btn--ghost${selectedDoc ? '' : ' recap-btn--tucked'}`}
              data-recap-download-btn="true"
              disabled={!selectedDoc}
              onClick={handleDownloadMd}
            >
              <Download size={14} aria-hidden="true" />
              <span>{t('recap.view.downloadMd')}</span>
            </button>
          </div>
        }
      />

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

      <RecapPeriodTabs
        activeKind={activeKind}
        selectedKey={selectedKey}
        onSelectKind={handleSelectKind}
        onSelectKey={handleSelectPeriodKey}
        gapReport={gapReport}
        generating={generating}
        onGenerateWithStrategy={handleGenerate}
        backfillNotice={gapNotice}
      />

      <RecapBackfillBanner
        candidates={backfillCandidates}
        selectedDateKey={selectedByKind.daily}
        backfillingKey={backfillingKey}
        statusMessage={backfillMessage}
        errorMessage={backfillError}
        onBackfill={handleBackfill}
      />

      <div className="recap-layout">
        <aside className="recap-sidebar" aria-label={timelineHeading}>
          <span className="recap-scope-label">{timelineHeading}</span>
          <ul className="recap-timeline" data-recap-timeline="true">
            {timelineKeys.map((periodKey, index) => {
              const doc = docsByKey.get(periodKey);
              const status: RecapDocumentStatus | 'missing' = doc?.status ?? 'missing';
              const active = periodKey === selectedKey;
              const weekKey = activeKind === 'daily' ? isoWeekKeyForDate(periodKey) : null;
              const prevKey = index > 0 ? timelineKeys[index - 1] : undefined;
              const prevWeekKey =
                activeKind === 'daily' && prevKey !== undefined
                  ? isoWeekKeyForDate(prevKey)
                  : null;
              const showWeekDivider = weekKey !== null && weekKey !== prevWeekKey;
              return (
                <li key={periodKey} className="recap-timeline-entry">
                  {showWeekDivider ? (
                    <div
                      className={`recap-timeline-week${index === 0 ? ' recap-timeline-week--first' : ''}`}
                      data-recap-timeline-week={weekKey}
                      aria-hidden="true"
                    >
                      <span>{weekKey}</span>
                    </div>
                  ) : null}
                  <button
                    type="button"
                    className={`recap-date-item${active ? ' recap-date-item--active' : ''}`}
                    data-recap-date-item={periodKey}
                    data-recap-date-status={status}
                    aria-current={active ? 'date' : undefined}
                    onClick={() => handleSelectPeriodKey(periodKey)}
                  >
                    <span>{periodKey}</span>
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
          <RecapActivityHeatmap
            documents={documents}
            selectedDateKey={selectedByKind.daily}
            onSelectDate={handleJumpDailyFromHeatmap}
          />

          {settingsOpen ? (
            <RecapSettingsDrawer
              settings={settings}
              dateKey={selectedByKind.daily}
              onDateKeyChange={(next) => {
                setSelectedByKind((prev) => ({ ...prev, daily: next }));
                if (activeKind === 'daily') handleSelectPeriodKey(next);
              }}
              hosts={hostOptions}
              workspaces={workspaceOptions}
              autoLoad={autoLoad}
              initialProviderCapabilities={providerCapabilities}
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
            <RecapEmptyCard
              settings={settings}
              emptyStateBody={emptyStateBody}
              hostCount={hostOptions.length}
              hostId={effectiveCliHostId}
              hostName={effectiveCliHostName}
              providerCapabilities={providerCapabilities}
              generating={generating}
              switchingProvider={switchingProvider}
              generateLabel={generateLabel}
              onSwitchProvider={(provider) => void handleQuickSwitchProvider(provider)}
              onGenerate={() => void handleGenerate()}
            />
          )}
        </div>
      </div>
    </div>
  );
}
