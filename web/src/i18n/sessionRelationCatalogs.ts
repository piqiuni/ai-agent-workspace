import { registerCatalogMessages } from './store';
import { sessionRelations as enSessionRelations } from './locales/en-US/sessionRelations';
import { sessionRelations as zhSessionRelations } from './locales/zh-CN/sessionRelations';

// Imported by the lazy relation inspector before it renders.
registerCatalogMessages('zh-CN', zhSessionRelations);
registerCatalogMessages('en-US', enSessionRelations);
