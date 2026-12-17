import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { chromium } from 'playwright-core';
import { loadCss } from './cssStyles';

import type { TaskItem } from '../src/lib/api';
import { taskFilterLabel, TASK_CENTER_FILTERS } from '../src/lib/taskCenter';
import { setLocale, translate } from '../src/i18n/store';
import type { Locale } from '../src/i18n/types';

setLocale('en-US');
import type { TaskRow } from '../src/views/TasksDialog';

Object.assign(globalThis, { React });
const { TaskRow: TasksRow, TaskStopConfirm: StopConfirm } = await import(
  '../src/views/TasksDialog'
);

const here = path.dirname(fileURLToPath(import.meta.url));
const styles = loadCss('theme.css', 'components.css');

const tFor = (locale: Locale) =>
  (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) =>
    translate(locale, key, vars);
const tEn = tFor('en-US');

function task(overrides: Partial<TaskItem>): TaskItem {
  return {
    id: `task:${overrides.nativeId ?? 'one'}`,
    kind: 'turn',
    state: 'running',
    availability: 'reachable',
    provider: 'codex',
    hostId: 'host-a',
    hostName: 'Build box',
    updatedAt: Date.now() - 42_000,
    source: 'turn_activity',
    sourceFreshness: 'live',
    allowedActions: [],
    ...overrides,
  };
}

const rows = [
  task({
    nativeId: 'turn-running',
    title: 'Review the rolling release and report regressions',
    conversationId: 'thread-0123456789abcdef',
  }),
  task({
    nativeId: 'turn-waiting',
    state: 'waiting_approval',
    availability: 'offline',
    sourceFreshness: 'stale',
    source: 'turn_failure',
    errorCode: 'approval_timeout',
    title: 'Release check requires approval on a Host that is currently offline',
    allowedActions: [],
  }),
  task({
    nativeId: 'run-1',
    kind: 'delegation_run',
    state: 'running',
    source: 'delegation_runtime',
    sourceFreshness: 'recent',
    title: 'Delegated deployment verification',
    allowedActions: [
      {
        id: 'cancel_delegation_runtime',
        method: 'POST',
        path: '/api/delegations/d1/runtime/r1/cancel',
      },
    ],
  }),
];

function markup(): string {
  const filters = TASK_CENTER_FILTERS
    .map(
      (filter, index) =>
        `<button type="button" class="tasks-filter${index === 0 ? ' is-active' : ''}"><span>${taskFilterLabel(filter, tEn)}</span><span class="tasks-filter-count">${index + 1}</span></button>`,
    )
    .join('');
  const body = rows
    .map(
      (entry, index) =>
        renderToStaticMarkup(
          createElement(TasksRow as typeof TaskRow, {
            task: entry,
            t: tEn,
            canStop: index === 2,
            onRequestStop: () => {},
            operationsExpanded: index === 2,
            onToggleOperations: () => {},
            operations: {
              loading: false,
              error: '',
              items: [{
                operationId: 'operation-1',
                action: 'cancel_delegation_runtime',
                outcome: 'outcome_unknown',
                providerCode: 'cancel_outcome_unknown',
                createdAt: Date.now(),
                settledAt: Date.now(),
              }],
            },
            feedback: index === 2
              ? {
                  taskId: entry.id,
                  outcome: 'outcome_unknown',
                  providerCode: 'cancel_outcome_unknown',
                  message: null,
                }
              : null,
            onOpenApprovalInbox: index === 1 ? () => {} : undefined,
          }),
        ),
    )
    .join('');
  const stopConfirm = renderToStaticMarkup(
    createElement(StopConfirm, {
      task: rows[2]!,
      t: tEn,
      busy: false,
      onClose: () => {},
      onConfirm: () => {},
    }),
  );
  return `
    <style>${styles}</style>
    <div class="dialog-layer" role="presentation">
      <div class="dialog tasks-center" role="dialog" aria-modal="true" aria-label="Task center">
        <header class="dialog-head">
          <h2>Task center</h2>
          <div class="dialog-head-meta tasks-center-headline">
            <span>3 total · 3 loaded</span>
            <span class="tasks-center-checked">just now</span>
          </div>
          <button type="button" class="icon-button" aria-label="Refresh tasks"></button>
          <button type="button" class="icon-button" aria-label="Close task center"></button>
        </header>
        <div class="dialog-body tasks-center-body">
          <div class="tasks-toolbar">
            <div class="tasks-filters" role="group">${filters}</div>
            <div class="tasks-selects">
              <label class="tasks-select"><span>Kind</span><select><option>All kinds</option><option>Delegation run</option></select></label>
              <label class="tasks-select"><span>Host</span><select><option>All hosts</option><option>Build box</option></select></label>
            </div>
          </div>
          <div class="tasks-summary"><span>Showing 3</span><span class="tasks-summary-more">More tasks may exist on the server</span></div>
          <div class="tasks-list">${body}</div>
        </div>
        ${stopConfirm}
      </div>
    </div>
  `;
}

