import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createItemBatcher } from '../src/views/console/itemBatcher';
import { TranscriptStore } from '../src/lib/transcriptStore';

Object.assign(globalThis, { React });

const { ArtifactPanel } = await import('../src/components/ArtifactPanel');

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('createItemBatcher coalesces updates per item within one animation frame and preserves order', () => {
  const originalRaf = globalThis.requestAnimationFrame;
  const originalCancel = globalThis.cancelAnimationFrame;
  const callbacks = new Map<number, FrameRequestCallback>();
  const cancelled: number[] = [];
  let nextId = 1;

  globalThis.requestAnimationFrame = (cb) => {
    const id = nextId++;
    callbacks.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    cancelled.push(id);
    callbacks.delete(id);
  };

  try {
    const applied: Array<{ turnId: string; id: string; text: string }> = [];
    const batcher = createItemBatcher<{ id: string; text: string }>((turnId, item) => {
      applied.push({ turnId, id: item.id, text: item.text });
    });

    batcher.enqueue('t1', { id: 'a', text: '1' });
    batcher.enqueue('t1', { id: 'b', text: 'x' });
    batcher.enqueue('t1', { id: 'a', text: '2' });
    assert.equal(applied.length, 0);
    assert.equal(callbacks.size, 1);

    const [[, cb]] = [...callbacks.entries()];
    cb(16);
    assert.deepEqual(applied, [
      { turnId: 't1', id: 'a', text: '2' },
      { turnId: 't1', id: 'b', text: 'x' },
    ]);

    batcher.enqueue('t2', { id: 'c', text: 'now' });
    batcher.flush();
    assert.equal(applied.length, 3);
    assert.deepEqual(applied[2], { turnId: 't2', id: 'c', text: 'now' });
    assert.equal(cancelled.length >= 1, true);

    batcher.enqueue('t2', { id: 'd', text: 'dropped' });
    batcher.dispose();
    batcher.flush();
    assert.equal(applied.length, 3);
  } finally {
    globalThis.requestAnimationFrame = originalRaf;
    globalThis.cancelAnimationFrame = originalCancel;
  }
});

test('createItemBatcher falls back synchronously when requestAnimationFrame is unavailable', () => {
  const originalRaf = globalThis.requestAnimationFrame;
  // @ts-expect-error simulating SSR/Node environment without rAF
  globalThis.requestAnimationFrame = undefined;
  try {
    const applied: string[] = [];
    const batcher = createItemBatcher<{ id: string; text: string }>((_turnId, item) => {
      applied.push(`${item.id}:${item.text}`);
    });
    batcher.enqueue('t1', { id: 'a', text: 'sync' });
    assert.deepEqual(applied, ['a:sync']);
  } finally {
    globalThis.requestAnimationFrame = originalRaf;
  }
});

test('status dots stay static and animations cancel on hidden/blurred windows', () => {
  const usageCss = fs.readFileSync(
    path.join(webRoot, 'src/styles/components/38-usage-analytics.css'),
    'utf8',
  );
  const speedDotMatch = /\.agent-speed-pill__dot\.is-active\s*\{([\s\S]*?)\}/m.exec(usageCss);
  assert.ok(speedDotMatch, '.agent-speed-pill__dot.is-active rule must exist');
  assert.equal(/animation\s*:/i.test(speedDotMatch[1] ?? ''), false);
  assert.equal(/agent-speed-pulse/.test(usageCss), false);

  const badgesCss = fs.readFileSync(
    path.join(webRoot, 'src/styles/components/45-agent-badges.css'),
    'utf8',
  );
  const runningDotMatch = /\.paseo-session-row__status--running\s*\{([\s\S]*?)\}/m.exec(badgesCss);
  assert.ok(runningDotMatch, '.paseo-session-row__status--running rule must exist');
  assert.equal(/animation\s*:/i.test(runningDotMatch[1] ?? ''), false);
  assert.equal(/agent-status-pulse/.test(badgesCss), false);

  const foundationsCss = fs.readFileSync(
    path.join(webRoot, 'src/styles/components/03-foundations.css'),
    'utf8',
  );
  assert.match(foundationsCss, /:root\.is-doc-hidden/);
  assert.match(foundationsCss, /:root\.is-window-blurred/);
  assert.match(foundationsCss, /animation:\s*none\s*!important/);

  const appSrc = fs.readFileSync(path.join(webRoot, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /is-doc-hidden/);
  assert.match(appSrc, /visibilitychange/);
  assert.match(appSrc, /is-window-blurred/);
  assert.match(appSrc, /window\.addEventListener\('focus'/);
  assert.match(appSrc, /window\.addEventListener\('blur'/);
  assert.match(appSrc, /sovrel:window-focus/);

  const richnessCss = fs.readFileSync(
    path.join(webRoot, 'src/styles/components/68-w2b-paseo-richness.css'),
    'utf8',
  );
  const heartbeatMatch = /\.paseo-heartbeat-dot\s*\{([\s\S]*?)\}/m.exec(richnessCss);
  assert.ok(heartbeatMatch, '.paseo-heartbeat-dot rule must exist');
  assert.equal(/animation\s*:/i.test(heartbeatMatch[1] ?? ''), false);
  assert.equal(/paseo-heartbeat-quiet/.test(richnessCss), false);
});

test('ArtifactPanel keeps collapsed file diff lines unmounted until toggled open', () => {
  const store = new TranscriptStore();
  store.reset([
    {
      id: 'turn-1',
      status: 'completed',
      startedAt: null,
      completedAt: null,
      items: [
        {
          id: 'item-fc-1',
          type: 'fileChange',
          text: '',
          raw: {
            changes: [
              {
                path: 'src/example.ts',
                diff: '--- a/src/example.ts\n+++ b/src/example.ts\n-old line\n+new line',
              },
            ],
          },
        },
      ],
    },
  ]);

  const html = renderToStaticMarkup(
    createElement(ArtifactPanel, {
      session: null,
      structure: store.getStructure(),
      store,
      approvals: [],
      approvalBusyId: null,
      onApprovalDecision: () => {},
      onClose: () => {},
      hostId: 'host-1',
      preview: null,
      onClearPreview: () => {},
      onOpenMedia: () => {},
    }),
  );

  assert.match(html, /<summary[^>]*data-local-path="src\/example\.ts"/);
  assert.equal(html.includes('diff-block'), false);
  assert.equal(html.includes('diff-line'), false);
});

test('web/src/styles contains zero active backdrop-filter: blur declarations', () => {
  const stylesDir = path.join(webRoot, 'src/styles');
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.css')) {
        const css = fs.readFileSync(full, 'utf8');
        if (/(?:-webkit-)?backdrop-filter\s*:\s*blur\(/i.test(css)) {
          offenders.push(path.relative(webRoot, full));
        }
      }
    }
  };
  walk(stylesDir);
  assert.deepEqual(offenders, []);
});
