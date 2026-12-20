import { english, type AppCopy } from './locales/english';
import { chinese } from './locales/chinese';

export type { AppCopy } from './locales/english';

export type AppLocale = 'en' | 'zh';

export function detectLocale(localeHint?: string): AppLocale {
  const locale = localeHint ?? Intl.DateTimeFormat().resolvedOptions().locale;
  return locale.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

export function copyFor(locale: AppLocale): AppCopy {
  return locale === 'zh' ? chinese : english;
}
