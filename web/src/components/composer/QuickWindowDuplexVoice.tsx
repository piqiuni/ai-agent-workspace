import * as React from 'react';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { AudioLines, Mic, MicOff, ShieldAlert, Square, Volume2 } from 'lucide-react';
import {
  api,
  ApiError,
  type VoiceDuplexSettingsPublic,
} from '../../lib/api';
import { useVoiceDuplexSettings } from '../../lib/voiceDuplexStore';
import {
  attachWindowSafetyListeners,
  base64AudioToBlob,
  cancelBrowserSynthesis,
  computeRmsEnergy,
  createInitialVadState,
  createVadStateMachine,
  isDuplexVoiceCaptureSupported,
  speakWithBrowserSynthesis,
  type VadState,
  type VadStateMachine,
  type VadStopReason,
} from '../../lib/voiceVad';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error('encode_failed'));
    reader.readAsDataURL(blob);
  });
}

function stopReasonKey(reason: VadStopReason) {
  switch (reason) {
    case 'blur':
      return 'quickWindow.duplex.stopReason.blur' as const;
    case 'hidden':
      return 'quickWindow.duplex.stopReason.hidden' as const;
    case 'pagehide':
      return 'quickWindow.duplex.stopReason.pagehide' as const;
    case 'idle_timeout':
      return 'quickWindow.duplex.stopReason.idle_timeout' as const;
    case 'max_session':
      return 'quickWindow.duplex.stopReason.max_session' as const;
    case 'max_turns':
      return 'quickWindow.duplex.stopReason.max_turns' as const;
    case 'session_change':
      return 'quickWindow.duplex.stopReason.session_change' as const;
    case 'error':
      return 'quickWindow.duplex.stopReason.error' as const;
    default:
      return 'quickWindow.duplex.stopReason.manual' as const;
  }
}

function statusLabelKey(status: VadState['status']) {
  switch (status) {
    case 'listening':
      return 'quickWindow.duplex.status.listening' as const;
    case 'speech':
      return 'quickWindow.duplex.status.speech' as const;
    case 'committing':
      return 'quickWindow.duplex.status.committing' as const;
    case 'speaking':
      return 'quickWindow.duplex.status.speaking' as const;
    case 'stopped':
      return 'quickWindow.duplex.status.stopped' as const;
    case 'error':
      return 'quickWindow.duplex.status.error' as const;
    default:
      return 'quickWindow.duplex.status.idle' as const;
  }
}

export interface UseQuickWindowDuplexVoiceOptions {
  disabled: boolean;
  language: string;
  resetKey: string;
  onCommitTranscript: (transcript: string, autoSend: boolean) => void;
  settingsOverride?: VoiceDuplexSettingsPublic;
  autoFetchSettings?: boolean;
}

export interface QuickWindowDuplexVoiceHandle {
  settings: VoiceDuplexSettingsPublic;
  vadState: VadState;
  active: boolean;
  supported: boolean;
  error: string;
  toggle: () => void;
  start: () => boolean;
  stop: (reason?: VadStopReason) => void;
  interruptTts: () => void;
  speakReply: (text: string) => void;
  dismissError: () => void;
}

