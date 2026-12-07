export type ServicePresetI18nKey =
  | 'dialog.services.preset.3000'
  | 'dialog.services.preset.5173'
  | 'dialog.services.preset.8080'
  | 'dialog.services.preset.9090'
  | 'dialog.services.preset.8888'
  | 'dialog.services.preset.6006'
  | 'dialog.services.preset.7860';

export interface ServicePortPreset {
  port: number;
  defaultLabel: string;
  i18nKey: ServicePresetI18nKey;
}

export const COMMON_SERVICE_PORT_PRESETS: readonly ServicePortPreset[] = [
  { port: 3000, defaultLabel: '网页开发', i18nKey: 'dialog.services.preset.3000' },
  { port: 5173, defaultLabel: 'Vite 前端', i18nKey: 'dialog.services.preset.5173' },
  { port: 8080, defaultLabel: 'Web / API', i18nKey: 'dialog.services.preset.8080' },
  { port: 9090, defaultLabel: '控制台 / Prometheus', i18nKey: 'dialog.services.preset.9090' },
  { port: 8888, defaultLabel: 'Jupyter', i18nKey: 'dialog.services.preset.8888' },
  { port: 6006, defaultLabel: 'TensorBoard', i18nKey: 'dialog.services.preset.6006' },
  { port: 7860, defaultLabel: 'WebUI / Gradio', i18nKey: 'dialog.services.preset.7860' },
] as const;
