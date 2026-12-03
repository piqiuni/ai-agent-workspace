import { registerCatalogMessages } from './store';
import { dialogs as zhDialogs } from './locales/zh-CN/dialogs';
import { dialogs as enDialogs } from './locales/en-US/dialogs';

// Dialog copy stays out of the initial graph. Every lazy dialog entry imports
// this module, so translation is registered before that chunk renders.
registerCatalogMessages('zh-CN', zhDialogs);
registerCatalogMessages('en-US', enDialogs);
