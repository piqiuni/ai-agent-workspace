/**
 * Push-to-Talk (WP13.4) pure state machine and Web Speech API adapter.
 *
 * Design invariants:
 * - Never always-listening: starts in `idle` and listens only while held.
 * - Draft-only: committed text is handed to `onCommitDraft` and NEVER auto-sent.
 * - Interruptible: `abort()` immediately cancels capture and discards partial text.
 * - Graceful degradation: missing API or denied permissions surface structured state
 *   (`unsupported` / `permission_denied` / `error`) with zero uncaught exceptions.
 */

export type VoicePttStatus =
  | 'idle'
  | 'listening'
  | 'processing'
  | 'unsupported'
  | 'permission_denied'
  | 'error';

export type VoicePttErrorCode =
  | 'unsupported'
  | 'permission_denied'
  | 'no_microphone'
  | 'no_speech'
  | 'network'
  | 'start_failed'
  | 'unknown';

export interface VoicePttState {
  status: VoicePttStatus;
  supported: boolean;
  interimTranscript: string;
  finalTranscript: string;
  errorCode: VoicePttErrorCode | null;
  errorDetail: string | null;
  cancelled: boolean;
}

export type VoicePttEvent =
  | { type: 'start' }
  | { type: 'result'; finalTranscript: string; interimTranscript: string }
  | { type: 'stop' }
  | { type: 'end' }
  | { type: 'abort' }
  | { type: 'error'; errorCode: VoicePttErrorCode; errorDetail?: string | null }
  | { type: 'reset_error' };

export interface SpeechRecognitionAlternativeLike {
  readonly transcript?: string;
}

export interface SpeechRecognitionResultLike {
  readonly isFinal?: boolean;
  readonly length: number;
  [index: number]: SpeechRecognitionAlternativeLike | undefined;
}

export interface SpeechRecognitionResultListLike {
  readonly length: number;
  [index: number]: SpeechRecognitionResultLike | undefined;
}

export interface SpeechRecognitionEventLike {
  readonly results?: SpeechRecognitionResultListLike;
}

export interface SpeechRecognitionErrorEventLike {
  readonly error?: string;
  readonly message?: string;
}

export interface SpeechRecognitionInstance {
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  lang: string;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

export type SpeechRecognitionConstructor = new () => SpeechRecognitionInstance;

export interface SpeechRecognitionHost {
  SpeechRecognition?: SpeechRecognitionConstructor;
  webkitSpeechRecognition?: SpeechRecognitionConstructor;
}

export interface VoicePttControllerOptions {
  lang?: string;
  target?: SpeechRecognitionHost | null;
  onStateChange?: (state: VoicePttState) => void;
  /** Receives recognized text for insertion into the Composer draft (never auto-sends). */
  onCommitDraft?: (transcript: string) => void;
}

export interface VoicePttController {
  getState(): VoicePttState;
  isSupported(): boolean;
  setLang(lang: string): void;
  start(): boolean;
  stop(): void;
  abort(): void;
  resetError(): void;
  dispose(): void;
}

function defaultHost(): SpeechRecognitionHost | null {
  if (typeof window !== 'undefined') {
    return window as unknown as SpeechRecognitionHost;
  }
  if (typeof globalThis !== 'undefined') {
    return globalThis as unknown as SpeechRecognitionHost;
  }
  return null;
}

export function detectSpeechRecognition(
  target?: SpeechRecognitionHost | null,
): SpeechRecognitionConstructor | null {
  const host = target === undefined ? defaultHost() : target;
  if (!host) return null;
  const candidate = host.SpeechRecognition ?? host.webkitSpeechRecognition;
  return typeof candidate === 'function' ? candidate : null;
}

export function isVoicePttSupported(target?: SpeechRecognitionHost | null): boolean {
  return detectSpeechRecognition(target) !== null;
}

export function createInitialVoicePttState(supported = true): VoicePttState {
  return {
    status: 'idle',
    supported,
    interimTranscript: '',
    finalTranscript: '',
    errorCode: null,
    errorDetail: null,
    cancelled: false,
  };
}

export function mapSpeechErrorCode(rawError?: string | null): {
  status: 'permission_denied' | 'error';
  errorCode: VoicePttErrorCode;
} {
  const normalized = (rawError ?? '').trim().toLowerCase();
  if (
    normalized === 'not-allowed' ||
    normalized === 'service-not-allowed' ||
    normalized === 'notallowederror' ||
    normalized === 'permission_denied'
  ) {
    return { status: 'permission_denied', errorCode: 'permission_denied' };
  }
  if (normalized === 'audio-capture') {
    return { status: 'error', errorCode: 'no_microphone' };
  }
  if (normalized === 'no-speech') {
    return { status: 'error', errorCode: 'no_speech' };
  }
  if (normalized === 'network') {
    return { status: 'error', errorCode: 'network' };
  }
  return { status: 'error', errorCode: 'unknown' };
}

export function extractTranscripts(event: SpeechRecognitionEventLike): {
  finalTranscript: string;
  interimTranscript: string;
} {
  const results = event.results;
  if (!results || typeof results.length !== 'number') {
    return { finalTranscript: '', interimTranscript: '' };
  }
  const finalParts: string[] = [];
  const interimParts: string[] = [];
  for (let index = 0; index < results.length; index += 1) {
    const result = results[index];
    if (!result || result.length === 0) continue;
    const text = (result[0]?.transcript ?? '').trim();
    if (!text) continue;
    if (result.isFinal) finalParts.push(text);
    else interimParts.push(text);
  }
  return {
    finalTranscript: joinSpokenSegments(finalParts),
    interimTranscript: joinSpokenSegments(interimParts),
  };
}

function joinSpokenSegments(parts: string[]): string {
  let combined = '';
  for (const raw of parts) {
    const piece = raw.trim();
    if (!piece) continue;
    combined = mergeVoiceTranscriptIntoDraft(combined, piece);
  }
  return combined;
}

const CJK_BOUNDARY = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const LEADING_PUNCTUATION = /^[,.;:!?，。；：！？、)}\]》」』]/;

