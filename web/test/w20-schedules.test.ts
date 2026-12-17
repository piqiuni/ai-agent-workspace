import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { loadCss } from './cssStyles';
import { ScheduleEditorDialog } from '../src/views/schedules/ScheduleEditorDialog';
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

test('ActivityRegistry registers built-in schedules domain at Alt+8', () => {
  setLocale('en-US');
  assert.ok(BUILT_IN_ACTIVITY_IDS.includes('schedules'));
  assert.equal(isBuiltInActivityId('schedules'), true);

  const entry = BUILT_IN_ACTIVITIES.find((item) => item.id === 'schedules');
  assert.ok(entry);
  assert.equal(entry.order, 60);

  const idx = BUILT_IN_ACTIVITIES.findIndex((item) => item.id === 'schedules');
  assert.equal(formatActivityShortcut(idx), 'Alt+8');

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

function populatedView() {
  setLocale('en-US');
  return renderToStaticMarkup(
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
          cwd: `C:\\repo\\${'workspace-'.repeat(7)}production`,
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

}

test('SchedulesView renders schedules across providers, empty state, and zh-CN labels cleanly', () => {
  const populated = populatedView();
  assert.match(populated, /Daily Digest/);
  assert.match(populated, /Nightly Claude Audit/);
  assert.match(populated, /Codex import/);
  assert.match(populated, /schedule-card--paused/);
  assert.match(populated, /Open session/);
  assert.doesNotMatch(populated, /rrule:RRULE:/i);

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

test('schedule metadata and editor actions stay reachable at phone, tablet and desktop widths', async (t) => {
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge' })
    .catch(() => null);
  if (!browser) return t.skip('Chromium/Edge unavailable');
  t.after(() => browser.close());
  const page = await browser.newPage();
  const css = loadCss('theme.css', 'components.css', 'components/31-activity-shell.css');
  const list = populatedView();
  setLocale('zh-CN');
  const editor = renderToStaticMarkup(createElement(ScheduleEditorDialog, {
    open: true, saving: false, initial: null, error: '',
    hosts: [{ id: 'local', name: 'development-host-'.repeat(5), kind: 'local', enabled: true }],
    onClose() {}, async onSave() {},
  }));
  for (const width of [390, 820, 1440]) {
    await page.setViewportSize({ width, height: width === 820 ? 580 : 844 });
    await page.setContent(`<!doctype html><style>${css}</style>${list}`);
    const capture = async (name: string) => {
      await page.screenshot({ path: `smoke-artifacts/schedules/${name}-${width}.png` });
      const overflow = await page.locator(
        '.schedules-view, .schedule-card, .schedule-card__meta, .schedules-editor-modal, .schedules-editor__field',
      ).evaluateAll(nodes => nodes.filter(n => n.scrollWidth > n.clientWidth + 1).map(n => n.className));
      assert.deepEqual(overflow, [], `${name} at ${width}: ${overflow.join(', ')}`);
    };
    await capture('list');
    const rows = await page.locator('.schedule-card__actions').first().locator('button')
      .evaluateAll(buttons => new Set(buttons.map(b => {
        const rect = b.getBoundingClientRect();
        return Math.round(rect.top + rect.height / 2);
      })).size);
    assert.equal(rows, 1, `split schedule controls at ${width}`);
    await page.locator('.schedules-view').evaluate((view, html) => view.insertAdjacentHTML('beforeend', html), editor);
    await page.locator('.schedules-editor__actions button[type=submit]').click({ trial: true, timeout: 3000 });
    await capture('editor');
  }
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
