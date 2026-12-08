import { api, ApiError } from './api';
import type { VoicePttErrorCode } from './voicePtt';

export function isMediaRecorderCaptureSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.getUserMedia === 'function' &&
    typeof MediaRecorder === 'function'
  );
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error('Failed to encode audio'));
    reader.readAsDataURL(blob);
  });
}

export function mapMediaCaptureErrorCode(cause: unknown): VoicePttErrorCode {
  if (cause instanceof ApiError) {
    if (cause.status === 409) return 'unsupported';
    return 'network';
  }
  const name = (cause instanceof Error ? cause.name : '').toLowerCase();
  if (name === 'notallowederror' || name === 'permissiondeniederror') return 'permission_denied';
  if (name === 'notfounderror' || name === 'devicesnotfounderror') return 'no_microphone';
  return 'start_failed';
}

export interface MediaVoiceSession {
  stopAndTranscribe: (language?: string) => Promise<string>;
  abort: () => void;
}

export async function beginMediaVoiceCapture(): Promise<MediaVoiceSession> {
  if (!isMediaRecorderCaptureSupported()) {
    throw new Error('MediaRecorder unsupported');
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const mimeType = MediaRecorder.isTypeSupported?.('audio/webm;codecs=opus')
    ? 'audio/webm;codecs=opus'
    : 'audio/webm';
  const recorder = new MediaRecorder(stream, { mimeType });
  const chunks: BlobPart[] = [];
  let aborted = false;

  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) chunks.push(ev.data);
  };

  const stopTracks = () => {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        /* ignore track cleanup errors */
      }
    }
  };

  recorder.start(250);

  return {
    abort: () => {
      aborted = true;
      try {
        if (recorder.state !== 'inactive') recorder.stop();
      } catch {
        /* ignore stop errors */
      }
      stopTracks();
    },

    stopAndTranscribe: async (language?: string): Promise<string> => {
      const recordedBlob = await new Promise<Blob>((resolve) => {
        if (recorder.state === 'inactive') {
          stopTracks();
          resolve(new Blob(chunks, { type: mimeType }));
          return;
        }
        recorder.onstop = () => {
          stopTracks();
          resolve(new Blob(chunks, { type: mimeType }));
        };
        try {
          recorder.stop();
        } catch {
          stopTracks();
          resolve(new Blob(chunks, { type: mimeType }));
        }
      });

      if (aborted || recordedBlob.size === 0) return '';
      const audioBase64 = await blobToBase64(recordedBlob);
      const response = await api.transcribeVoice({
        audioBase64,
        mimeType: recordedBlob.type || 'audio/webm',
        language: language && language !== 'auto' ? language : undefined,
      });
      return response.text;
    },
  };
}
