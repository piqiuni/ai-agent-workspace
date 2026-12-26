import type { MessageKey } from '../../i18n/types';
import type { ScheduleKind } from '../../lib/api';

export interface ScheduleStarterTemplate {
  id: string;
  nameKey: MessageKey;
  descKey: MessageKey;
  promptKey: MessageKey;
  provider: 'codex' | 'agy' | 'claude-code';
  kind: ScheduleKind;
  expr: string;
}

export const SCHEDULE_STARTER_TEMPLATES: readonly ScheduleStarterTemplate[] = [
  {
    id: 'daily-repo-digest',
    nameKey: 'schedules.tpl.digest.name',
    descKey: 'schedules.tpl.digest.desc',
    promptKey: 'schedules.tpl.digest.prompt',
    provider: 'codex',
    kind: 'cron',
    expr: '0 9 * * *',
  },
  {
    id: 'weekday-ci-patrol',
    nameKey: 'schedules.tpl.ci.name',
    descKey: 'schedules.tpl.ci.desc',
    promptKey: 'schedules.tpl.ci.prompt',
    provider: 'codex',
    kind: 'rrule',
    expr: 'RRULE:FREQ=WEEKLY;BYHOUR=9;BYMINUTE=30;BYDAY=MO,TU,WE,TH,FR',
  },
  {
    id: 'weekly-tech-debt',
    nameKey: 'schedules.tpl.debt.name',
    descKey: 'schedules.tpl.debt.desc',
    promptKey: 'schedules.tpl.debt.prompt',
    provider: 'claude-code',
    kind: 'cron',
    expr: '0 10 * * 1',
  },
  {
    id: 'half-hour-health',
    nameKey: 'schedules.tpl.health.name',
    descKey: 'schedules.tpl.health.desc',
    promptKey: 'schedules.tpl.health.prompt',
    provider: 'agy',
    kind: 'interval',
    expr: 'every 30m',
  },
  {
    id: 'daily-standup-blockers',
    nameKey: 'schedules.tpl.standup.name',
    descKey: 'schedules.tpl.standup.desc',
    promptKey: 'schedules.tpl.standup.prompt',
    provider: 'codex',
    kind: 'rrule',
    expr: 'RRULE:FREQ=WEEKLY;BYHOUR=9;BYMINUTE=0;BYDAY=MO,TU,WE,TH,FR',
  },
];
