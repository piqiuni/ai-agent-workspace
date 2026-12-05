import { registerCatalogMessages } from './store';
import { usage as enUsage } from './locales/en-US/usage';
import { usage as zhUsage } from './locales/zh-CN/usage';

// Imported by the lazy usage analytics domain and session inspector before render.
registerCatalogMessages('zh-CN', zhUsage);
registerCatalogMessages('en-US', enUsage);
