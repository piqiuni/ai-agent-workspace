import { registerCatalogMessages } from './store';
import { projectExtensions as en } from './locales/en-US/projectExtensions';
import { projectExtensions as zh } from './locales/zh-CN/projectExtensions';
registerCatalogMessages('en-US', en);
registerCatalogMessages('zh-CN', zh);
