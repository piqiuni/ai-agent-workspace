/**
 * Pure WebAudio RMS energy Voice Activity Detection (VAD) state machine and
 * Quick Window focus/visibility/barge-in safety helpers (ADR 0035 Phase 1).
 *
 * Invariants:
 * - Default stopped: never listens until explicitly started by user action.
 * - Focus/tray safety: blur, hidden visibility, pagehide, or session changes
 *   immediately stop listening and cancel any active TTS playback.
 * - Turn/session caps: enforces silence auto-commit, max turn length, idle
 *   auto-stop, max session duration, and max turns per session.
 * - Interruptible TTS: barge-in voice frames or manual cancel stop playback.
 */

export type VadStatus =
  | 'idle'
  | 'listening'
  | 'speech'
  | 'committing'
  | 'speaking'
  | 'stopped'
  | 'error';

export type VadStopReason =
  | 'manual'
  | 'blur'
  | 'hidden'
  | 'pagehide'
  | 'idle_timeout'
  | 'max_session'
  | 'max_turns'
  | 'session_change'
  | 'error';

export type VadCommitReason = 'silence' | 'max_turn_cap';

export interface VadConfig {
  threshold: number;
  silenceMs: number;
  minSpeechMs: number;
  maxTurnDurationMs: number;
  idleAutoStopMs: number;
  maxSessionDurationMs: number;
  maxTurnsPerSession: number;
  bargeInEnabled: boolean;
  bargeInThresholdMultiplier: number;
  bargeInFrames: number;
}

export const DEFAULT_VAD_CONFIG: VadConfig = Object.freeze({
  threshold: 0.035,
  silenceMs: 900,
  minSpeechMs: 180,
  maxTurnDurationMs: 45_000,
  idleAutoStopMs: 90_000,
  maxSessionDurationMs: 15 * 60_000,
  maxTurnsPerSession: 30,
  bargeInEnabled: true,
  bargeInThresholdMultiplier: 1.4,
  bargeInFrames: 2,
});

export interface VadState {
  status: VadStatus;
  micActive: boolean;
  ttsActive: boolean;
  rms: number;
  turnsCommitted: number;
  stopReason: VadStopReason | null;
  sessionStartedAt: number | null;
  lastActivityAt: number | null;
  speechStartedAt: number | null;
  lastSpeechAt: number | null;
  voicedMs: number;
  lastFrameAt: number | null;
  consecutiveBargeInFrames: number;
}

export type VadEvent =
  | { type: 'start'; nowMs: number }
  | { type: 'audio_frame'; rms: number; nowMs: number }
  | { type: 'tick'; nowMs: number }
  | { type: 'commit_done'; nowMs: number }
  | { type: 'tts_start'; nowMs: number }
  | { type: 'tts_end'; nowMs: number }
  | { type: 'barge_in'; nowMs: number }
  | { type: 'stop'; reason: VadStopReason; nowMs: number }
  | { type: 'error'; nowMs: number };

export type VadAction =
  | { type: 'start_recording' }
  | { type: 'discard_utterance' }
  | { type: 'commit_turn'; reason: VadCommitReason }
  | { type: 'cancel_tts'; reason: 'barge_in' | 'manual_barge_in' | 'stop' }
  | { type: 'stop_mic'; reason: VadStopReason };

export interface VadStepResult {
  state: VadState;
  actions: VadAction[];
}

export function computeRmsEnergy(samples: ArrayLike<number>): number {
  const len = samples.length;
  if (len === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < len; i += 1) {
    const sample = Number(samples[i] ?? 0);
    if (Number.isFinite(sample)) sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / len);
}

export function createInitialVadState(): VadState {
  return {
    status: 'idle',
    micActive: false,
    ttsActive: false,
    rms: 0,
    turnsCommitted: 0,
    stopReason: null,
    sessionStartedAt: null,
    lastActivityAt: null,
    speechStartedAt: null,
    lastSpeechAt: null,
    voicedMs: 0,
    lastFrameAt: null,
    consecutiveBargeInFrames: 0,
  };
}

