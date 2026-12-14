import { registerCatalogMessages } from './store';
import { reviews as en } from './locales/en-US/reviews';
import { reviews as zh } from './locales/zh-CN/reviews';
registerCatalogMessages('en-US', en);
registerCatalogMessages('zh-CN', zh);
