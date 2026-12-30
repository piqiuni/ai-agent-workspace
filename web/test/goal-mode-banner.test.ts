import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  buildGoalContinuePrompt,
  deriveGoalBannerState,
  extractGoalFromTurns,
  parseGoalCommand,
} from '../src/lib/goalMode.js';
import type { TurnView } from '../src/lib/transcriptStore.js';

function createFakeStore(items: Record<string, { type: string; text?: string }>) {
  return {
    getItem(id: string) {
      return items[id] as ReturnType<import('../src/lib/transcriptStore.js').TranscriptStore['getItem']>;
    },
  };
}

test('parseGoalCommand extracts objective and ignores non-goal prompts', () => {
  assert.deepEqual(parseGoalCommand('hello world'), { matched: false, objective: '' });
  assert.deepEqual(parseGoalCommand('/goal Ship v0.1.90 cleanly\nextra line'), {
    matched: true,
    objective: 'Ship v0.1.90 cleanly extra line',
  });
  assert.deepEqual(parseGoalCommand('<environment_context>x</environment_context>/goal'), {
    matched: true,
    objective: '',
  });
});

test('extractGoalFromTurns reads newest user /goal message via TranscriptStore.getItem', () => {
  const structure: TurnView[] = [
    { id: 't1', itemIds: ['u1', 'a1'] } as TurnView,
    { id: 't2', itemIds: ['u2', 'a2'] } as TurnView,
    { id: 't3', itemIds: ['u3', 'a3'] } as TurnView,
  ];
  const store = createFakeStore({
    u1: { type: 'userMessage', text: '/goal First goal' },
    a1: { type: 'agentMessage', text: '/goal should be ignored from agent' },
    u2: { type: 'UserMessage', text: '/goal Second active goal' },
    a2: { type: 'agentMessage', text: 'working' },
    u3: { type: 'userMessage', text: 'continue please' },
    a3: { type: 'agentMessage', text: 'still working' },
  });

  const extracted = extractGoalFromTurns(structure, store);
  assert.ok(extracted);
  assert.equal(extracted.turnId, 't2');
  assert.equal(extracted.objective, 'Second active goal');
  assert.equal(extracted.turnsSinceGoal, 2);
});

test('deriveGoalBannerState handles running, paused, idle, dismissed, and optimistic states', () => {
  const structure: TurnView[] = [{ id: 't1', itemIds: ['u1'] } as TurnView];
  const store = createFakeStore({
    u1: { type: 'userMessage', text: '/goal Refactor search pipeline' },
  });

  const running = deriveGoalBannerState({
    userId: 'u',
    hostId: 'h',
    sessionId: 's',
    running: true,
    structure,
    store,
    override: null,
  });
  assert.equal(running.visible, true);
  assert.equal(running.status, 'running');
  assert.equal(running.canPause, true);
  assert.equal(running.canContinue, false);

  const paused = deriveGoalBannerState({
    userId: 'u',
    hostId: 'h',
    sessionId: 's',
    running: false,
    structure,
    store,
    override: {
      paused: true,
      dismissedTurnId: null,
      optimisticObjective: null,
      optimisticAt: null,
      updatedAt: 1,
    },
  });
  assert.equal(paused.visible, true);
  assert.equal(paused.status, 'paused');
  assert.equal(paused.canContinue, true);
  assert.equal(paused.canPause, false);

  const idle = deriveGoalBannerState({
    userId: 'u',
    hostId: 'h',
    sessionId: 's',
    running: false,
    structure,
    store,
    override: null,
  });
  assert.equal(idle.visible, true);
  assert.equal(idle.status, 'idle');
  assert.equal(idle.canContinue, true);

  const dismissed = deriveGoalBannerState({
    userId: 'u',
    hostId: 'h',
    sessionId: 's',
    running: false,
    structure,
    store,
    override: {
      paused: false,
      dismissedTurnId: 't1',
      optimisticObjective: null,
      optimisticAt: null,
      updatedAt: 2,
    },
  });
  assert.equal(dismissed.visible, false);

  const optimistic = deriveGoalBannerState({
    userId: 'u',
    hostId: 'h',
    sessionId: 's',
    running: true,
    structure: [],
    store: createFakeStore({}),
    override: {
      paused: false,
      dismissedTurnId: null,
      optimisticObjective: 'Bootstrap goal',
      optimisticAt: Date.now(),
      updatedAt: Date.now(),
    },
  });
  assert.equal(optimistic.visible, true);
  assert.equal(optimistic.objective, 'Bootstrap goal');
});

test('buildGoalContinuePrompt formats localized follow-up prompts', () => {
  assert.equal(
    buildGoalContinuePrompt('Finish PR #704', 'zh-CN'),
    '请继续推进当前 /goal 目标：Finish PR #704',
  );
  assert.equal(
    buildGoalContinuePrompt('Finish PR #704', 'en-US'),
    'Please continue working toward the current /goal: Finish PR #704',
  );
});

test('16-goal-banner.css uses zero literal hex or rgb/rgba colors', () => {
  const cssPath = path.resolve(import.meta.dirname, '../src/styles/components/16-goal-banner.css');
  const css = fs.readFileSync(cssPath, 'utf8');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, 'unexpected hex color in 16-goal-banner.css');
  assert.equal(/\brgba?\s*\(/i.test(css), false, 'unexpected rgb/rgba color in 16-goal-banner.css');
});
