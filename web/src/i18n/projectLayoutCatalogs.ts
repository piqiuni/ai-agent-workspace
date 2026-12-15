import { registerCatalogMessages } from './store';

export const projectLayouts = {
  'pm.layout.title': '工作布局', 'pm.layout.primary': '左侧面板', 'pm.layout.secondary': '右侧面板',
  'pm.layout.empty': '选择内容', 'pm.layout.unavailable': '内容已失效或无权访问',
  'pm.layout.close': '关闭面板', 'pm.layout.focus': '聚焦面板', 'pm.layout.ratio': '面板比例',
  'pm.layout.task': '任务', 'pm.layout.doc': 'Markdown', 'pm.layout.session': 'Agent 会话',
  'pm.layout.diff': 'Diff', 'pm.layout.open': '打开', 'pm.layout.storage': '无法保存布局',
};
registerCatalogMessages('zh-CN', projectLayouts);
registerCatalogMessages('en-US', {
  'pm.layout.title': 'Work layout', 'pm.layout.primary': 'Left pane', 'pm.layout.secondary': 'Right pane',
  'pm.layout.empty': 'Select content', 'pm.layout.unavailable': 'Content unavailable or access denied',
  'pm.layout.close': 'Close pane', 'pm.layout.focus': 'Focus pane', 'pm.layout.ratio': 'Pane ratio',
  'pm.layout.task': 'Task', 'pm.layout.doc': 'Markdown', 'pm.layout.session': 'Agent session',
  'pm.layout.diff': 'Diff', 'pm.layout.open': 'Open', 'pm.layout.storage': 'Unable to save layout',
});
