import * as React from 'react';
import { useEffect, useRef, useState } from 'react';
import { Mic, ShieldAlert, Square, Upload, X } from 'lucide-react';
import { useT } from '../../i18n/store';
import './registerCatalogs';
import {
  DEFAULT_MEETING_CHUNK_SIZE,
  type ChunkedUploadProgress,
  type MeetingDetailPublic,
} from '../../lib/api/meetings';

export interface MeetingRecorderPanelProps {
  meeting: MeetingDetailPublic;
  busy: boolean;
  uploadProgress: ChunkedUploadProgress | null;
  recordingActive?: boolean;
  recordingElapsedSec?: number;
  onAcknowledgeConsent: (acknowledged: boolean) => void | Promise<void>;
  onUploadFile: (file: File) => void | Promise<void>;
  onCancelUpload: () => void | Promise<void>;
  onUploadRecordedBlob: (blob: Blob, filename: string) => void | Promise<void>;
  onTranscribe: () => void | Promise<void>;
  onError?: (message: string) => void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatElapsed(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const m = String(Math.floor(safe / 60)).padStart(2, '0');
  const s = String(safe % 60).padStart(2, '0');
  return `${m}:${s}`;
}

export function MeetingRecorderPanel({
  meeting,
  busy,
  uploadProgress,
  recordingActive: controlledRecording,
  recordingElapsedSec: controlledElapsed,
  onAcknowledgeConsent,
  onUploadFile,
  onCancelUpload,
  onUploadRecordedBlob,
  onTranscribe,
  onError,
}: MeetingRecorderPanelProps) {
  const { t } = useT();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const [internalRecording, setInternalRecording] = useState(false);
  const [internalElapsed, setInternalElapsed] = useState(0);
  const [micUnsupported, setMicUnsupported] = useState(false);

  const isRecording = controlledRecording ?? internalRecording;
  const elapsedSec = controlledElapsed ?? internalElapsed;
  const consented = meeting.consentAcknowledged;

  const stopTracks = () => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }
  };

  useEffect(() => {
    const handlePageHide = () => {
      if (recorderRef.current && recorderRef.current.state !== 'inactive') {
        try {
          recorderRef.current.stop();
        } catch {
          /* best effort stop */
        }
      }
      stopTracks();
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', handlePageHide);
    }
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', handlePageHide);
      }
      handlePageHide();
    };
  }, []);

  const handleStartMic = async () => {
    if (!consented) return;
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === 'undefined'
    ) {
      setMicUnsupported(true);
      onError?.(t('meetings.recorder.micUnavailable'));
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      chunksRef.current = [];
      const preferredMime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm'
        : 'audio/webm';
      const recorder = new MediaRecorder(stream, { mimeType: preferredMime });
      recorderRef.current = recorder;

      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onerror = () => {
        stopTracks();
        setInternalRecording(false);
        onError?.(t('meetings.recorder.micError'));
      };
      recorder.onstop = () => {
        stopTracks();
        setInternalRecording(false);
        const blob = new Blob(chunksRef.current, { type: preferredMime });
        chunksRef.current = [];
        if (blob.size > 0) {
          void onUploadRecordedBlob(blob, `meeting-mic-${Date.now()}.webm`);
        }
      };

      recorder.start(1000);
      setInternalElapsed(0);
      setInternalRecording(true);
      timerRef.current = setInterval(() => {
        setInternalElapsed((prev) => prev + 1);
      }, 1000);
    } catch {
      stopTracks();
      setInternalRecording(false);
      onError?.(t('meetings.recorder.micError'));
    }
  };

  const handleStopMic = () => {
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      try {
        recorderRef.current.stop();
      } catch {
        stopTracks();
        setInternalRecording(false);
      }
    } else {
      stopTracks();
      setInternalRecording(false);
    }
  };

  const uploadPercent = uploadProgress && uploadProgress.totalBytes > 0
    ? Math.min(100, Math.round((uploadProgress.bytesDone / uploadProgress.totalBytes) * 100))
    : 0;

  return (
    <section className="meetings-card" data-meeting-recorder="true">
      <div className="meetings-card-head">
        <h3 className="meetings-card-title">{t('meetings.recorder.heading')}</h3>
        {meeting.hasAudio && meeting.filename && (
          <span className="meetings-muted">
            {t('meetings.recorder.fileMeta', {
              name: meeting.filename,
              size: formatBytes(meeting.audioBytes),
            })}
          </span>
        )}
      </div>

      <div
        className="meetings-consent-banner"
        role="region"
        aria-label={t('meetings.consent.title')}
        data-meeting-consent-banner="true"
      >
        <div className="meetings-controls-row">
          <ShieldAlert size={16} aria-hidden="true" />
          <strong>{t('meetings.consent.title')}</strong>
        </div>
        <span>{t('meetings.consent.body')}</span>
        <label className="meetings-consent-check">
          <input
            type="checkbox"
            checked={consented}
            disabled={busy || isRecording}
            data-meeting-consent-checkbox="true"
            onChange={(event) => {
              void onAcknowledgeConsent(event.target.checked);
            }}
          />
          <span>{t('meetings.consent.checkbox')}</span>
        </label>
        {!consented && (
          <span className="meetings-muted">{t('meetings.consent.requiredHint')}</span>
        )}
      </div>

      {isRecording && (
        <div
          className="meetings-recording-indicator"
          role="status"
          aria-live="assertive"
          data-meeting-recording="active"
        >
          <div className="meetings-controls-row">
            <span className="meetings-rec-badge">
              <span className="meetings-rec-dot" aria-hidden="true" />
              {t('meetings.recorder.activeBadge')}
            </span>
            <span>
              {t('meetings.recorder.activeStatus', { elapsed: formatElapsed(elapsedSec) })}
            </span>
          </div>
          <button
            type="button"
            className="meetings-btn meetings-btn--danger"
            data-meeting-stop-mic="true"
            onClick={handleStopMic}
          >
            <Square size={14} aria-hidden="true" />
            {t('meetings.recorder.stopMic')}
          </button>
        </div>
      )}

      <div className="meetings-controls-row">
        <input
          ref={fileInputRef}
          type="file"
          accept="audio/*,.mp3,.m4a,.wav,.ogg,.webm,.flac,.aac"
          hidden
          disabled={!consented || busy || isRecording}
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) void onUploadFile(file);
          }}
        />
        <button
          type="button"
          className="meetings-btn meetings-btn--primary"
          disabled={!consented || busy || isRecording || Boolean(uploadProgress)}
          data-meeting-upload-btn="true"
          onClick={() => fileInputRef.current?.click()}
        >
          <Upload size={14} aria-hidden="true" />
          {t('meetings.recorder.uploadBtn')}
        </button>

        {!isRecording && (
          <button
            type="button"
            className="meetings-btn"
            disabled={!consented || busy || Boolean(uploadProgress)}
            data-meeting-start-mic="true"
            onClick={() => {
              void handleStartMic();
            }}
          >
            <Mic size={14} aria-hidden="true" />
            {t('meetings.recorder.startMic')}
          </button>
        )}

        {meeting.hasAudio && (
          <button
            type="button"
            className="meetings-btn"
            disabled={busy || isRecording || Boolean(uploadProgress)}
            data-meeting-transcribe-btn="true"
            onClick={() => {
              void onTranscribe();
            }}
          >
            {meeting.status === 'transcribing'
              ? t('meetings.transcribe.running')
              : t('meetings.transcribe.btn')}
          </button>
        )}
      </div>

      {micUnsupported && (
        <span className="meetings-muted">{t('meetings.recorder.micUnavailable')}</span>
      )}

      <span className="meetings-muted">
        {t('meetings.recorder.chunkHint', { size: formatBytes(DEFAULT_MEETING_CHUNK_SIZE) })}
      </span>

      {uploadProgress && (
        <div className="meetings-controls-row" data-meeting-upload-progress="true">
          <div className="meetings-progress-track" aria-hidden="true">
            <div className="meetings-progress-fill" style={{ width: `${uploadPercent}%` }} />
          </div>
          <span className="meetings-muted">
            {t('meetings.recorder.uploading', {
              done: String(uploadProgress.chunksDone),
              total: String(uploadProgress.totalChunks),
              percent: String(uploadPercent),
            })}
          </span>
          <button
            type="button"
            className="meetings-btn"
            onClick={() => {
              void onCancelUpload();
            }}
          >
            <X size={14} aria-hidden="true" />
            {t('meetings.recorder.cancelUpload')}
          </button>
        </div>
      )}
    </section>
  );
}
