import * as React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AudioLines, Plus, Settings2, Trash2, X } from 'lucide-react';
import type { LogicalProject } from '../../lib/api';
import { useT } from '../../i18n/store';
import './registerCatalogs';
import {
  meetingsApi,
  uploadMeetingFileChunked,
  type ChunkedUploadProgress,
  type MeetingByoProbeResult,
  type MeetingDetailPublic,
  type MeetingPromoteToPlanPayload,
  type MeetingsSettingsPublic,
  type MeetingsSettingsUpdateInput,
  type MeetingSummaryPublic,
} from '../../lib/api/meetings';
import { MeetingAnalysisCard } from './MeetingAnalysisCard';
import { MeetingRecorderPanel } from './MeetingRecorderPanel';
import { MeetingSettingsDrawer } from './MeetingSettingsDrawer';
import { MeetingTranscriptPlayer } from './MeetingTranscriptPlayer';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../../styles/components/80-meetings.css');
}

export interface MeetingsViewProps {
  logicalProjects?: LogicalProject[];
  autoLoad?: boolean;
  initialMeetings?: MeetingSummaryPublic[];
  initialSelected?: MeetingDetailPublic | null;
}

function errorMessageOf(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message ? cause.message : fallback;
}

export function MeetingsView({
  logicalProjects = [],
  autoLoad = true,
  initialMeetings = [],
  initialSelected = null,
}: MeetingsViewProps) {
  const { t } = useT();
  const [meetings, setMeetings] = useState<MeetingSummaryPublic[]>(initialMeetings);
  const [selected, setSelected] = useState<MeetingDetailPublic | null>(initialSelected);
  const [settings, setSettings] = useState<MeetingsSettingsPublic | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [probeResult, setProbeResult] = useState<MeetingByoProbeResult | null>(null);
  const [search, setSearch] = useState('');
  const [newTitle, setNewTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<ChunkedUploadProgress | null>(null);
  const [promotedPayload, setPromotedPayload] = useState<MeetingPromoteToPlanPayload | null>(null);

  const uploadAbortRef = useRef<AbortController | null>(null);
  const activeUploadIdRef = useRef<string | null>(null);

  const refreshList = useCallback(async () => {
    const res = await meetingsApi.list();
    setMeetings(res.meetings);
  }, []);

  const selectMeeting = useCallback(async (id: string) => {
    setError('');
    setConfirmDelete(false);
    setPromotedPayload(null);
    const res = await meetingsApi.get(id);
    setSelected(res.meeting);
  }, []);

  useEffect(() => {
    if (!autoLoad) return;
    let cancelled = false;
    void Promise.all([meetingsApi.list(), meetingsApi.getSettings()])
      .then(([listRes, settingsRes]) => {
        if (cancelled) return;
        setMeetings(listRes.meetings);
        setSettings(settingsRes.settings);
        if (listRes.meetings[0]) {
          void meetingsApi.get(listRes.meetings[0].id).then((detail) => {
            if (!cancelled) setSelected(detail.meeting);
          });
        }
      })
      .catch((cause) => {
        if (!cancelled) setError(errorMessageOf(cause, t('meetings.error.generic')));
      });
    return () => {
      cancelled = true;
    };
  }, [autoLoad, t]);

  const filteredMeetings = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (!needle) return meetings;
    return meetings.filter((item) => item.title.toLowerCase().includes(needle));
  }, [meetings, search]);

  const syncUpdatedMeeting = useCallback((updated: MeetingDetailPublic) => {
    setSelected(updated);
    setMeetings((prev) => {
      const rest = prev.filter((item) => item.id !== updated.id);
      return [updated, ...rest].sort((a, b) => b.createdAt - a.createdAt);
    });
  }, []);

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    const title = newTitle.trim();
    if (!title) return;
    setBusy(true);
    setError('');
    try {
      const res = await meetingsApi.create({ title });
      setNewTitle('');
      syncUpdatedMeeting(res.meeting);
      setConfirmDelete(false);
      setPromotedPayload(null);
    } catch (cause) {
      setError(errorMessageOf(cause, t('meetings.error.generic')));
    } finally {
      setBusy(false);
    }
  };

  const handleAcknowledgeConsent = async (acknowledged: boolean) => {
    if (!selected) return;
    setBusy(true);
    setError('');
    try {
      const res = await meetingsApi.update(selected.id, { consentAcknowledged: acknowledged });
      syncUpdatedMeeting(res.meeting);
    } catch (cause) {
      setError(errorMessageOf(cause, t('meetings.error.generic')));
    } finally {
      setBusy(false);
    }
  };

  const runChunkedUpload = async (file: Blob & { name?: string }, filename?: string) => {
    if (!selected) return;
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    setError('');
    setNotice('');
    try {
      const updated = await uploadMeetingFileChunked(selected.id, file, {
        filename: filename ?? file.name,
        mimeType: file.type || 'audio/webm',
        signal: controller.signal,
        onUploadStarted: (uploadId) => {
          activeUploadIdRef.current = uploadId;
        },
        onProgress: (progress) => setUploadProgress(progress),
      });
      syncUpdatedMeeting(updated);
      setNotice(t('meetings.recorder.uploadDone'));
    } catch (cause) {
      if ((cause as { name?: string })?.name === 'AbortError') {
        setNotice(t('meetings.recorder.uploadAborted'));
      } else {
        setError(errorMessageOf(cause, t('meetings.error.generic')));
      }
    } finally {
      setUploadProgress(null);
      uploadAbortRef.current = null;
      activeUploadIdRef.current = null;
    }
  };

  const handleCancelUpload = async () => {
    uploadAbortRef.current?.abort();
    if (selected && activeUploadIdRef.current) {
      await meetingsApi.abortUpload(selected.id, activeUploadIdRef.current).catch(() => undefined);
    }
    setUploadProgress(null);
    activeUploadIdRef.current = null;
  };

  const handleTranscribe = async () => {
    if (!selected) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await meetingsApi.transcribe(selected.id);
      syncUpdatedMeeting(res.meeting);
      setNotice(
        t('meetings.transcribe.done', {
          speakers: String(res.meeting.speakerCount),
          segments: String(res.meeting.segmentCount),
        }),
      );
    } catch (cause) {
      setError(errorMessageOf(cause, t('meetings.error.generic')));
    } finally {
      setBusy(false);
    }
  };

  const handleRenameSpeaker = async (speakerId: string, label: string) => {
    if (!selected) return;
    setBusy(true);
    setError('');
    try {
      const res = await meetingsApi.renameSpeaker(selected.id, speakerId, label);
      syncUpdatedMeeting(res.meeting);
      setNotice(t('meetings.player.savedSpeaker'));
    } catch (cause) {
      setError(errorMessageOf(cause, t('meetings.error.generic')));
    } finally {
      setBusy(false);
    }
  };

  const handleAnalyze = async () => {
    if (!selected) return;
    setBusy(true);
    setError('');
    try {
      const res = await meetingsApi.analyze(selected.id);
      syncUpdatedMeeting(res.meeting);
    } catch (cause) {
      setError(errorMessageOf(cause, t('meetings.error.generic')));
    } finally {
      setBusy(false);
    }
  };

  const handleExportMarkdown = async () => {
    if (!selected) return;
    setError('');
    try {
      const res = await meetingsApi.exportMarkdown(selected.id);
      const blob = new Blob([res.markdown], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = res.filename;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (cause) {
      setError(errorMessageOf(cause, t('meetings.error.generic')));
    }
  };

  const handleCopyMarkdown = async () => {
    if (!selected) return;
    setError('');
    try {
      const res = await meetingsApi.exportMarkdown(selected.id);
      await navigator.clipboard.writeText(res.markdown);
      setNotice(t('meetings.analysis.copiedMd'));
    } catch (cause) {
      setError(errorMessageOf(cause, t('meetings.error.generic')));
    }
  };

  const handlePromoteToPlan = async (input: {
    actionItemId: string;
    confirmed: true;
    projectId: string | null;
    mode: 'inbox' | 'new';
  }) => {
    if (!selected) return;
    setBusy(true);
    setError('');
    try {
      const res = await meetingsApi.promoteToPlan(selected.id, input);
      setPromotedPayload(res.payload);
      setNotice(t('meetings.analysis.promotedToast'));
    } catch (cause) {
      setError(errorMessageOf(cause, t('meetings.error.generic')));
    } finally {
      setBusy(false);
    }
  };

  const handleHardDelete = async () => {
    if (!selected) return;
    setBusy(true);
    setError('');
    try {
      await meetingsApi.hardDelete(selected.id);
      const deletedId = selected.id;
      setMeetings((prev) => prev.filter((item) => item.id !== deletedId));
      setSelected(null);
      setConfirmDelete(false);
      setPromotedPayload(null);
      setNotice(t('meetings.delete.done'));
      await refreshList().catch(() => undefined);
    } catch (cause) {
      setError(errorMessageOf(cause, t('meetings.error.generic')));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveSettings = async (input: MeetingsSettingsUpdateInput) => {
    setBusy(true);
    setError('');
    try {
      const res = await meetingsApi.updateSettings(input);
      setSettings(res.settings);
      setNotice(t('meetings.settingsSaved'));
    } catch (cause) {
      setError(errorMessageOf(cause, t('meetings.error.generic')));
    } finally {
      setBusy(false);
    }
  };

  const handleProbeLocal = async (cliPath: string, modelPath: string) => {
    setBusy(true);
    setError('');
    try {
      const res = await meetingsApi.probeLocal({ cliPath, modelPath });
      setProbeResult(res.probe);
    } catch (cause) {
      setError(errorMessageOf(cause, t('meetings.error.generic')));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="meetings-view" data-meetings-view="true">
      <header className="meetings-head">
        <div className="meetings-title-group">
          <div className="meetings-title-row">
            <AudioLines size={18} aria-hidden="true" />
            <h2 className="meetings-title">{t('meetings.title')}</h2>
            <span className="meetings-privacy-pill">{t('meetings.privacyPill')}</span>
          </div>
          <p className="meetings-subtitle">{t('meetings.subtitle')}</p>
        </div>
        <div className="meetings-head-actions">
          <button
            type="button"
            className="meetings-btn"
            data-meeting-open-settings="true"
            onClick={() => setSettingsOpen((prev) => !prev)}
          >
            <Settings2 size={14} aria-hidden="true" />
            {t('meetings.settingsOpen')}
          </button>
        </div>
      </header>

      {settingsOpen && settings && (
        <MeetingSettingsDrawer
          settings={settings}
          probeResult={probeResult}
          busy={busy}
          onSave={handleSaveSettings}
          onProbeLocal={handleProbeLocal}
          onClose={() => setSettingsOpen(false)}
        />
      )}

      {(notice || error) && (
        <div className={`meetings-banner${error ? ' meetings-banner--error' : ''}`} role="status">
          <span>{error || notice}</span>
          <button
            type="button"
            className="meetings-btn"
            aria-label={t('meetings.dismiss')}
            onClick={() => {
              setNotice('');
              setError('');
            }}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      )}

      <div className="meetings-body">
        <aside className="meetings-sidebar">
          <form className="meetings-create-form" onSubmit={(e) => { void handleCreate(e); }}>
            <input
              type="text"
              className="meetings-input"
              aria-label={t('meetings.createTitle')}
              placeholder={t('meetings.createPlaceholder')}
              value={newTitle}
              onChange={(event) => setNewTitle(event.target.value)}
            />
            <button
              type="submit"
              className="meetings-btn meetings-btn--primary"
              disabled={busy || !newTitle.trim()}
            >
              <Plus size={14} aria-hidden="true" />
              {busy ? t('meetings.creating') : t('meetings.createSubmit')}
            </button>
          </form>

          <input
            type="search"
            className="meetings-input"
            aria-label={t('meetings.list.searchLabel')}
            placeholder={t('meetings.list.searchPlaceholder')}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />

          <span className="meetings-muted">
            {t('meetings.list.count', { count: String(filteredMeetings.length) })}
          </span>

          {filteredMeetings.length === 0 ? (
            <p className="meetings-muted">
              {meetings.length === 0 ? t('meetings.list.empty') : t('meetings.list.noMatch')}
            </p>
          ) : (
            <div className="meetings-list">
              {filteredMeetings.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`meetings-list-item${selected?.id === item.id ? ' is-selected' : ''}`}
                  data-meeting-list-item={item.id}
                  onClick={() => {
                    void selectMeeting(item.id);
                  }}
                >
                  <span className="meetings-list-title">{item.title}</span>
                  <div className="meetings-list-meta">
                    <span>{t(`meetings.status.${item.status}`)}</span>
                    <span>{item.speakerCount > 0 ? String(item.speakerCount) : ''}</span>
                  </div>
                </button>
              ))}
            </div>
          )}
        </aside>

        <main className="meetings-main">
          {!selected ? (
            <div className="meetings-empty">
              <strong>{t('meetings.empty.title')}</strong>
              <p className="meetings-muted">{t('meetings.empty.desc')}</p>
            </div>
          ) : (
            <>
              <div className="meetings-card-head">
                <div>
                  <h3 className="meetings-title">{selected.title}</h3>
                  <span className="meetings-muted">
                    {t(`meetings.status.${selected.status}`)}
                  </span>
                </div>
                <button
                  type="button"
                  className="meetings-btn meetings-btn--danger"
                  disabled={busy}
                  data-meeting-delete-btn="true"
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 size={14} aria-hidden="true" />
                  {t('meetings.delete.btn')}
                </button>
              </div>

              {confirmDelete && (
                <div
                  className="meetings-confirm-box meetings-confirm-box--danger"
                  role="alertdialog"
                  aria-label={t('meetings.delete.confirmTitle')}
                  data-meeting-delete-dialog="true"
                >
                  <strong>{t('meetings.delete.confirmTitle')}</strong>
                  <span>{t('meetings.delete.confirmBody')}</span>
                  <div className="meetings-controls-row">
                    <button
                      type="button"
                      className="meetings-btn meetings-btn--danger"
                      disabled={busy}
                      data-meeting-delete-confirm="true"
                      onClick={() => {
                        void handleHardDelete();
                      }}
                    >
                      {t('meetings.delete.confirmBtn')}
                    </button>
                    <button
                      type="button"
                      className="meetings-btn"
                      onClick={() => setConfirmDelete(false)}
                    >
                      {t('meetings.delete.cancelBtn')}
                    </button>
                  </div>
                </div>
              )}

              <MeetingRecorderPanel
                meeting={selected}
                busy={busy}
                uploadProgress={uploadProgress}
                onAcknowledgeConsent={handleAcknowledgeConsent}
                onUploadFile={(file) => runChunkedUpload(file, file.name)}
                onCancelUpload={handleCancelUpload}
                onUploadRecordedBlob={(blob, filename) => runChunkedUpload(blob, filename)}
                onTranscribe={handleTranscribe}
                onError={(msg) => setError(msg)}
              />

              <MeetingTranscriptPlayer
                meeting={selected}
                busy={busy}
                onRenameSpeaker={handleRenameSpeaker}
              />

              <MeetingAnalysisCard
                meeting={selected}
                busy={busy}
                projects={logicalProjects}
                promotedPayload={promotedPayload}
                onAnalyze={handleAnalyze}
                onExportMarkdown={handleExportMarkdown}
                onCopyMarkdown={handleCopyMarkdown}
                onPromoteToPlan={handlePromoteToPlan}
              />
            </>
          )}
        </main>
      </div>
    </div>
  );
}