test('failed, stopped, unknown, and offline task rows expose no action', () => {
  const rows = [
    task({ nativeId: 'failed', state: 'failed' }),
    task({ nativeId: 'stopped', state: 'stopped' }),
    task({ nativeId: 'unknown', state: 'outcome_unknown', availability: 'offline' }),
    task({
      nativeId: 'offline-running',
      kind: 'delegation_run',
      state: 'running',
      availability: 'offline',
      source: 'delegation_runtime',
      allowedActions: [
        {
          id: 'cancel_delegation_runtime',
          method: 'POST',
          path: '/api/delegations/d1/runtime/r1/cancel',
        },
      ],
    }),
  ];
  for (const row of rows) {
    const html = renderToStaticMarkup(
      createElement(TasksRow as typeof TaskRow, {
        task: row,
        t: tEn,
      }),
    );
    assert.doesNotMatch(html, /<button/i);
    assert.doesNotMatch(html, /Retry/);
    assert.doesNotMatch(html, />Stop</);
  }
});

test('Tasks center stays within desktop and mobile viewports in both themes', async (context) => {
  let browser;
  try {
    browser = await chromium.launch({
      channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge',
    });
  } catch {
    context.skip('Chromium/Edge is unavailable for the task center layout fixture');
    return;
  }

  try {
    const page = await browser.newPage();
    for (const theme of ['dark', 'light'] as const) {
      for (const viewport of [
        { width: 1440, height: 900 },
        { width: 390, height: 844 },
        { width: 320, height: 640 },
        { width: 740, height: 360 },
      ]) {
        await page.setViewportSize(viewport);
        await page.setContent(markup());
        await page.evaluate((nextTheme) => {
          document.documentElement.dataset.theme = nextTheme;
        }, theme);

        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
          false,
          `${theme} ${viewport.width}px viewport must not scroll horizontally`,
        );

        const overflow = await page.evaluate(() => {
          const targets = document.querySelectorAll(
            '.tasks-center, .tasks-center-body, .tasks-filters, .tasks-selects, .tasks-list, .tasks-row, .tasks-operation-history, .tasks-stop-confirm',
          );
          return Array.from(targets).flatMap((element) => {
            const rect = element.getBoundingClientRect();
            return rect.left < 0 || rect.right > window.innerWidth + 0.5
              ? [`${element.className}: ${rect.left}-${rect.right}`]
              : [];
          });
        });
        assert.deepEqual(overflow, [], `${theme} ${viewport.width}px overflow`);

        const filterOverflow = await page.locator('.tasks-filter').evaluateAll(
          (elements) =>
            elements.flatMap((element) =>
              element.scrollWidth > element.clientWidth
                ? [element.textContent ?? '']
                : [],
            ),
        );
        assert.deepEqual(
          filterOverflow,
          [],
          `${theme} ${viewport.width}px filter labels must fit`,
        );
        assert.equal(
          await page.getByRole('button', { name: 'Open approval inbox' }).count(),
          1,
        );
        const lastRow = await page.evaluate(() => {
          document.querySelector('.tasks-stop-confirm-layer')?.remove();
          const list = document.querySelector<HTMLElement>('.tasks-list')!;
          const first = list.querySelector<HTMLElement>('.tasks-row')!;
          for (let index = 0; index < 60; ++index) {
            list.append(first.cloneNode(true));
          }
          const last = list.lastElementChild!;
          last.querySelector('.tasks-row-title')!.textContent = 'long-task-name-'.repeat(8);
          const scrollable = getComputedStyle(list).overflowY === 'auto'
            ? list
            : list.closest<HTMLElement>('.tasks-center-body')!;
          scrollable.scrollTop = scrollable.scrollHeight;
          const bounds = scrollable.getBoundingClientRect();
          const end = last.getBoundingClientRect();
          return {
            scrollable: scrollable.scrollTop > 0,
            reachable: end.bottom <= bounds.bottom + 1 && end.bottom > bounds.top,
            overflow: scrollable.scrollWidth > scrollable.clientWidth + 1,
          };
        });
        assert.deepEqual(lastRow, { scrollable: true, reachable: true, overflow: false },
          `${theme} ${viewport.width}px must expose the end of a long task list`);
      }
    }
  } finally {
    await browser.close();
  }
});
