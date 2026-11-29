import assert from 'node:assert/strict';
import test from 'node:test';

import type { HostRecommendation } from '../src/lib/api';
import {
  recommendationBanner,
  recommendationForHost,
  recommendationScoreLabel,
} from '../src/lib/hostRecommendation';

function recommendation(overrides: Partial<HostRecommendation> = {}): HostRecommendation {
  return {
    hostId: 'agent-1',
    name: 'Agent Linux',
    kind: 'agent',
    status: 'online',
    rank: 1,
    score: 77,
    reasons: ['best_headroom', 'fresh_telemetry'],
    signals: { cpuPercent: 30, memoryPercent: 20, diskPercent: 10 },
    telemetry: {
      status: 'fresh',
      fresh: true,
      sampledAt: 1,
      expiresAt: 2,
      ageMs: 0,
    },
    ...overrides,
  };
}

test('Agent Host recommendations feed the same Host option score', () => {
  const items = [recommendation(), recommendation({ hostId: 'local-1', kind: 'local' })];
  const agent = recommendationForHost(items, 'agent-1');

  assert.equal(agent?.kind, 'agent');
  assert.equal(recommendationScoreLabel(agent), ' · 77 headroom');
  assert.equal(
    recommendationBanner(agent, 'agent-1'),
    'Recommended for available headroom (77); you can choose another Host.',
  );
});

test('missing or unscored recommendations do not fabricate a label', () => {
  assert.equal(recommendationForHost([], 'agent-1'), null);
  assert.equal(recommendationScoreLabel(null), '');
  assert.equal(recommendationScoreLabel(recommendation({ score: null })), '');
  assert.equal(recommendationBanner(null, 'agent-1'), null);
  assert.equal(recommendationBanner(recommendation(), 'local-1'), null);
});