function normalizeConfig(input?: Partial<VadConfig>): VadConfig {
  return {
    threshold: input?.threshold ?? DEFAULT_VAD_CONFIG.threshold,
    silenceMs: input?.silenceMs ?? DEFAULT_VAD_CONFIG.silenceMs,
    minSpeechMs: input?.minSpeechMs ?? DEFAULT_VAD_CONFIG.minSpeechMs,
    maxTurnDurationMs: input?.maxTurnDurationMs ?? DEFAULT_VAD_CONFIG.maxTurnDurationMs,
    idleAutoStopMs: input?.idleAutoStopMs ?? DEFAULT_VAD_CONFIG.idleAutoStopMs,
    maxSessionDurationMs: input?.maxSessionDurationMs ?? DEFAULT_VAD_CONFIG.maxSessionDurationMs,
    maxTurnsPerSession: input?.maxTurnsPerSession ?? DEFAULT_VAD_CONFIG.maxTurnsPerSession,
    bargeInEnabled: input?.bargeInEnabled ?? DEFAULT_VAD_CONFIG.bargeInEnabled,
    bargeInThresholdMultiplier:
      input?.bargeInThresholdMultiplier ?? DEFAULT_VAD_CONFIG.bargeInThresholdMultiplier,
    bargeInFrames: Math.max(1, Math.round(input?.bargeInFrames ?? DEFAULT_VAD_CONFIG.bargeInFrames)),
  };
}

export interface VadStateMachine {
  getState(): VadState;
  updateConfig(next: Partial<VadConfig>): void;
  reset(): VadState;
  step(event: VadEvent): VadStepResult;
}

