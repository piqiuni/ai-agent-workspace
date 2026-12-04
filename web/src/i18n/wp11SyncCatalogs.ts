import { registerCatalogMessages } from './store';
import { wp11Sync as zhWp11Sync } from './locales/zh-CN/wp11Sync';
import { wp11Sync as enWp11Sync } from './locales/en-US/wp11Sync';

registerCatalogMessages('zh-CN', zhWp11Sync);
registerCatalogMessages('en-US', enWp11Sync);