/**
 * Merges a recognized voice transcript into an existing Composer draft without
 * overwriting prior text and without ever triggering send.
 */
export function mergeVoiceTranscriptIntoDraft(
  currentDraft: string,
  spokenText: string,
): string {
  const clean = spokenText.trim();
  if (!clean) return currentDraft;
  if (!currentDraft) return clean;
  if (/\s$/.test(currentDraft) || LEADING_PUNCTUATION.test(clean)) {
    return `${currentDraft}${clean}`;
  }
  const lastChar = currentDraft.slice(-1);
  const firstChar = clean.slice(0, 1);
  if (CJK_BOUNDARY.test(lastChar) && CJK_BOUNDARY.test(firstChar)) {
    return `${currentDraft}${clean}`;
  }
  return `${currentDraft} ${clean}`;
}

export function combineVoicePreview(state: Pick<VoicePttState, 'finalTranscript' | 'interimTranscript'>): string {
  return mergeVoiceTranscriptIntoDraft(state.finalTranscript, state.interimTranscript);
}

export function reduceVoicePttState(
  state: VoicePttState,
  event: VoicePttEvent,
): VoicePttState {
  switch (event.type) {
    case 'start': {
      if (!state.supported) {
        return {
          ...state,
          status: 'unsupported',
          interimTranscript: '',
          finalTranscript: '',
          errorCode: 'unsupported',
          errorDetail: null,
          cancelled: false,
        };
      }
      if (state.status === 'listening' || state.status === 'processing') {
        return state;
      }
      return {
        ...state,
        status: 'listening',
        interimTranscript: '',
        finalTranscript: '',
        errorCode: null,
        errorDetail: null,
        cancelled: false,
      };
    }

    case 'result': {
      if (state.cancelled || (state.status !== 'listening' && state.status !== 'processing')) {
        return state;
      }
      return {
        ...state,
        finalTranscript: event.finalTranscript,
        interimTranscript: event.interimTranscript,
      };
    }

    case 'stop': {
      if (state.status !== 'listening') return state;
      return {
        ...state,
        status: 'processing',
      };
    }

    case 'abort': {
      return {
        ...state,
        status: 'idle',
        interimTranscript: '',
        finalTranscript: '',
        errorCode: null,
        errorDetail: null,
        cancelled: true,
      };
    }

    case 'error': {
      const nextStatus: VoicePttStatus =
        event.errorCode === 'unsupported'
          ? 'unsupported'
          : event.errorCode === 'permission_denied'
            ? 'permission_denied'
            : 'error';
      return {
        ...state,
        status: nextStatus,
        interimTranscript: '',
        finalTranscript: '',
        errorCode: event.errorCode,
        errorDetail: event.errorDetail ?? null,
        cancelled: false,
      };
    }

    case 'end': {
      if (
        state.status === 'unsupported' ||
        state.status === 'permission_denied' ||
        state.status === 'error'
      ) {
        return {
          ...state,
          interimTranscript: '',
          finalTranscript: '',
        };
      }
      return {
        ...state,
        status: 'idle',
        interimTranscript: '',
        finalTranscript: '',
        cancelled: false,
      };
    }

    case 'reset_error': {
      if (
        state.status === 'error' ||
        state.status === 'permission_denied' ||
        state.status === 'unsupported'
      ) {
        return {
          ...state,
          status: 'idle',
          errorCode: null,
          errorDetail: null,
          cancelled: false,
        };
      }
      return state;
    }
  }
}

