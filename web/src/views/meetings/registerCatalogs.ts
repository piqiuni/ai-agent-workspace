import { registerCatalogMessages } from '../../i18n/store';
import { meetings as zhMeetings } from '../../i18n/locales/zh-CN/meetings';
import { meetings as enMeetings } from '../../i18n/locales/en-US/meetings';

registerCatalogMessages('zh-CN', zhMeetings);
registerCatalogMessages('en-US', enMeetings);
