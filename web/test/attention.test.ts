import assert from 'node:assert/strict';
import test from 'node:test';

import type { AttentionSnapshot } from '../src/lib/desktop';
import { createTauriDesktopBridge } from '../src/lib/desktop';
import {
  attentionBadgeCount,
  attentionBadgeLabel,
  projectAttention,
} from '../src/lib/attention';
import { translate } from '../src/i18n/store';
import type { Translator } from '../src/i18n/store';
import type { Locale } from '../src/i18n/types';

const tFor = (locale: Locale): Translator['t'] =>
  (key, vars) => translate(locale, key, vars);
const tEn = tFor('en-US');
const tZh = tFor('zh-CN');

function snapshot(overrides: Partial<AttentionSnapshot> = {}): AttentionSnapshot {
  return {
    approvals: 0,
    failures: 0,
    completed: 0,
    running: 0,
    muted: false,
    completionSources: [
      { provider: 'codex', source: 'codex-turn-event', reliable: true },
      { provider: 'agy', source: 'unknown', reliable: false },
      { provider: 'claude-code', source: 'unknown', reliable: false },
    ],
    ...overrides,
  };
}

test('only reliable completion evidence contributes to the attention badge', () => {
  const projection = projectAttention(
    snapshot({ approvals: 2, failures: 1, completed: 3 }),
  );
  assert.equal(projection.count, 6);
  assert.equal(projection.completed, 3);
  assert.deepEqual(projection.reliableCompletionProviders, ['codex']);
  assert.deepEqual(projection.unknownCompletionProviders, ['agy', 'claude-code']);
  assert.equal(
    projection.completionSourceSummary,
    'codex (codex-turn-event); unknown: agy, claude-code',
  );
  assert.equal(attentionBadgeCount(snapshot({ completed: 3 })), 3);
});

test('unsupported or legacy completion sources stay unknown and add no badge count', () => {
  const unknown = projectAttention(
    snapshot({
      completed: 5,
      completionSources: [
        { provider: 'agy', source: 'unknown', reliable: false },
        { provider: 'claude-code', source: 'unknown', reliable: false },
      ],
    }),
  );
  assert.equal(unknown.completed, 0);
  assert.equal(unknown.count, 0);

  const legacy = projectAttention({
    approvals: 1,
    failures: 1,
    completed: 4,
    running: 0,
    muted: false,
  });
  assert.equal(legacy.completed, 0);
  assert.equal(legacy.count, 2);
});

test('attention projection is bounded and localized', () => {
  const saturated = projectAttention(
    snapshot({ approvals: 60, failures: 60, completed: 60 }),
  );
  assert.equal(saturated.count, 99);

  const value = snapshot({
    approvals: 1,
    completed: 2,
  });
  assert.match(attentionBadgeLabel(value, tEn), /Approval inbox, 3 needing attention/);
  assert.match(attentionBadgeLabel(value, tEn), /codex \(codex-turn-event\)/);
  assert.match(attentionBadgeLabel(value, tEn), /unknown: agy, claude-code/);
  assert.match(attentionBadgeLabel(value, tEn), /2 completed/);
  assert.match(attentionBadgeLabel(value, tZh), /审批收件箱，3 项需要处理/);
  assert.match(attentionBadgeLabel(value, tZh), /完成信号/);
  assert.match(attentionBadgeLabel(value, tZh), /2 个新完成/);
  assert.equal(attentionBadgeLabel(null, tZh), '审批收件箱');
});

test('empty completion evidence still reports an unknown source summary', () => {
  const projection = projectAttention(snapshot({ completionSources: [] }));
  assert.equal(projection.completionSourceSummary, 'unknown');
  assert.equal(attentionBadgeLabel(snapshot({ completionSources: [] }), tZh), '审批收件箱');
});

test('acknowledge maps to the native command and returns the cleared snapshot', async () => {
  const cleared = snapshot({ completed: 0 });
  const bridge = createTauriDesktopBridge(async (command) => {
    assert.equal(command, 'acknowledge_attention_completions');
    return cleared;
  });
  assert.deepEqual(await bridge.acknowledgeAttentionCompletions(), cleared);
});