export function useQuickWindowDuplexVoice({
  disabled,
  language,
  resetKey,
  onCommitTranscript,
  settingsOverride,
  autoFetchSettings = true,
}: UseQuickWindowDuplexVoiceOptions): QuickWindowDuplexVoiceHandle {
  const { t } = useT();
  const storeSettings = useVoiceDuplexSettings(!settingsOverride && autoFetchSettings);
  const settings = settingsOverride ?? storeSettings;
  const supported = isDuplexVoiceCaptureSupported();

  const onCommitRef = useRef(onCommitTranscript);
  onCommitRef.current = onCommitTranscript;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const vadRef = useRef<VadStateMachine | null>(null);
  if (!vadRef.current) {
    vadRef.current = createVadStateMachine({
      threshold: settings.vadThreshold,
      silenceMs: settings.vadSilenceMs,
      maxTurnDurationMs: settings.maxTurnDurationSec * 1000,
      idleAutoStopMs: settings.idleAutoStopSec * 1000,
      maxSessionDurationMs: settings.maxSessionDurationMin * 60_000,
      maxTurnsPerSession: settings.maxTurnsPerSession,
      bargeInEnabled: settings.bargeInEnabled,
    });
  }

  const [vadState, setVadState] = useState<VadState>(() => createInitialVadState());
  const [error, setError] = useState('');

  const runGenRef = useRef(0);
  const ttsGenRef = useRef(0);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const sampleTimerRef = useRef<number | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const ttsAbortRef = useRef<AbortController | null>(null);
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);

  useEffect(() => {
    vadRef.current?.updateConfig({
      threshold: settings.vadThreshold,
      silenceMs: settings.vadSilenceMs,
      maxTurnDurationMs: settings.maxTurnDurationSec * 1000,
      idleAutoStopMs: settings.idleAutoStopSec * 1000,
      maxSessionDurationMs: settings.maxSessionDurationMin * 60_000,
      maxTurnsPerSession: settings.maxTurnsPerSession,
      bargeInEnabled: settings.bargeInEnabled,
    });
  }, [settings]);

  const cleanupTtsOnly = useCallback(() => {
    ttsGenRef.current += 1;
    ttsAbortRef.current?.abort();
    ttsAbortRef.current = null;
    if (audioElRef.current) {
      try {
        audioElRef.current.pause();
        audioElRef.current.src = '';
      } catch {
        /* ignore audio teardown */
      }
      audioElRef.current = null;
    }
    if (audioUrlRef.current) {
      try {
        URL.revokeObjectURL(audioUrlRef.current);
      } catch {
        /* ignore revoke errors */
      }
      audioUrlRef.current = null;
    }
    cancelBrowserSynthesis();
  }, []);

  const cleanupMicResources = useCallback(() => {
    if (sampleTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearInterval(sampleTimerRef.current);
      sampleTimerRef.current = null;
    }
    const recorder = recorderRef.current;
    recorderRef.current = null;
    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.ondataavailable = null;
        recorder.onstop = null;
        recorder.stop();
      } catch {
        /* ignore recorder stop errors */
      }
    }
    chunksRef.current = [];
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          /* ignore track cleanup */
        }
      }
      streamRef.current = null;
    }
    analyserRef.current = null;
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => undefined);
      audioCtxRef.current = null;
    }
  }, []);

  const stop = useCallback(
    (reason: VadStopReason = 'manual') => {
      runGenRef.current += 1;
      cleanupTtsOnly();
      cleanupMicResources();
      const res = vadRef.current!.step({ type: 'stop', reason, nowMs: Date.now() });
      setVadState(res.state);
    },
    [cleanupMicResources, cleanupTtsOnly],
  );

  const discardUtteranceRecorder = useCallback(() => {
    const recorder = recorderRef.current;
    recorderRef.current = null;
    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.ondataavailable = null;
        recorder.onstop = null;
        recorder.stop();
      } catch {
        /* ignore recorder stop errors */
      }
    }
    chunksRef.current = [];
  }, []);

  const startUtteranceRecorder = useCallback((runGen: number) => {
    const stream = streamRef.current;
    if (!stream || runGenRef.current !== runGen || typeof MediaRecorder !== 'function') return;
    discardUtteranceRecorder();

    const mimeType = MediaRecorder.isTypeSupported?.('audio/webm;codecs=opus')
      ? 'audio/webm;codecs=opus'
      : 'audio/webm';
    try {
      const recorder = new MediaRecorder(stream, { mimeType });
      chunksRef.current = [];
      recorder.ondataavailable = (ev) => {
        if (runGenRef.current === runGen && ev.data && ev.data.size > 0) {
          chunksRef.current.push(ev.data);
        }
      };
      recorder.start(250);
      recorderRef.current = recorder;
    } catch {
      /* continue listening even if recorder restart is rejected */
    }
  }, [discardUtteranceRecorder]);

  const commitCurrentUtterance = useCallback(
    (runGen: number) => {
      const recorder = recorderRef.current;
      recorderRef.current = null;
      const recordedChunks = [...chunksRef.current];
      chunksRef.current = [];

      const finalize = async (blob: Blob) => {
        if (runGenRef.current !== runGen) return;
        if (blob.size > 0) {
          try {
            const audioBase64 = await blobToBase64(blob);
            if (runGenRef.current !== runGen) return;
            const res = await api.transcribeVoice({
              audioBase64,
              mimeType: blob.type || 'audio/webm',
              language: language !== 'auto' ? language : undefined,
            });
            if (runGenRef.current !== runGen) return;
            const clean = res.text.trim();
            if (clean) {
              onCommitRef.current(clean, settingsRef.current.autoSendEnabled);
            }
          } catch (cause) {
            if (runGenRef.current !== runGen) return;
            setError(
              cause instanceof ApiError && cause.message
                ? cause.message
                : t('quickWindow.duplex.error.transcribe'),
            );
          }
        }
        if (runGenRef.current !== runGen) return;
        const next = vadRef.current!.step({ type: 'commit_done', nowMs: Date.now() });
        setVadState(next.state);
        for (const action of next.actions) {
          if (action.type === 'stop_mic') stop(action.reason);
        }
      };

      if (!recorder || recorder.state === 'inactive') {
        void finalize(new Blob(recordedChunks, { type: 'audio/webm' }));
        return;
      }

      recorder.onstop = () => {
        const mime = recorder.mimeType || 'audio/webm';
        void finalize(new Blob(recordedChunks, { type: mime }));
      };
      try {
        recorder.stop();
      } catch {
        void finalize(new Blob(recordedChunks, { type: 'audio/webm' }));
      }
    },
    [language, startUtteranceRecorder, stop, t],
  );

  const interruptTts = useCallback(() => {
    cleanupTtsOnly();
    const res = vadRef.current!.step({ type: 'barge_in', nowMs: Date.now() });
    setVadState(res.state);
  }, [cleanupTtsOnly]);

  const speakReply = useCallback(
    (rawText: string) => {
      const text = rawText.trim().slice(0, 2_000);
      if (!text || !settingsRef.current.ttsEnabled) return;
      cleanupTtsOnly();
      const ttsGen = ttsGenRef.current;
      const runGen = runGenRef.current;
      const abort = new AbortController();
      ttsAbortRef.current = abort;

      const started = vadRef.current!.step({ type: 'tts_start', nowMs: Date.now() });
      setVadState(started.state);

      const finish = () => {
        if (ttsGenRef.current !== ttsGen) return;
        cleanupTtsOnly();
        const done = vadRef.current!.step({ type: 'tts_end', nowMs: Date.now() });
        setVadState(done.state);
        for (const action of done.actions) {
          if (action.type === 'stop_mic') {
            stop(action.reason);
          }
        }
      };

      const playBrowserFallback = () => {
        if (ttsGenRef.current !== ttsGen) return;
        const ok = speakWithBrowserSynthesis(
          text,
          { language, speed: settingsRef.current.ttsSpeed },
          finish,
        );
        if (!ok) {
          setError(t('quickWindow.duplex.error.tts'));
          finish();
        }
      };

      void api
        .synthesizeVoiceTts(
          {
            text,
            language,
            voice: settingsRef.current.ttsVoice,
            speed: settingsRef.current.ttsSpeed,
            format: settingsRef.current.ttsFormat,
            backend: settingsRef.current.ttsBackend,
          },
          abort.signal,
        )
        .then((res) => {
          if (ttsGenRef.current !== ttsGen || abort.signal.aborted) return;
          if (res.mode === 'browser' || !res.audioBase64) {
            playBrowserFallback();
            return;
          }
          const blob = base64AudioToBlob(res.audioBase64, res.mimeType ?? 'audio/mpeg');
          const url = URL.createObjectURL(blob);
          audioUrlRef.current = url;
          const audio = new Audio(url);
          audioElRef.current = audio;
          audio.onended = finish;
          audio.onerror = () => {
            if (settingsRef.current.ttsFallbackToBrowser) {
              playBrowserFallback();
            } else {
              setError(t('quickWindow.duplex.error.tts'));
              finish();
            }
          };
          void audio.play().catch(() => {
            if (settingsRef.current.ttsFallbackToBrowser) {
              playBrowserFallback();
            } else {
              finish();
            }
          });
        })
        .catch((cause) => {
          if (ttsGenRef.current !== ttsGen || abort.signal.aborted) return;
          const serverRecommended =
            cause instanceof ApiError ? cause.payload?.fallbackRecommended : undefined;
          const allowFallback =
            settingsRef.current.ttsFallbackToBrowser &&
            serverRecommended !== false &&
            (serverRecommended === true || !(cause instanceof ApiError) || cause.status >= 500);
          if (allowFallback) {
            playBrowserFallback();
            return;
          }
          setError(t('quickWindow.duplex.error.tts'));
          finish();
        });
    },
    [cleanupTtsOnly, language, startUtteranceRecorder, stop, t],
  );

  const start = useCallback(() => {
    if (disabled || !settingsRef.current.enabled) return false;
    if (!isDuplexVoiceCaptureSupported()) {
      setError(t('quickWindow.duplex.unsupported'));
      return false;
    }
    setError('');
    const runGen = runGenRef.current + 1;
    runGenRef.current = runGen;
    cleanupTtsOnly();
    cleanupMicResources();

    const started = vadRef.current!.step({ type: 'start', nowMs: Date.now() });
    setVadState(started.state);

    void navigator.mediaDevices
      .getUserMedia({ audio: true })
      .then((stream) => {
        if (runGenRef.current !== runGen) {
          for (const track of stream.getTracks()) track.stop();
          return;
        }
        streamRef.current = stream;
        const AudioCtx =
          window.AudioContext ??
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!AudioCtx) {
          stop('error');
          setError(t('quickWindow.duplex.unsupported'));
          return;
        }
        const ctx = new AudioCtx();
        audioCtxRef.current = ctx;
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        source.connect(analyser);
        analyserRef.current = analyser;
        const buffer = new Float32Array(analyser.fftSize);

        // Wait until speech onset before allocating MediaRecorder chunks so idle silence never accumulates.
        sampleTimerRef.current = window.setInterval(() => {
          if (runGenRef.current !== runGen || !analyserRef.current) return;
          analyserRef.current.getFloatTimeDomainData(buffer);
          const rms = computeRmsEnergy(buffer);
          const prevStatus = vadRef.current!.getState().status;
          const res = vadRef.current!.step({ type: 'audio_frame', rms, nowMs: Date.now() });
          setVadState(res.state);
          if (prevStatus !== 'speech' && res.state.status === 'speech') {
            startUtteranceRecorder(runGen);
          }
          for (const action of res.actions) {
            if (action.type === 'cancel_tts') cleanupTtsOnly();
            if (action.type === 'discard_utterance') discardUtteranceRecorder();
            if (action.type === 'commit_turn') commitCurrentUtterance(runGen);
            if (action.type === 'stop_mic') {
              cleanupTtsOnly();
              cleanupMicResources();
            }
          }
        }, 60);
      })
      .catch(() => {
        if (runGenRef.current !== runGen) return;
        setError(t('quickWindow.duplex.error.mic'));
        stop('error');
      });

    return true;
  }, [cleanupMicResources, cleanupTtsOnly, commitCurrentUtterance, disabled, discardUtteranceRecorder, startUtteranceRecorder, stop, t]);

  const toggle = useCallback(() => {
    if (vadState.micActive) {
      stop('manual');
    } else {
      start();
    }
  }, [start, stop, vadState.micActive]);

  // Hard focus-loss & tray safety invariant: NEVER keep recording when blurred or hidden.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    return attachWindowSafetyListeners(window, document, (reason) => {
      const current = vadRef.current?.getState();
      if (current?.micActive || current?.ttsActive) {
        stop(reason);
      }
    });
  }, [stop]);

  // Session ownership invariant: stop mic & cancel TTS on tab/session switch or disable.
  useEffect(() => {
    const current = vadRef.current?.getState();
    if (current?.micActive || current?.ttsActive) {
      stop('session_change');
    }
  }, [resetKey, stop]);

  useEffect(() => {
    if ((disabled || !settings.enabled) && vadRef.current?.getState().micActive) {
      stop('manual');
    }
  }, [disabled, settings.enabled, stop]);

  useEffect(() => {
    return () => {
      runGenRef.current += 1;
      cleanupTtsOnly();
      cleanupMicResources();
    };
  }, [cleanupMicResources, cleanupTtsOnly]);

  return {
    settings,
    vadState,
    active: vadState.micActive,
    supported,
    error,
    toggle,
    start,
    stop,
    interruptTts,
    speakReply,
    dismissError: () => setError(''),
  };
}

