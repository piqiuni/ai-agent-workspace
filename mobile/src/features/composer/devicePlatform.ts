import type { ComposerPlatformAdapter } from './types';

/**
 * Real-mode device boundary. Text send, interrupt, and server-mediated image
 * upload work through the Gateway protocol; native picker/share/microphone
 * modules remain #418/#419 device acceptance work.
 */
export function createDeviceComposerPlatform(): ComposerPlatformAdapter {
  return {
    async pickAttachments() {
      throw new Error('native_attachment_picker_unavailable');
    },
    async receiveSharedAttachments() {
      throw new Error('native_share_intake_unavailable');
    },
    async shareAttachment() {
      return 'unsupported';
    },
    async startVoiceRecording() {
      throw new Error('native_voice_recorder_unavailable');
    },
  };
}
