import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SessionSummary } from '../src/lib/api';
import { setLocale } from '../src/i18n/store';
import {
  isSessionExternallyActive,
  normalizeSessionOwnership,
  sessionProviderModelIdentity,
} from '../src/lib/readonlySession';
import {
  advanceSessionOpen,
  beginSessionOpen,
  failSessionOpen,
  isSessionOpenFailure,
  isSessionOpenPending,
  timeoutSessionOpen,
} from '../src/lib/sessionOpenLifecycle';
import { mergeStreamSessionSummary } from '../src/views/console/useSessionStream';

Object.assign(globalThis, { React });

function sampleSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'thread-349',
    title: 'Lifecycle fixture',
    cwd: 'C:\\Projects\\fixture',
    nativeProjectId: null,
    projectId: null,
    source: 'codex',
    updatedAt: 1_000,
    createdAt: 1_000,
    status: 'idle',
    model: 'gpt-5',
    reasoningEffort: null,
    preview: null,
    liveOwner: null,
    ownership: 'unknown',
    provider: 'codex',
    ...overrides,
  };
}

test('#349 lifecycle: pending states are bounded by ready, timeout, or failure', () => {
  const connecting = beginSessionOpen(1_000);
  assert.equal(isSessionOpenPending(connecting), true);

  const loading = advanceSessionOpen(connecting, 'loading-transcript', {
    at: 1_100,
  });
  assert.equal(loading.phase, 'loading-transcript');
  assert.equal(loading.finishedAt, null);

  const retrying = advanceSessionOpen(loading, 'retrying', {
    attempt: 2,
    at: 1_200,
  });
  assert.equal(retrying.attempt, 2);
  assert.equal(retrying.finishedAt, null);

  const ready = advanceSessionOpen(retrying, 'ready', { at: 1_300 });
  assert.equal(ready.phase, 'ready');
  assert.equal(ready.finishedAt, 1_300);
  assert.equal(isSessionOpenPending(ready), false);
  assert.equal(timeoutSessionOpen(ready, 50_000), ready);

  const timedOut = timeoutSessionOpen(beginSessionOpen(2_000), 22_000);
  assert.equal(timedOut.phase, 'timed-out');
  assert.equal(timedOut.finishedAt, 22_000);
  assert.equal(isSessionOpenPending(timedOut), false);
  assert.equal(isSessionOpenFailure(timedOut), true);

  const failed = failSessionOpen(beginSessionOpen(3_000), 'upstream failed', 3_500);
  assert.equal(failed.phase, 'failed');
  assert.equal(failed.detail, 'upstream failed');
  assert.equal(isSessionOpenFailure(failed), true);
});

test('#349 ownership: only fresh evidence is busy and idle always clears owner fields', () => {
  const fresh = sampleSession({
    status: 'running',
    liveOwner: 'external',
    externalBusy: true,
    externalActivity: {
      source: 'codex-writer-lock',
      observedAt: 10_000,
      expiresAt: 25_000,
    },
  });
  assert.equal(isSessionExternallyActive(fresh, 20_000), true);
  assert.equal(isSessionExternallyActive(fresh, 25_001), false);

  const expired = normalizeSessionOwnership(fresh, 25_001);
  assert.equal(expired.status, 'idle');
  assert.equal(expired.externalBusy, false);
  assert.equal(expired.liveOwner, null);
  assert.equal(expired.externalActivity, null);

  const canonicalIdle = normalizeSessionOwnership(fresh, 20_000);
  const idleFixture = sampleSession({
    status: 'idle',
    liveOwner: 'external',
    externalBusy: true,
    externalActivity: {
      source: 'paseo-metadata',
      observedAt: 19_000,
      expiresAt: 139_000,
    },
  });
  const cleared = normalizeSessionOwnership(idleFixture, 20_000);
  assert.equal(cleared.externalBusy, false);
  assert.equal(cleared.liveOwner, null);
  assert.equal(cleared.externalActivity, null);
  assert.equal(canonicalIdle.status, 'running');

  const sparseIdlePatch = sampleSession({
    status: 'idle',
    liveOwner: undefined,
    externalBusy: undefined,
    externalActivity: undefined,
  });
  const merged = mergeStreamSessionSummary(fresh, sparseIdlePatch);
  assert.equal(merged.status, 'idle');
  assert.equal(merged.externalBusy, false);
  assert.equal(merged.liveOwner, null);
  assert.equal(merged.externalActivity, null);
});

test('#349 status identity includes Provider and known model', () => {
  assert.equal(
    sessionProviderModelIdentity(sampleSession()),
    'codex · gpt-5',
  );
  assert.equal(
    sessionProviderModelIdentity(
      sampleSession({
        provider: 'agy',
        paseoProvider: 'antigravity',
        model: null,
      }),
    ),
    'antigravity',
  );
});

test('#349 external footer branches with disclosed context and bounded failure actions', async () => {
  setLocale('en-US');
  const { ExternalBusyFooter } = await import(
    '../src/views/console/ReadonlySessionFooter'
  );
  const { SessionOpenNotice } = await import(
    '../src/views/console/SessionOpenNotice'
  );
  const markup = renderToStaticMarkup(
    createElement(ExternalBusyFooter, {
      session: sampleSession({
        status: 'running',
        liveOwner: 'external',
        externalBusy: true,
        externalActivity: {
          source: 'codex-writer-lock',
          observedAt: Date.now() - 500,
          expiresAt: Date.now() + 9_500,
        },
      }),
      onBranchToNewConversation: () => {},
    }),
  );
  assert.match(markup, /Branch to new conversation/);
  assert.match(markup, /Copies recent user and assistant text only/);
  // #625 deduplicates the repeated provider/model string from ExternalBusyFooter.
  assert.doesNotMatch(markup, /codex · gpt-5/);
  assert.doesNotMatch(markup, /Copy context/);

  const timeoutMarkup = renderToStaticMarkup(
    createElement(SessionOpenNotice, {
      progress: timeoutSessionOpen(beginSessionOpen(1_000), 21_000),
      onRetry: () => {},
      onCancel: () => {},
    }),
  );
  assert.match(timeoutMarkup, /Session opening timed out/);
  assert.match(timeoutMarkup, /data-session-open-phase="timed-out"/);
  assert.match(timeoutMarkup, /data-testid="session-open-retry"/);
  assert.match(timeoutMarkup, /data-testid="session-open-cancel"/);
  assert.doesNotMatch(timeoutMarkup, /session-loading/);
});
