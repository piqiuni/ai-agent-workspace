import * as React from 'react';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Mic, MicOff, X } from 'lucide-react';
import { useT } from '../../i18n/store';
import type { Locale, MessageKey } from '../../i18n/types';
import type { VoiceSettingsPublic } from '../../lib/api';
import {
  beginMediaVoiceCapture,
  isMediaRecorderCaptureSupported,
  mapMediaCaptureErrorCode,
  type MediaVoiceSession,
} from '../../lib/voiceMediaRecorder';
import { useVoiceSettings } from '../../lib/voiceSettingsStore';
import {
  combineVoicePreview,
  createInitialVoicePttState,
  createVoicePttController,
  isVoicePttSupported,
  type SpeechRecognitionHost,
  type VoicePttController,
  type VoicePttErrorCode,
  type VoicePttState,
} from '../../lib/voicePtt';
import { IconButton, Spinner } from '../ui';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../../styles/components/36-voice-ptt.css');
}

export function voiceErrorMessageKey(code: VoicePttErrorCode | null): MessageKey {
  switch (code) {
    case 'unsupported':
      return 'composer.voice.error.unsupported';
    case 'permission_denied':
      return 'composer.voice.error.permissionDenied';
    case 'no_microphone':
      return 'composer.voice.error.noMicrophone';
    case 'no_speech':
      return 'composer.voice.error.noSpeech';
    case 'network':
      return 'composer.voice.error.network';
    case 'start_failed':
      return 'composer.voice.error.startFailed';
    default:
      return 'composer.voice.error.unknown';
  }
}

export interface UseComposerVoicePttOptions {
  disabled: boolean;
  locale: Locale;
  resetKey: string;
  onCommitDraft: (transcript: string) => void;
  target?: SpeechRecognitionHost | null;
  optIn?: boolean;
  voiceConfigOverride?: VoiceSettingsPublic;
}

export interface ComposerVoicePttHandle {
  state: VoicePttState;
  active: boolean;
  enabled: boolean;
  start: () => boolean;
  stop: () => void;
  abort: () => void;
  dismissError: () => void;
}

