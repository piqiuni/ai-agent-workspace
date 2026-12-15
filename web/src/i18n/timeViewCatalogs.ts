import { registerCatalogMessages } from './store';

registerCatalogMessages('en-US', {
  'pm.tasks.timeline': 'Timeline', 'pm.tasks.calendar': 'Calendar', 'pm.tasks.dependencies': 'Dependencies',
  'pm.time.week': 'Week', 'pm.time.month': 'Month', 'pm.time.previous': 'Previous period', 'pm.time.next': 'Next period',
  'pm.time.anchor': 'Date', 'pm.time.zone': 'View time zone', 'pm.time.unplanned': 'Unplanned',
  'pm.time.cycle': 'Cycle', 'pm.time.blocked': 'Blocked', 'pm.time.unknown': 'Unresolved dependencies',
  'pm.time.empty': 'No tasks in this period', 'pm.time.all': 'All filtered tasks',
});
export const timeViews = {
  'pm.tasks.timeline': '时间线', 'pm.tasks.calendar': '日历', 'pm.tasks.dependencies': '依赖',
  'pm.time.week': '周', 'pm.time.month': '月', 'pm.time.previous': '上一时段', 'pm.time.next': '下一时段',
  'pm.time.anchor': '日期', 'pm.time.zone': '视图时区', 'pm.time.unplanned': '未排期',
  'pm.time.cycle': '循环依赖', 'pm.time.blocked': '受阻', 'pm.time.unknown': '未解析依赖',
  'pm.time.empty': '此时段无任务', 'pm.time.all': '全部筛选任务',
};
registerCatalogMessages('zh-CN', timeViews);