export function createVadStateMachine(initialConfig?: Partial<VadConfig>): VadStateMachine {
  let config = normalizeConfig(initialConfig);
  let state: VadState = createInitialVadState();

  const stopNow = (reason: VadStopReason, status: VadStatus = 'stopped'): VadStepResult => {
    const actions: VadAction[] = [];
    if (state.ttsActive) {
      actions.push({ type: 'cancel_tts', reason: 'stop' });
    }
    if (state.micActive || state.status === 'listening' || state.status === 'speech' || state.status === 'committing' || state.status === 'speaking') {
      actions.push({ type: 'stop_mic', reason });
    }
    state = {
      ...state,
      status,
      micActive: false,
      ttsActive: false,
      rms: 0,
      stopReason: reason,
      speechStartedAt: null,
      lastSpeechAt: null,
      voicedMs: 0,
      lastFrameAt: null,
      consecutiveBargeInFrames: 0,
    };
    return { state, actions };
  };

  const checkSessionCaps = (nowMs: number): VadStepResult | null => {
    if (!state.micActive && !state.ttsActive) return null;
    if (
      state.sessionStartedAt !== null &&
      nowMs - state.sessionStartedAt >= config.maxSessionDurationMs
    ) {
      return stopNow('max_session');
    }
    if (
      state.status === 'listening' &&
      !state.ttsActive &&
      state.lastActivityAt !== null &&
      nowMs - state.lastActivityAt >= config.idleAutoStopMs
    ) {
      return stopNow('idle_timeout');
    }
    return null;
  };

  const step = (event: VadEvent): VadStepResult => {
    if (event.type === 'start') {
      state = {
        ...createInitialVadState(),
        status: 'listening',
        micActive: true,
        sessionStartedAt: event.nowMs,
        lastActivityAt: event.nowMs,
        lastFrameAt: event.nowMs,
      };
      return { state, actions: [{ type: 'start_recording' }] };
    }

    if (event.type === 'stop') {
      return stopNow(event.reason, 'stopped');
    }

    if (event.type === 'error') {
      return stopNow('error', 'error');
    }

    if (event.type === 'tick') {
      const capped = checkSessionCaps(event.nowMs);
      return capped ?? { state, actions: [] };
    }

    if (event.type === 'tts_start') {
      if (state.status === 'idle' || state.status === 'stopped' || state.status === 'error') {
        state = { ...state, status: 'speaking', ttsActive: true, consecutiveBargeInFrames: 0 };
        return { state, actions: [] };
      }
      state = {
        ...state,
        status: 'speaking',
        ttsActive: true,
        speechStartedAt: null,
        lastSpeechAt: null,
        voicedMs: 0,
        consecutiveBargeInFrames: 0,
        lastActivityAt: event.nowMs,
      };
      return { state, actions: [] };
    }

    if (event.type === 'tts_end') {
      if (!state.ttsActive) return { state, actions: [] };
      if (!state.micActive) {
        state = { ...state, status: 'idle', ttsActive: false, consecutiveBargeInFrames: 0 };
        return { state, actions: [] };
      }
      if (state.turnsCommitted >= config.maxTurnsPerSession) {
        return stopNow('max_turns');
      }
      state = {
        ...state,
        status: 'listening',
        ttsActive: false,
        consecutiveBargeInFrames: 0,
        lastActivityAt: event.nowMs,
      };
      return { state, actions: [{ type: 'start_recording' }] };
    }

    if (event.type === 'barge_in') {
      if (!state.ttsActive) return { state, actions: [] };
      const actions: VadAction[] = [{ type: 'cancel_tts', reason: 'manual_barge_in' }];
      if (state.micActive) {
        state = {
          ...state,
          status: 'listening',
          ttsActive: false,
          consecutiveBargeInFrames: 0,
          lastActivityAt: event.nowMs,
        };
        actions.push({ type: 'start_recording' });
      } else {
        state = { ...state, status: 'idle', ttsActive: false, consecutiveBargeInFrames: 0 };
      }
      return { state, actions };
    }

    if (event.type === 'commit_done') {
      if (state.status !== 'committing') return { state, actions: [] };
      if (!state.micActive) {
        state = { ...state, status: 'stopped' };
        return { state, actions: [] };
      }
      if (state.turnsCommitted >= config.maxTurnsPerSession) {
        return stopNow('max_turns');
      }
      state = {
        ...state,
        status: 'listening',
        speechStartedAt: null,
        lastSpeechAt: null,
        voicedMs: 0,
        lastActivityAt: event.nowMs,
      };
      return { state, actions: [{ type: 'start_recording' }] };
    }

    // audio_frame
    const safeRms = Number.isFinite(event.rms) ? Math.max(0, event.rms) : 0;
    const frameDeltaMs =
      state.lastFrameAt !== null && event.nowMs >= state.lastFrameAt
        ? Math.min(250, event.nowMs - state.lastFrameAt)
        : 0;
    state = { ...state, rms: safeRms, lastFrameAt: event.nowMs };

    if (!state.micActive) {
      return { state, actions: [] };
    }

    const capped = checkSessionCaps(event.nowMs);
    if (capped) return capped;

    if (state.status === 'speaking') {
      const bargeThreshold = config.threshold * config.bargeInThresholdMultiplier;
      if (config.bargeInEnabled && safeRms >= bargeThreshold) {
        const frames = state.consecutiveBargeInFrames + 1;
        if (frames >= config.bargeInFrames) {
          state = {
            ...state,
            status: 'speech',
            ttsActive: false,
            consecutiveBargeInFrames: 0,
            speechStartedAt: event.nowMs,
            lastSpeechAt: event.nowMs,
            voicedMs: frameDeltaMs,
            lastActivityAt: event.nowMs,
          };
          return {
            state,
            actions: [
              { type: 'cancel_tts', reason: 'barge_in' },
              { type: 'start_recording' },
            ],
          };
        }
        state = { ...state, consecutiveBargeInFrames: frames };
      } else {
        state = { ...state, consecutiveBargeInFrames: 0 };
      }
      return { state, actions: [] };
    }

    if (state.status === 'committing') {
      return { state, actions: [] };
    }

    const isVoice = safeRms >= config.threshold;
    if (state.status === 'listening') {
      if (isVoice) {
        state = {
          ...state,
          status: 'speech',
          speechStartedAt: event.nowMs,
          lastSpeechAt: event.nowMs,
          voicedMs: frameDeltaMs,
          lastActivityAt: event.nowMs,
        };
      }
      return { state, actions: [] };
    }

    if (state.status === 'speech') {
      const speechStart = state.speechStartedAt ?? event.nowMs;
      if (isVoice) {
        const nextVoicedMs = state.voicedMs + frameDeltaMs;
        if (event.nowMs - speechStart >= config.maxTurnDurationMs) {
          state = {
            ...state,
            status: 'committing',
            turnsCommitted: state.turnsCommitted + 1,
            speechStartedAt: null,
            lastSpeechAt: null,
            voicedMs: 0,
            lastActivityAt: event.nowMs,
          };
          return {
            state,
            actions: [{ type: 'commit_turn', reason: 'max_turn_cap' }],
          };
        }
        state = {
          ...state,
          lastSpeechAt: event.nowMs,
          voicedMs: nextVoicedMs,
          lastActivityAt: event.nowMs,
        };
        return { state, actions: [] };
      }

      const lastSpeech = state.lastSpeechAt ?? speechStart;
      if (event.nowMs - lastSpeech >= config.silenceMs) {
        const spanMs = Math.max(state.voicedMs, lastSpeech - speechStart);
        if (spanMs >= config.minSpeechMs) {
          state = {
            ...state,
            status: 'committing',
            turnsCommitted: state.turnsCommitted + 1,
            speechStartedAt: null,
            lastSpeechAt: null,
            voicedMs: 0,
            lastActivityAt: event.nowMs,
          };
          return {
            state,
            actions: [{ type: 'commit_turn', reason: 'silence' }],
          };
        }
        // Ignore brief transient clicks/noise below minSpeechMs and discard buffered audio.
        state = {
          ...state,
          status: 'listening',
          speechStartedAt: null,
          lastSpeechAt: null,
          voicedMs: 0,
        };
        return { state, actions: [{ type: 'discard_utterance' }] };
      }
    }

    return { state, actions: [] };
  };

  return {
    getState: () => state,
    updateConfig: (next) => {
      config = normalizeConfig({ ...config, ...next });
    },
    reset: () => {
      state = createInitialVadState();
      return state;
    },
    step,
  };
}

