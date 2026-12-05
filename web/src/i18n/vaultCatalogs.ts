import { registerCatalogMessages } from './store';
import { vault as zhVault } from './locales/zh-CN/vault';
import { vault as enVault } from './locales/en-US/vault';

registerCatalogMessages('zh-CN', zhVault);
registerCatalogMessages('en-US', enVault);
