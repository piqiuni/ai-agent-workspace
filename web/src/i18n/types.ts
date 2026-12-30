import type { zhCN } from './locales/zh-CN';

export type MessageKey = keyof typeof zhCN
  | keyof typeof import('./projectLayoutCatalogs').projectLayouts
  | keyof typeof import('./automationCatalogs').automationZh
  | keyof typeof import('./automationBridgeCatalogs').automationBridgeZh
  | keyof typeof import('./recapCatalogs').recapZh
  | keyof typeof import('./aggregateMentionCatalogs').aggregateMentionZh
  | keyof typeof import('./recapMirrorCatalogs').recapMirrorZh
  | keyof typeof import('./projectContextCatalogs').contextZh
  | keyof typeof import('./locales/zh-CN/projectExtensions').projectExtensions
  | keyof typeof import('./timeViewCatalogs').timeViews
  | keyof typeof import('./agentCatalogs').agentZh
  | keyof typeof import('./providerDiscoveryCatalogs').providerDiscoveryZh
  | keyof typeof import('./locales/zh-CN/milestones').milestones
  | keyof typeof import('./namingCatalogs').namingZh
  | keyof typeof import('./uxOverhaulCatalogs').uxOverhaulZh;

/** Every locale catalog must contain exactly the zh-CN keys. */
export type Catalog = Record<keyof typeof zhCN, string>
  & Partial<Record<keyof typeof import('./projectLayoutCatalogs').projectLayouts, string>>
  & Partial<Record<keyof typeof import('./automationCatalogs').automationZh, string>>
  & Partial<Record<keyof typeof import('./automationBridgeCatalogs').automationBridgeZh, string>>
  & Partial<Record<keyof typeof import('./recapCatalogs').recapZh, string>>
  & Partial<Record<keyof typeof import('./aggregateMentionCatalogs').aggregateMentionZh, string>>
  & Partial<Record<keyof typeof import('./recapMirrorCatalogs').recapMirrorZh, string>>
  & Partial<Record<keyof typeof import('./projectContextCatalogs').contextZh, string>>
  & Partial<Record<keyof typeof import('./locales/zh-CN/projectExtensions').projectExtensions, string>>
  & Partial<Record<keyof typeof import('./timeViewCatalogs').timeViews, string>>
  & Partial<Record<keyof typeof import('./agentCatalogs').agentZh, string>>
  & Partial<Record<keyof typeof import('./providerDiscoveryCatalogs').providerDiscoveryZh, string>>
  & Partial<Record<keyof typeof import('./locales/zh-CN/milestones').milestones, string>>
  & Partial<Record<keyof typeof import('./namingCatalogs').namingZh, string>>
  & Partial<Record<keyof typeof import('./uxOverhaulCatalogs').uxOverhaulZh, string>>;

export type Locale = 'zh-CN' | 'en-US';
