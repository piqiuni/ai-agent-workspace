import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

Object.assign(globalThis, { React });

import type { SessionSummary } from '../src/lib/api';
import {
  RUNNING_START_BACKFILL_RETRY_COOLDOWN_MS,
  selectRunningBackfillTargets,
  type RunningBackfillRecord,
} from '../src/views/console/useRunningStartBackfill';
import {
  invalidateSessionIndexCache,
  MAX_SESSION_INDEX_CACHE_ENTRIES,
  sessionIndexCacheSize,
  trimSessionIndexCache,
  writeSessionIndexCache,
} from '../src/lib/sessionIndexCache';
import {
  clearMediaErrorCache,
  diagnoseImageFailure,
  MAX_MEDIA_ERROR_CACHE_ENTRIES,
  mediaErrorCacheSize,
} from '../src/lib/mediaError';
import { Markdown } from '../src/lib/markdown';

function makeSession(id: string, status: SessionSummary['status']): SessionSummary {
  return {
    id,
    title: id,
    cwd: null,
    nativeProjectId: null,
    projectId: null,
    source: null,
    updatedAt: null,
    createdAt: null,
    status,
    model: null,
    reasoningEffort: null,
    preview: null,
    liveOwner: null,
    ownership: 'unknown',
    rolloutPath: null,
    provider: 'codex',
  };
}

test('selectRunningBackfillTargets deduplicates resolved sessions, enforces cooldown, and re-arms after idle', () => {
  const fetched = new Map<string, RunningBackfillRecord>();
  const inFlight = new Set<string>();
  const sessions = new Map<string, SessionSummary[]>([
    ['h1', [makeSession('s1', 'running'), makeSession('s2', 'running')]],
  ]);

  const first = selectRunningBackfillTargets(sessions, fetched, inFlight, 1_000);
  assert.deepEqual(first.map((entry) => entry.sessionId), ['s1', 's2']);

  inFlight.add(first[0]!.key);
  const whileInFlight = selectRunningBackfillTargets(sessions, fetched, inFlight, 1_500);
  assert.deepEqual(whileInFlight.map((entry) => entry.sessionId), ['s2']);

  inFlight.delete(first[0]!.key);
  fetched.set(first[0]!.key, { at: 2_000, resolved: true });
  fetched.set(first[1]!.key, { at: 2_000, resolved: false });

  const duringCooldown = selectRunningBackfillTargets(sessions, fetched, inFlight, 2_000 + 5_000);
  assert.deepEqual(duringCooldown, []);

  const afterCooldown = selectRunningBackfillTargets(
    sessions,
    fetched,
    inFlight,
    2_000 + RUNNING_START_BACKFILL_RETRY_COOLDOWN_MS,
  );
  assert.deepEqual(afterCooldown.map((entry) => entry.sessionId), ['s2']);

  const idleMap = new Map<string, SessionSummary[]>([['h1', [makeSession('s1', 'idle')]]]);
  assert.deepEqual(selectRunningBackfillTargets(idleMap, fetched, inFlight, 10_000), []);
  assert.equal(fetched.size, 0);

  const restarted = selectRunningBackfillTargets(sessions, fetched, inFlight, 20_000);
  assert.deepEqual(restarted.map((entry) => entry.sessionId), ['s1', 's2']);
});

test('sessionIndexCache enforces LRU bound and trims stale entries', () => {
  invalidateSessionIndexCache();
  const base = 1_000_000;
  for (let i = 0; i < MAX_SESSION_INDEX_CACHE_ENTRIES + 6; i += 1) {
    writeSessionIndexCache(
      'u1',
      `filter-${i}`,
      { sessionsByHost: new Map(), knownSessionsByHost: new Map(), warnings: [] },
      base + i * 1_000,
    );
  }
  assert.equal(sessionIndexCacheSize(), MAX_SESSION_INDEX_CACHE_ENTRIES);

  const evicted = trimSessionIndexCache(base + (MAX_SESSION_INDEX_CACHE_ENTRIES + 5) * 1_000);
  assert.ok(evicted > 0);
  assert.ok(sessionIndexCacheSize() <= 2);
  invalidateSessionIndexCache();
});

test('diagnoseImageFailure classifies local paths as notFound and bounds cache size', async () => {
  clearMediaErrorCache();
  const localDiag = await diagnoseImageFailure('/tmp/chart.png');
  assert.equal(localDiag.key, 'console.item.imageError.notFound');

  const externalDiag = await diagnoseImageFailure('https://example.invalid/pic.png');
  assert.equal(externalDiag.key, 'console.item.imageError.external');

  for (let i = 0; i < MAX_MEDIA_ERROR_CACHE_ENTRIES + 20; i += 1) {
    await diagnoseImageFailure(`https://example.invalid/img-${i}.png`);
  }
  assert.equal(mediaErrorCacheSize(), MAX_MEDIA_ERROR_CACHE_ENTRIES);
  clearMediaErrorCache();
});

test('Markdown routes local filesystem image paths to LocalFilePill before SAFE_IMAGE', () => {
  const unixHtml = renderToStaticMarkup(
    createElement(Markdown, { source: '![chart](/tmp/output.png)' }),
  );
  assert.match(unixHtml, /data-local-path="\/tmp\/output\.png"/);
  assert.doesNotMatch(unixHtml, /data-md-image/);

  const winHtml = renderToStaticMarkup(
    createElement(Markdown, { source: '![shot](C:\\temp\\shot.png)' }),
  );
  assert.match(winHtml, /data-local-path="C:\\temp\\shot\.png"/);
  assert.doesNotMatch(winHtml, /data-md-image/);

  const remoteHtml = renderToStaticMarkup(
    createElement(Markdown, { source: '![logo](https://example.invalid/logo.png)' }),
  );
  assert.match(remoteHtml, /data-md-image="https:\/\/example\.invalid\/logo\.png"/);

  const apiHtml = renderToStaticMarkup(
    createElement(Markdown, { source: '![preview](/api/hosts/h1/media?token=abc)' }),
  );
  assert.match(apiHtml, /data-md-image="\/api\/hosts\/h1\/media\?token=abc"/);
});
