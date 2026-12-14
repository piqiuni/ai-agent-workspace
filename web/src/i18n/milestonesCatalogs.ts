import { registerCatalogMessages } from './store';
import { milestones as zh } from './locales/zh-CN/milestones';
import { milestones as en } from './locales/en-US/milestones';

registerCatalogMessages('zh-CN', zh);
registerCatalogMessages('en-US', en);
