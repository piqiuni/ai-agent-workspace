import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SessionUsageMetrics } from '../src/components/SessionUsageMetrics';
import { setLocale } from '../src/i18n/store';
import type { AcpUsage } from '../src/lib/api';
import { readUsage, usageTone } from '../src/lib/sessionUsage';

Object.assign(globalThis, { React });
setLocale('en-US');

function usage(overrides: Partial<AcpUsage> = {}): AcpUsage {
  return {
    used: 42_000,
    size: 1_048_576,
    cost: null,
    steps: 7,
    updatedAt: 1,
    ...overrides,
  };
}

test('the usage reader keeps ACP cost and accepts Codex sampledAt', () => {
  assert.deepEqual(
    readUsage({
      used: 310_000,
      size: 1_048_576,
      steps: 12,
      totalTokens: 900_000,
      sampledAt: 1_700_000_000_000,
    }),
    {
      used: 310_000,
      size: 1_048_576,
      cost: null,
      steps: 12,
      updatedAt: 1_700_000_000_000,
    },
  );
  assert.deepEqual(
    readUsage({
      used: 10,
      size: 20,
      steps: 3,
      cost: { amount: 0.25, currency: 'USD' },
      updatedAt: 123,
    }),
    {
      used: 10,
      size: 20,
      cost: { amount: 0.25, currency: 'USD' },
      steps: 3,
      updatedAt: 123,
    },
  );
  assert.equal(readUsage(null), null);
});

test('context pressure is advisory at 300k and 400k', () => {
  assert.equal(usageTone(null), null);
  assert.equal(usageTone(299_999), null);
  assert.equal(usageTone(300_000), 'warn');
  assert.equal(usageTone(399_999), 'warn');
  assert.equal(usageTone(400_000), 'hot');
  assert.equal(usageTone(800_000), 'hot');
});

test('the Codex usage bar renders context, steps and threshold classes', () => {
  const normal = renderToStaticMarkup(
    createElement(SessionUsageMetrics, { usage: usage() }),
  );
  assert.match(normal, /Context 42K \/ 1M/);
  assert.match(normal, /title="Context 42,000 \/ 1,048,576"/);
  assert.match(normal, /7 steps/);
  assert.doesNotMatch(normal, /acp-usage__context--/);

  const warning = renderToStaticMarkup(
    createElement(SessionUsageMetrics, { usage: usage({ used: 310_000 }) }),
  );
  assert.match(warning, /acp-usage__context--warn/);
  assert.match(warning, /Context 310K \/ 1M/);

  const hot = renderToStaticMarkup(
    createElement(SessionUsageMetrics, { usage: usage({ used: 410_000, steps: 21 }) }),
  );
  assert.match(hot, /acp-usage__context--hot/);
  assert.match(hot, /21 steps/);

  const unknown = renderToStaticMarkup(
    createElement(SessionUsageMetrics, {
      usage: usage({ used: null, size: null, steps: 0 }),
    }),
  );
  assert.match(unknown, /Context unknown/);
  assert.doesNotMatch(unknown, /acp-usage__context--/);
});
