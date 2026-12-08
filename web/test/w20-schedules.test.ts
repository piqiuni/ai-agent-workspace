import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { fileURLToPath } from 'node:url';
import { setLocale } from '../src/i18n/store';
import {
  BUILT_IN_ACTIVITIES,
  BUILT_IN_ACTIVITY_IDS,
  isBuiltInActivityId,
} from '../src/views/shell/activityRegistry';
import { ActivityBar, formatActivityShortcut } from '../src/views/shell/ActivityBar';

Object.assign(globalThis, { React });
const { SchedulesView } = await import('../src/views/schedules/SchedulesView');

const here = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(here, '../src/styles');

test('ActivityRegistry registers built-in schedules domain at Alt+7', () => {
  setLocale('en-US');
  assert.ok(BUILT_IN_ACTIVITY_IDS.includes('schedules'));
  assert.equal(isBuiltInActivityId('schedules'), true);

  const entry = BUILT_IN_ACTIVITIES.find((item) => item.id === 'schedules');
  assert.ok(entry);
  assert.equal(entry.order, 60);

  const idx = BUILT_IN_ACTIVITIES.findIndex((item) => item.id === 'schedules');
  assert.equal(formatActivityShortcut(idx), 'Alt+7');

  const barHtml = renderToStaticMarkup(
    createElement(ActivityBar, {
      activities: BUILT_IN_ACTIVITIES,
      activeActivity: 'schedules',
      onSelectActivity: () => {},
      attentionCount: 0,
      inboxLabel: 'Approval inbox',
      onOpenInbox: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.match(barHtml, /data-activity-id="schedules"[^>]*aria-current="page"/);
});

test('SchedulesView renders schedules across providers, empty state, and zh-CN labels cleanly', () => {
  setLocale('en-US');
  const populated = renderToStaticMarkup(
    createElement(SchedulesView, {
      hosts: [
        { id: 'h-local', name: 'win-box', kind: 'local', enabled: true },
        { id: 'h-ssh', name: 'gpu-box', kind: 'ssh', enabled: true },
      ],
      onOpenSession: () => {},
      autoLoad: false,
      initialSchedules: [
        {
          id: 'sch_1',
          userId: 'u1',
          name: 'Daily Digest',
          hostId: 'h-local',
          provider: 'codex',
          cwd: 'C:\\repo',
          prompt: 'Summarize recent commits',
          model: 'gpt-5.3-codex',
          effort: 'high',
          permission: 'default',
          scheduleKind: 'rrule',
          scheduleExpr: 'RRULE:FREQ=WEEKLY;BYHOUR=9;BYMINUTE=0;BYDAY=MO,TU,WE,TH,FR',
          timezone: 'local',
          enabled: true,
          source: 'codex-import',
          sourceRef: 'h-local:automation',
          nextRunAt: Date.now() + 3_600_000,
          lastRunAt: Date.now() - 3_600_000,
          lastStatus: 'succeeded',
          lastSessionId: 'sess-123',
          createdAt: 1,
          updatedAt: 2,
        },
        {
          id: 'sch_2',
          userId: 'u1',
          name: 'Nightly Claude Audit',
          hostId: 'h-ssh',
          provider: 'claude-code',
          cwd: '/srv/app',
          prompt: 'Audit tests',
          model: null,
          effort: null,
          permission: null,
          scheduleKind: 'cron',
          scheduleExpr: '30 2 * * *',
          timezone: 'UTC',
          enabled: false,
          source: 'sovrel',
          sourceRef: null,
          nextRunAt: null,
          lastRunAt: null,
          lastStatus: 'failed',
          lastSessionId: null,
          createdAt: 1,
          updatedAt: 2,
        },
      ],
    }),
  );

  assert.match(populated, /Daily Digest/);
  assert.match(populated, /Nightly Claude Audit/);
  assert.match(populated, /Codex import/);
  assert.match(populated, /schedule-card--paused/);
  assert.match(populated, /Open session/);

  setLocale('zh-CN');
  const emptyZh = renderToStaticMarkup(
    createElement(SchedulesView, {
      hosts: [],
      onOpenSession: () => {},
      autoLoad: false,
      initialSchedules: [],
    }),
  );
  assert.match(emptyZh, /暂无定时计划/);
});

test('67-w20-schedules.css obeys CSS token, zero-literal, and line-budget rules', () => {
  const themeCss = fs.readFileSync(path.join(stylesDir, 'theme.css'), 'utf8');
  const darkBlock = themeCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const definedVars = new Set(
    [...darkBlock.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]),
  );

  const cssPath = path.join(stylesDir, 'components/67-w20-schedules.css');
  const raw = fs.readFileSync(cssPath, 'utf8');
  assert.ok(raw.split(/\r?\n/).length <= 800);

  const clean = raw.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(clean), false, 'no hex literals');
  assert.equal(/\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean), false, 'no rgb/hsl literals');

  for (const m of clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
    assert.ok(definedVars.has(m[1]!), `Undefined CSS var: ${m[1]}`);
  }
});
