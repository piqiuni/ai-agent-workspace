import { registerCatalogMessages, useT } from './store';

export const recapScheduleZh = {
  'recap.schedule.title': '每日自动定时复盘',
  'recap.schedule.statusEnabled': '已启用',
  'recap.schedule.statusPaused': '已暂停',
  'recap.schedule.enableToggle': '启用每日自动定时复盘',
  'recap.schedule.cadenceLabel': '执行频率',
  'recap.schedule.cadenceDaily': '每天',
  'recap.schedule.cadenceWeekdays': '工作日（周一至周五）',
  'recap.schedule.hourLabel': '触发小时（0–23）',
  'recap.schedule.minuteLabel': '触发分钟（0–59）',
  'recap.schedule.timeZoneLabel': '调度 IANA 时区',
  'recap.schedule.timeZonePlaceholder': 'Asia/Shanghai',
  'recap.schedule.catchUpToggle': '开机自动补跑漏跑周期（安全合并、不重复）',
  'recap.schedule.catchUpHint': '电脑休眠错过触发点后，唤醒时最多回溯 7 天，并为每个漏跑日期仅补跑一次。',
  'recap.schedule.nextRunLabel': '下次预计触发时间',
  'recap.schedule.nextRunPaused': '定时复盘已暂停',
  'recap.schedule.lastRunMeta': '上次执行：{period} · {status}',
  'recap.schedule.runStatusRunning': '运行中',
  'recap.schedule.runStatusSucceeded': '已完成',
  'recap.schedule.runStatusPartial': '部分覆盖',
  'recap.schedule.runStatusFailed': '失败',
  'recap.schedule.runStatusUnknown': '状态未知（不自动重放）',
  'recap.schedule.save': '保存定时设置',
  'recap.schedule.saving': '保存中…',
  'recap.schedule.saved': '定时复盘设置已保存。',
  'recap.schedule.saveError': '保存定时复盘设置失败。',
  'recap.backfill.title': '{period} 存在可补采的离线 Host：{hosts}',
  'recap.backfill.detail': '先前离线的 Host 已恢复在线，点击即可复用缓存微摘要增量补采并刷新托管生成区（保留个人批注）。',
  'recap.backfill.stillMissing': '仍有 {count} 台 Host 未恢复在线，补采后将保持部分覆盖标记。',
  'recap.backfill.moreCount': '另有 {count} 篇部分覆盖复盘可补采。',
  'recap.backfill.action': '增量补采并刷新',
  'recap.backfill.running': '补采中…',
  'recap.backfill.doneReady': '{period} 补采完成（缓存命中 {hits}，新增 {misses}），已刷新为完整覆盖。',
  'recap.backfill.donePartial': '{period} 补采完成（缓存命中 {hits}，新增 {misses}），仍有 Host 未在线。',
  'recap.backfill.unknown': '补采执行结果未知，已保留原复盘内容且不会自动重放。',
  'recap.backfill.error': '增量补采失败，请稍后重试。',
} as const;

export const recapScheduleEn: Record<keyof typeof recapScheduleZh, string> = {
  'recap.schedule.title': 'Daily Auto-Schedule',
  'recap.schedule.statusEnabled': 'Enabled',
  'recap.schedule.statusPaused': 'Paused',
  'recap.schedule.enableToggle': 'Enable daily automatic recap',
  'recap.schedule.cadenceLabel': 'Cadence',
  'recap.schedule.cadenceDaily': 'Every day',
  'recap.schedule.cadenceWeekdays': 'Weekdays (Mon–Fri)',
  'recap.schedule.hourLabel': 'Trigger hour (0–23)',
  'recap.schedule.minuteLabel': 'Trigger minute (0–59)',
  'recap.schedule.timeZoneLabel': 'Schedule IANA time zone',
  'recap.schedule.timeZonePlaceholder': 'Asia/Shanghai',
  'recap.schedule.catchUpToggle': 'Catch up missed runs on wake (coalesced, deduplicated)',
  'recap.schedule.catchUpHint': 'After sleep, missed schedules look back up to 7 days and run at most once per logical date.',
  'recap.schedule.nextRunLabel': 'Next scheduled run',
  'recap.schedule.nextRunPaused': 'Schedule is paused',
  'recap.schedule.lastRunMeta': 'Last run: {period} · {status}',
  'recap.schedule.runStatusRunning': 'Running',
  'recap.schedule.runStatusSucceeded': 'Succeeded',
  'recap.schedule.runStatusPartial': 'Partial coverage',
  'recap.schedule.runStatusFailed': 'Failed',
  'recap.schedule.runStatusUnknown': 'Unknown (no auto-replay)',
  'recap.schedule.save': 'Save schedule',
  'recap.schedule.saving': 'Saving…',
  'recap.schedule.saved': 'Recap schedule saved.',
  'recap.schedule.saveError': 'Could not save Recap schedule.',
  'recap.backfill.title': 'Previously offline Host(s) recovered for {period}: {hosts}',
  'recap.backfill.detail': 'Refresh incrementally to pull only newly recovered Hosts while reusing cached micro-summaries and preserving personal notes.',
  'recap.backfill.stillMissing': '{count} Host(s) remain offline; coverage stays partial after backfill.',
  'recap.backfill.moreCount': '{count} more partial recap(s) can be backfilled.',
  'recap.backfill.action': 'Backfill & Refresh',
  'recap.backfill.running': 'Backfilling…',
  'recap.backfill.doneReady': 'Backfilled {period} ({hits} cache hits, {misses} new); coverage is now complete.',
  'recap.backfill.donePartial': 'Backfilled {period} ({hits} cache hits, {misses} new); some Hosts are still offline.',
  'recap.backfill.unknown': 'Backfill outcome is unknown; existing recap was kept intact without auto-replay.',
  'recap.backfill.error': 'Could not backfill recap. Please try again later.',
};

export type RecapScheduleMessageKey = keyof typeof recapScheduleZh;

registerCatalogMessages('zh-CN', recapScheduleZh);
registerCatalogMessages('en-US', recapScheduleEn);

export function useRecapScheduleT() {
  const { locale, t } = useT();
  return {
    locale,
    t: (key: RecapScheduleMessageKey, vars?: Record<string, string | number>) =>
      t(key as Parameters<typeof t>[0], vars),
  };
}
