import type { zhCN } from './locales/zh-CN';

export type MessageKey = keyof typeof zhCN;

/** Every locale catalog must contain exactly the zh-CN keys. */
export type Catalog = Record<MessageKey, string>;

export type Locale = 'zh-CN' | 'en-US';
