import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { normalizeSessionOwnership } from '../src/lib/readonlySession';

test('v0.1.85: normalizeSessionOwnership clears expired remote externalBusy running state to idle', () => {
  const now = 1_700_000_000_000;
  const expired = normalizeSessionOwnership(
    {
      status: 'running',
      liveOwner: 'external',
      externalBusy: true,
      externalActivity: {
        source: 'agy-transcript',
        observedAt: now - 15_000,
        expiresAt: now - 1_000,
      },
    },
    now,
  );
  assert.equal(expired.status, 'idle');
  assert.equal(expired.externalBusy, false);
  assert.equal(expired.liveOwner, null);
  assert.equal(expired.externalActivity, null);
});

test('v0.1.85: ConsoleMain and PopoutSessionView normalize running status and terminal header allows wrapping', () => {
  const consoleMain = fs.readFileSync(
    path.resolve('web/src/views/console/ConsoleMain.tsx'),
    'utf8',
  );
  assert.match(consoleMain, /normalizeSessionOwnership\(effectiveSession\)/);
  assert.match(consoleMain, /const running = normalizedSession\?\.status === 'running'/);
  assert.match(consoleMain, /setOwnershipClockTick/);

  const popout = fs.readFileSync(
    path.resolve('web/src/views/PopoutSessionView.tsx'),
    'utf8',
  );
  assert.match(popout, /normalizeSessionOwnership\(session\)/);
  assert.match(popout, /const running = normalizedSession\?\.status === 'running'/);

  const polishCss = fs.readFileSync(
    path.resolve('web/src/styles/components/29-visual-polish.css'),
    'utf8',
  );
  assert.match(polishCss, /\.terminal-panel \.artifact-head\s*\{\s*height:\s*auto;/);
});
