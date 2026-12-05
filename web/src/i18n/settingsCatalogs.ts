import { registerCatalogMessages } from './store';
import { settings as zhSettings } from './locales/zh-CN/settings';
import { settings as enSettings } from './locales/en-US/settings';
import { mcpSkills as zhMcpSkills } from './locales/zh-CN/mcpSkills';
import { mcpSkills as enMcpSkills } from './locales/en-US/mcpSkills';

registerCatalogMessages('zh-CN', zhSettings);
registerCatalogMessages('en-US', enSettings);
registerCatalogMessages('zh-CN', zhMcpSkills);
registerCatalogMessages('en-US', enMcpSkills);
