import { registerCatalogMessages } from './store';
import { settings as zhSettings } from './locales/zh-CN/settings';
import { settings as enSettings } from './locales/en-US/settings';

registerCatalogMessages('zh-CN', zhSettings);
registerCatalogMessages('en-US', enSettings);
