import type {
  ComposerAttachmentKind,
  ComposerPlatformAdapter,
  ComposerVoiceRecordingHandle,
  PickedComposerAttachment,
} from './types';

function fixtureAttachment(
  kind: ComposerAttachmentKind,
  sequence: number,
  prefix: string,
): PickedComposerAttachment {
  return Object.freeze(
    kind === 'image'
      ? {
          sourceToken: `${prefix}-${sequence}`,
          name: `mobile-photo-${sequence}.png`,
          kind,
          mimeType: 'image/png',
          sizeBytes: 184_320,
        }
      : {
          sourceToken: `${prefix}-${sequence}`,
          name: `session-note-${sequence}.txt`,
          kind,
          mimeType: 'text/plain',
          sizeBytes: 8_192,
        },
  );
}

export function createFixtureComposerPlatform(): ComposerPlatformAdapter {
  let pickCount = 0;
  let sharedCount = 0;
  let recordingCount = 0;

  return {
    async pickAttachments({ kinds }) {
      if (kinds.length === 0) return [];
      pickCount += 1;
      const kind = kinds.includes('image') ? 'image' : kinds[0]!;
      return [fixtureAttachment(kind, pickCount, 'fixture-pick')];
    },
    async receiveSharedAttachments({ kinds }) {
      if (kinds.length === 0) return [];
      sharedCount += 1;
      const kind = kinds.includes('file') ? 'file' : kinds[0]!;
      return [fixtureAttachment(kind, sharedCount, 'fixture-shared')];
    },
    async shareAttachment() {
      return 'shared';
    },
    async startVoiceRecording({ maxDurationMs }) {
      recordingCount += 1;
      const token = `fixture-audio-${recordingCount}`;
      let canceled = false;
      const handle: ComposerVoiceRecordingHandle = {
        async stop() {
          if (canceled) {
            const error = new Error('recording_canceled');
            error.name = 'AbortError';
            throw error;
          }
          return Object.freeze({
            audioToken: token,
            durationMs: Math.min(2_400, maxDurationMs),
            sizeBytes: 48_000,
          });
        },
        cancel() {
          canceled = true;
        },
      };
      return handle;
    },
  };
}