export interface QuickWindowDuplexVoiceProps {
  settings: VoiceDuplexSettingsPublic;
  vadState: VadState;
  disabled: boolean;
  error?: string;
  visible?: boolean;
  onToggle: () => void;
  onInterruptTts: () => void;
  onDismissError?: () => void;
}

export function QuickWindowDuplexVoice({
  settings,
  vadState,
  disabled,
  error = '',
  visible,
  onToggle,
  onInterruptTts,
  onDismissError,
}: QuickWindowDuplexVoiceProps) {
  const { t } = useT();
  const shouldShow = visible ?? settings.enabled;
  if (!shouldShow) return null;

  const isSpeaking = vadState.status === 'speaking' || vadState.ttsActive;
  const isListening = vadState.micActive && !isSpeaking;
  const badgeClass = [
    'qw-duplex-badge',
    isSpeaking ? 'qw-duplex-badge--speaking' : '',
    vadState.status === 'speech' ? 'qw-duplex-badge--speech' : '',
    isListening && vadState.status !== 'speech' ? 'qw-duplex-badge--listening' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className="qw-duplex-bar"
      data-qw-duplex="true"
      data-duplex-status={vadState.status}
      data-duplex-mic-active={vadState.micActive ? 'true' : 'false'}
      data-duplex-auto-approve="false"
    >
      <button
        type="button"
        className={`qw-duplex-toggle${vadState.micActive ? ' is-active' : ''}`}
        disabled={disabled && !vadState.micActive}
        aria-pressed={vadState.micActive}
        data-duplex-toggle="true"
        onClick={onToggle}
      >
        {vadState.micActive ? <Mic size={12} aria-hidden="true" /> : <MicOff size={12} aria-hidden="true" />}
        <span>{vadState.micActive ? t('quickWindow.duplex.stop') : t('quickWindow.duplex.start')}</span>
      </button>

      <span className={badgeClass} role="status" aria-live="polite">
        {isSpeaking ? (
          <Volume2 size={11} aria-hidden="true" />
        ) : vadState.micActive ? (
          <AudioLines size={11} aria-hidden="true" />
        ) : null}
        <span>{t(statusLabelKey(vadState.status))}</span>
      </span>

      <span className="qw-duplex-meta">
        {t('quickWindow.duplex.turns', {
          used: vadState.turnsCommitted,
          max: settings.maxTurnsPerSession,
        })}
      </span>

      {isSpeaking ? (
        <button
          type="button"
          className="button button--ghost button--small qw-duplex-interrupt"
          data-duplex-interrupt="true"
          onClick={onInterruptTts}
        >
          <Square size={10} aria-hidden="true" />
          <span>{t('quickWindow.duplex.interrupt')}</span>
        </button>
      ) : null}

      <span
        className="qw-duplex-safety"
        role="note"
        data-duplex-no-auto-approve="true"
      >
        <ShieldAlert size={11} aria-hidden="true" />
        <span>{t('quickWindow.duplex.noAutoApprove')}</span>
      </span>

      {!vadState.micActive && vadState.stopReason && vadState.stopReason !== 'manual' ? (
        <span className="qw-duplex-stop-reason" data-duplex-stop-reason={vadState.stopReason}>
          {t(stopReasonKey(vadState.stopReason))}
        </span>
      ) : null}

      {error ? (
        <button
          type="button"
          className="qw-duplex-error"
          role="alert"
          onClick={onDismissError}
        >
          {error}
        </button>
      ) : null}
    </div>
  );
}
