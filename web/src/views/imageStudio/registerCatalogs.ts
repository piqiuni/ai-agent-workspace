import { registerCatalogMessages } from '../../i18n/store';
import { imageStudio as zhImageStudio } from '../../i18n/locales/zh-CN/imageStudio';
import { imageStudio as enImageStudio } from '../../i18n/locales/en-US/imageStudio';

registerCatalogMessages('zh-CN', zhImageStudio);
registerCatalogMessages('en-US', enImageStudio);
