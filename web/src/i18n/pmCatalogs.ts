import { registerCatalogMessages } from './store';
import { pm as zhPm } from './locales/zh-CN/pm';
import { pm as enPm } from './locales/en-US/pm';
import { shell as zhShell } from './locales/zh-CN/shell';
import { shell as enShell } from './locales/en-US/shell';

registerCatalogMessages('zh-CN', zhPm);
registerCatalogMessages('en-US', enPm);
registerCatalogMessages('zh-CN', zhShell);
registerCatalogMessages('en-US', enShell);