export function useComposerVoicePtt({
  disabled,
  locale,
  resetKey,
  onCommitDraft,
  target,
  optIn = false,
  voiceConfigOverride,
}: UseComposerVoicePttOptions): ComposerVoicePttHandle {
  const onCommitRef = useRef(onCommitDraft);
  onCommitRef.current = onCommitDraft;

  const storeConfig = useVoiceSettings(optIn && !voiceConfigOverride);
  const config = voiceConfigOverride ?? storeConfig;
  const enabled = optIn ? config.enabled : true;
  const usesMediaBackend = optIn && enabled && config.backend !== 'browser';

  const controllerRef = useRef<VoicePttController | null>(null);
  const mediaSessionRef = useRef<MediaVoiceSession | null>(null);
  const mediaRunRef = useRef(0);

  const [browserState, setBrowserState] = useState<VoicePttState>(() =>
    createInitialVoicePttState(isVoicePttSupported(target)),
  );
  const [mediaState, setMediaState] = useState<VoicePttState>(() =>
    createInitialVoicePttState(isMediaRecorderCaptureSupported()),
  );

  useEffect(() => {
    if (!enabled || usesMediaBackend) {
      controllerRef.current?.dispose();
      controllerRef.current = null;
      return;
    }
    const controller = createVoicePttController({
      lang: config.language !== 'auto' && optIn ? config.language : locale,
      target,
      onStateChange: (next) => setBrowserState(next),
      onCommitDraft: (transcript) => onCommitRef.current(transcript),
    });
    controllerRef.current = controller;
    setBrowserState(controller.getState());
    return () => {
      controller.dispose();
      controllerRef.current = null;
    };
  }, [target, enabled, usesMediaBackend, optIn, config.language, locale]);

  useEffect(() => {
    if (disabled || !enabled) {
      controllerRef.current?.abort();
      mediaRunRef.current += 1;
      mediaSessionRef.current?.abort();
      mediaSessionRef.current = null;
    }
  }, [disabled, enabled]);

  useEffect(() => {
    controllerRef.current?.abort();
    mediaRunRef.current += 1;
    mediaSessionRef.current?.abort();
    mediaSessionRef.current = null;
    setMediaState(createInitialVoicePttState(isMediaRecorderCaptureSupported()));
  }, [resetKey]);

  const state = !enabled
    ? createInitialVoicePttState(false)
    : usesMediaBackend
      ? mediaState
      : browserState;

  const active = state.status === 'listening' || state.status === 'processing';

  const start = useCallback(() => {
    if (disabled || !enabled) return false;
    if (!usesMediaBackend) {
      return controllerRef.current?.start() ?? false;
    }
    if (!isMediaRecorderCaptureSupported()) {
      setMediaState({
        ...createInitialVoicePttState(false),
        status: 'unsupported',
        errorCode: 'unsupported',
      });
      return false;
    }
    const runId = mediaRunRef.current + 1;
    mediaRunRef.current = runId;
    setMediaState({
      ...createInitialVoicePttState(true),
      status: 'listening',
    });
    void beginMediaVoiceCapture()
      .then((session) => {
        if (mediaRunRef.current !== runId) {
          session.abort();
          return;
        }
        mediaSessionRef.current = session;
      })
      .catch((cause) => {
        if (mediaRunRef.current !== runId) return;
        const code = mapMediaCaptureErrorCode(cause);
        setMediaState({
          ...createInitialVoicePttState(true),
          status: code === 'permission_denied' ? 'permission_denied' : 'error',
          errorCode: code,
          errorDetail: cause instanceof Error ? cause.message : null,
        });
      });
    return true;
  }, [disabled, enabled, usesMediaBackend]);

  const stop = useCallback(() => {
    if (!usesMediaBackend) {
      controllerRef.current?.stop();
      return;
    }
    const session = mediaSessionRef.current;
    mediaSessionRef.current = null;
    const runId = mediaRunRef.current;
    if (!session) {
      setMediaState(createInitialVoicePttState(isMediaRecorderCaptureSupported()));
      return;
    }
    setMediaState((prev) => ({ ...prev, status: 'processing' }));
    void session
      .stopAndTranscribe(config.language)
      .then((text) => {
        if (mediaRunRef.current !== runId) return;
        const clean = text.trim();
        if (clean) {
          onCommitRef.current(clean);
          setMediaState(createInitialVoicePttState(true));
        } else {
          setMediaState({
            ...createInitialVoicePttState(true),
            status: 'error',
            errorCode: 'no_speech',
          });
        }
      })
      .catch((cause) => {
        if (mediaRunRef.current !== runId) return;
        setMediaState({
          ...createInitialVoicePttState(true),
          status: 'error',
          errorCode: mapMediaCaptureErrorCode(cause),
          errorDetail: cause instanceof Error ? cause.message : null,
        });
      });
  }, [usesMediaBackend, config.language]);

  const abort = useCallback(() => {
    if (!usesMediaBackend) {
      controllerRef.current?.abort();
      return;
    }
    mediaRunRef.current += 1;
    mediaSessionRef.current?.abort();
    mediaSessionRef.current = null;
    setMediaState({
      ...createInitialVoicePttState(isMediaRecorderCaptureSupported()),
      cancelled: true,
    });
  }, [usesMediaBackend]);

  const dismissError = useCallback(() => {
    if (!usesMediaBackend) {
      controllerRef.current?.resetError();
      return;
    }
    setMediaState(createInitialVoicePttState(isMediaRecorderCaptureSupported()));
  }, [usesMediaBackend]);

  useEffect(() => {
    if (!active || typeof window === 'undefined') return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      abort();
    };
    window.addEventListener('keydown', handleEscape);
    return () => window.removeEventListener('keydown', handleEscape);
  }, [active, abort]);

  return { state, active, enabled, start, stop, abort, dismissError };
}

