import { registerCatalogMessages } from './store';
import { quickWindow as zhQuickWindow } from './locales/zh-CN/quickWindow';
import { quickWindow as enQuickWindow } from './locales/en-US/quickWindow';
import { settingsExtras as zhSettingsExtras } from './locales/zh-CN/settingsExtras';
import { settingsExtras as enSettingsExtras } from './locales/en-US/settingsExtras';

registerCatalogMessages('zh-CN', zhQuickWindow);
registerCatalogMessages('en-US', enQuickWindow);
registerCatalogMessages('zh-CN', zhSettingsExtras);
registerCatalogMessages('en-US', enSettingsExtras);
