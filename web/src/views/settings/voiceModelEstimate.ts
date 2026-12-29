import type { VoiceBackend } from '../../lib/api';

export interface VoiceModelResourceEstimate {
  modelName: string;
  ramEstimate: string | null;
  diskEstimate: string | null;
  kind: 'cloud' | 'browser' | 'local-known' | 'local-unknown';
}

interface WhisperTierSpec {
  id: string;
  pattern: RegExp;
  label: string;
  ram: string;
  disk: string;
}

const WHISPER_TIERS: readonly WhisperTierSpec[] = [
  { id: 'large-v3-turbo', pattern: /large[-_]?v3[-_]?turbo|turbo/i, label: 'whisper-large-v3-turbo', ram: '~1.6 GB', disk: '~1.6 GB' },
  { id: 'large', pattern: /large([-_]?v\d)?/i, label: 'whisper-large', ram: '~3.9 GB', disk: '~3.1 GB' },
  { id: 'medium', pattern: /medium/i, label: 'whisper-medium', ram: '~2.6 GB', disk: '~1.5 GB' },
  { id: 'small', pattern: /small/i, label: 'whisper-small', ram: '~1.0 GB', disk: '~466 MB' },
  { id: 'base', pattern: /\bbase\b|ggml-base/i, label: 'whisper-base', ram: '~390 MB', disk: '~142 MB' },
  { id: 'tiny', pattern: /\btiny\b|ggml-tiny/i, label: 'whisper-tiny', ram: '~270 MB', disk: '~75 MB' },
];

function basenameOf(raw: string): string {
  const normalized = raw.replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized.split('/').filter(Boolean).at(-1) ?? normalized;
}

export function estimateVoiceModelResources(input: {
  backend: VoiceBackend;
  apiModel?: string;
  localModelPath?: string;
}): VoiceModelResourceEstimate {
  if (input.backend === 'api') {
    const modelName = input.apiModel?.trim() || 'whisper-1';
    return {
      modelName,
      ramEstimate: null,
      diskEstimate: null,
      kind: 'cloud',
    };
  }
  if (input.backend === 'browser') {
    return {
      modelName: 'Web Speech API',
      ramEstimate: null,
      diskEstimate: null,
      kind: 'browser',
    };
  }
  const rawPath = input.localModelPath?.trim() ?? '';
  const modelName = rawPath ? basenameOf(rawPath) : 'ggml-base.bin (default)';
  const matched = WHISPER_TIERS.find((tier) => tier.pattern.test(rawPath || modelName));
  if (matched) {
    return {
      modelName: rawPath ? modelName : matched.label,
      ramEstimate: matched.ram,
      diskEstimate: matched.disk,
      kind: 'local-known',
    };
  }
  return {
    modelName,
    ramEstimate: null,
    diskEstimate: null,
    kind: 'local-unknown',
  };
}
