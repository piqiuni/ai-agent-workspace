import { registerCatalogMessages } from './store';
import { dialogs as zhDialogs } from './locales/zh-CN/dialogs';
import { dialogs as enDialogs } from './locales/en-US/dialogs';
import { dialogsSecondary as zhDialogsSecondary } from './locales/zh-CN/dialogsSecondary';
import { dialogsSecondary as enDialogsSecondary } from './locales/en-US/dialogsSecondary';

// Dialog copy stays out of the initial graph. Every lazy dialog entry imports
// this module, so translation is registered before that chunk renders.
registerCatalogMessages('zh-CN', { ...zhDialogs, ...zhDialogsSecondary });
registerCatalogMessages('en-US', { ...enDialogs, ...enDialogsSecondary });
