import { registerCatalogMessages } from './store';
export const agentEn = {
  'pm.agent.title': 'Agent proposals', 'pm.agent.input': 'Proposal',
  'pm.agent.preview': 'Preview', 'pm.agent.confirm': 'Confirm changes',
  'pm.agent.cancel': 'Cancel', 'pm.agent.query': 'Project context',
  'pm.agent.expiry': 'Expires', 'pm.agent.host': 'Execution host',
  'pm.agent.conflicts': 'File conflicts', 'pm.agent.unknown': 'Outcome unknown. This proposal cannot be replayed.',
  'pm.agent.error': 'Operation failed. Create a fresh preview.',
  'pm.agent.completed': 'Completed', 'pm.agent.storage': 'Browser storage unavailable.',
  'pm.agent.document': 'Document proposal requires editor confirmation',
} as const;
export const agentZh = {
  'pm.agent.title': 'Agent 提案', 'pm.agent.input': '提案',
  'pm.agent.preview': '预览', 'pm.agent.confirm': '确认变更',
  'pm.agent.cancel': '取消', 'pm.agent.query': '项目上下文',
  'pm.agent.expiry': '有效期至', 'pm.agent.host': '执行主机',
  'pm.agent.conflicts': '文件冲突', 'pm.agent.unknown': '结果未知，此提案不可重放。',
  'pm.agent.error': '操作失败，请重新预览。',
  'pm.agent.completed': '已完成', 'pm.agent.storage': '浏览器存储不可用。',
  'pm.agent.document': '文档提案需要在编辑器中确认',
} as const;
const checkedEnglish: Record<keyof typeof agentZh, string> = agentEn;
registerCatalogMessages('en-US', checkedEnglish);
registerCatalogMessages('zh-CN', agentZh);