export interface SafetyWindowLike {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface SafetyDocumentLike {
  hidden?: boolean;
  visibilityState?: string;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

/**
 * Attaches fail-closed Quick Window focus/visibility/pagehide listeners so
 * continuous microphone capture never runs silently while blurred or hidden.
 */
export function attachWindowSafetyListeners(
  win: SafetyWindowLike | null | undefined,
  doc: SafetyDocumentLike | null | undefined,
  onUnsafe: (reason: 'blur' | 'hidden' | 'pagehide') => void,
): () => void {
  const handleBlur = () => onUnsafe('blur');
  const handlePageHide = () => onUnsafe('pagehide');
  const handleVisibility = () => {
    if (doc?.hidden === true || doc?.visibilityState === 'hidden') {
      onUnsafe('hidden');
    }
  };

  win?.addEventListener('blur', handleBlur);
  win?.addEventListener('pagehide', handlePageHide);
  doc?.addEventListener('visibilitychange', handleVisibility);

  return () => {
    win?.removeEventListener('blur', handleBlur);
    win?.removeEventListener('pagehide', handlePageHide);
    doc?.removeEventListener('visibilitychange', handleVisibility);
  };
}

export function isDuplexVoiceCaptureSupported(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  const win = window as unknown as {
    AudioContext?: unknown;
    webkitAudioContext?: unknown;
  };
  return (
    typeof navigator.mediaDevices?.getUserMedia === 'function' &&
    typeof MediaRecorder === 'function' &&
    (typeof win.AudioContext === 'function' || typeof win.webkitAudioContext === 'function')
  );
}

export function base64AudioToBlob(audioBase64: string, mimeType: string): Blob {
  const binary = atob(audioBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType || 'audio/mpeg' });
}

export function speakWithBrowserSynthesis(
  text: string,
  options: { language?: string; speed?: number },
  onDone: () => void,
): boolean {
  if (typeof window === 'undefined' || typeof window.speechSynthesis?.speak !== 'function') {
    return false;
  }
  try {
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    if (options.language && options.language !== 'auto') utterance.lang = options.language;
    if (typeof options.speed === 'number' && Number.isFinite(options.speed)) {
      utterance.rate = Math.min(4, Math.max(0.25, options.speed));
    }
    utterance.onend = onDone;
    utterance.onerror = onDone;
    window.speechSynthesis.speak(utterance);
    return true;
  } catch {
    return false;
  }
}

export function cancelBrowserSynthesis(): void {
  if (typeof window === 'undefined' || typeof window.speechSynthesis?.cancel !== 'function') {
    return;
  }
  try {
    window.speechSynthesis.cancel();
  } catch {
    /* ignore cancel errors */
  }
}
