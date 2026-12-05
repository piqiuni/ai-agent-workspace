import { registerCatalogMessages } from './store';
import { account as zhAccount } from './locales/zh-CN/account';
import { account as enAccount } from './locales/en-US/account';

registerCatalogMessages('zh-CN', zhAccount);
registerCatalogMessages('en-US', enAccount);