export function ComposerVoiceBanner({
  state,
  onAbort,
  onDismissError,
  visible = true,
}: {
  state: VoicePttState;
  onAbort: () => void;
  onDismissError: () => void;
  visible?: boolean;
}) {
  const { t } = useT();
  if (!visible) return null;
  const isListening = state.status === 'listening';
  const isProcessing = state.status === 'processing';
  const isDegraded =
    state.status === 'unsupported' ||
    state.status === 'permission_denied' ||
    state.status === 'error';

  if (!isListening && !isProcessing && !isDegraded) return null;

  const preview = combineVoicePreview(state);
  const modifier = isListening
    ? 'listening'
    : isProcessing
      ? 'processing'
      : 'degraded';

  return (
    <div
      className={`composer-voice-banner composer-voice-banner--${modifier}`}
      role="status"
      aria-live="polite"
      data-voice-status={state.status}
      data-voice-error={state.errorCode ?? ''}
    >
      {isListening ? (
        <span className="composer-voice-banner__dot" aria-hidden="true" />
      ) : isProcessing ? (
        <Spinner size={12} />
      ) : (
        <MicOff size={13} aria-hidden="true" />
      )}
      <div className="composer-voice-banner__body">
        <div className="composer-voice-banner__headline">
          <span>
            {isListening
              ? t('composer.voice.listening')
              : isProcessing
                ? t('composer.voice.processing')
                : t(voiceErrorMessageKey(state.errorCode))}
          </span>
          {isListening || isProcessing ? (
            <span className="composer-voice-banner__hint">
              {t('composer.voice.releaseHint')}
            </span>
          ) : null}
        </div>
        {isListening || isProcessing ? (
          <div className="composer-voice-banner__preview">
            {preview || t('composer.voice.draftOnlyHint')}
          </div>
        ) : null}
      </div>
      <span className="composer-voice-banner__actions">
        {isListening || isProcessing ? (
          <IconButton
            icon={X}
            iconSize={13}
            label={t('composer.voice.cancel')}
            onClick={onAbort}
          />
        ) : (
          <IconButton
            icon={X}
            iconSize={13}
            label={t('composer.voice.dismiss')}
            onClick={onDismissError}
          />
        )}
      </span>
    </div>
  );
}

export function ComposerVoiceTrigger({
  state,
  disabled,
  onStart,
  onStop,
  onAbort,
  visible = true,
}: {
  state: VoicePttState;
  disabled: boolean;
  onStart: () => boolean;
  onStop: () => void;
  onAbort: () => void;
  visible?: boolean;
}) {
  const { t } = useT();
  if (!visible) return null;
  const isListening = state.status === 'listening';
  const isProcessing = state.status === 'processing';
  const isUnsupported = !state.supported || state.status === 'unsupported';
  const isError = state.status === 'error' || state.status === 'permission_denied';

  const label = isUnsupported
    ? t('composer.voice.unsupportedTitle')
    : isListening
      ? t('composer.voice.listening')
      : isProcessing
        ? t('composer.voice.processing')
        : t('composer.voice.holdToTalk');

  const className = [
    'composer-voice-trigger',
    isListening ? 'composer-voice-trigger--listening' : '',
    isProcessing ? 'composer-voice-trigger--processing' : '',
    isUnsupported ? 'composer-voice-trigger--unsupported' : '',
    isError ? 'composer-voice-trigger--error' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const handlePointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (disabled || event.button !== 0) return;
    event.preventDefault();
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      /* synthetic or unsupported pointer capture */
    }
    onStart();
  };

  const handlePointerRelease = (event: ReactPointerEvent<HTMLButtonElement>) => {
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      /* ignore release errors */
    }
    if (isListening) onStop();
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (event.key === 'Escape' && (isListening || isProcessing)) {
      event.preventDefault();
      onAbort();
      return;
    }
    if ((event.key === ' ' || event.key === 'Enter') && !event.repeat) {
      event.preventDefault();
      onStart();
    }
  };

  const handleKeyUp = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      if (isListening) onStop();
    }
  };

  return (
    <button
      type="button"
      className={className}
      disabled={disabled}
      aria-label={label}
      title={label}
      aria-pressed={isListening || isProcessing}
      data-voice-status={state.status}
      data-voice-supported={state.supported ? 'true' : 'false'}
      onPointerDown={handlePointerDown}
      onPointerUp={handlePointerRelease}
      onPointerCancel={handlePointerRelease}
      onKeyDown={handleKeyDown}
      onKeyUp={handleKeyUp}
      onBlur={() => {
        if (isListening) onStop();
      }}
    >
      {isUnsupported ? (
        <MicOff size={15} aria-hidden="true" />
      ) : (
        <Mic size={15} aria-hidden="true" />
      )}
      {isListening ? <span className="composer-voice-pulse" aria-hidden="true" /> : null}
    </button>
  );
}