export function createVoicePttController(
  options: VoicePttControllerOptions = {},
): VoicePttController {
  const ctor = detectSpeechRecognition(options.target);
  let lang = options.lang ?? 'zh-CN';
  let state = createInitialVoicePttState(ctor !== null);
  let activeRecognition: SpeechRecognitionInstance | null = null;
  let activeRunId = 0;
  let committedForRun = false;

  const emit = (next: VoicePttState) => {
    if (next === state) return;
    state = next;
    try {
      options.onStateChange?.(state);
    } catch {
      /* state listener failures must never crash voice teardown */
    }
  };

  const dispatch = (event: VoicePttEvent) => {
    emit(reduceVoicePttState(state, event));
  };

  const detachRecognition = (instance: SpeechRecognitionInstance | null) => {
    if (!instance) return;
    try {
      instance.onresult = null;
      instance.onerror = null;
      instance.onend = null;
    } catch {
      /* ignore teardown errors */
    }
  };

  const commitDraftIfPending = (runId: number) => {
    if (runId !== activeRunId || committedForRun || state.cancelled) return;
    const text = combineVoicePreview(state).trim();
    committedForRun = true;
    if (!text) return;
    try {
      options.onCommitDraft?.(text);
    } catch {
      /* draft callback failures must never leave capture stuck */
    }
  };

  return {
    getState: () => state,
    isSupported: () => ctor !== null,
    setLang(nextLang: string) {
      lang = nextLang;
    },
    start(): boolean {
      if (!ctor) {
        dispatch({ type: 'start' });
        return false;
      }
      if (state.status === 'listening' || state.status === 'processing') {
        return true;
      }

      const runId = ++activeRunId;
      committedForRun = false;

      let recognition: SpeechRecognitionInstance;
      try {
        recognition = new ctor();
        recognition.continuous = true;
        recognition.interimResults = true;
        recognition.maxAlternatives = 1;
        recognition.lang = lang;
      } catch (cause) {
        dispatch({
          type: 'error',
          errorCode: 'start_failed',
          errorDetail: cause instanceof Error ? cause.message : null,
        });
        return false;
      }

      activeRecognition = recognition;
      dispatch({ type: 'start' });

      recognition.onresult = (event) => {
        if (runId !== activeRunId || state.cancelled) return;
        const { finalTranscript, interimTranscript } = extractTranscripts(event);
        dispatch({ type: 'result', finalTranscript, interimTranscript });
      };

      recognition.onerror = (event) => {
        if (runId !== activeRunId) return;
        if (state.cancelled || event.error === 'aborted') {
          activeRecognition = null;
          detachRecognition(recognition);
          dispatch({ type: 'abort' });
          return;
        }
        const mapped = mapSpeechErrorCode(event.error);
        activeRecognition = null;
        detachRecognition(recognition);
        dispatch({
          type: 'error',
          errorCode: mapped.errorCode,
          errorDetail: event.message ?? event.error ?? null,
        });
      };

      recognition.onend = () => {
        if (runId !== activeRunId) return;
        activeRecognition = null;
        detachRecognition(recognition);
        if (state.status === 'listening' || state.status === 'processing') {
          commitDraftIfPending(runId);
        }
        dispatch({ type: 'end' });
      };

      try {
        recognition.start();
        return true;
      } catch (cause) {
        activeRecognition = null;
        detachRecognition(recognition);
        const errorName = cause instanceof Error ? cause.name : '';
        const mapped =
          errorName.toLowerCase() === 'notallowederror'
            ? { errorCode: 'permission_denied' as const }
            : { errorCode: 'start_failed' as const };
        dispatch({
          type: 'error',
          errorCode: mapped.errorCode,
          errorDetail: cause instanceof Error ? cause.message : null,
        });
        return false;
      }
    },

    stop(): void {
      if (state.status !== 'listening') return;
      const runId = activeRunId;
      const recognition = activeRecognition;
      dispatch({ type: 'stop' });
      if (!recognition) {
        commitDraftIfPending(runId);
        dispatch({ type: 'end' });
        return;
      }
      try {
        recognition.stop();
      } catch {
        activeRecognition = null;
        detachRecognition(recognition);
        commitDraftIfPending(runId);
        dispatch({ type: 'end' });
      }
    },

    abort(): void {
      activeRunId += 1;
      committedForRun = true;
      const recognition = activeRecognition;
      activeRecognition = null;
      detachRecognition(recognition);
      dispatch({ type: 'abort' });
      if (!recognition) return;
      try {
        recognition.abort();
      } catch {
        /* ignore abort errors from closed engine */
      }
    },

    resetError(): void {
      dispatch({ type: 'reset_error' });
    },

    dispose(): void {
      activeRunId += 1;
      committedForRun = true;
      const recognition = activeRecognition;
      activeRecognition = null;
      detachRecognition(recognition);
      if (recognition) {
        try {
          recognition.abort();
        } catch {
          /* ignore dispose abort errors */
        }
      }
      state = createInitialVoicePttState(ctor !== null);
    },
  };
}
