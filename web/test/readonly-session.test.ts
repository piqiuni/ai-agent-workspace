import assert from 'node:assert/strict';
import test from 'node:test';
import type { SessionSummary } from '../src/lib/api';
import {
  buildReadonlyContinuationContext,
  isExternalBusySession,
  isLocalAgySession,
  isPaseoSession,
  isReadonlyMirrorSession,
  readonlyMirrorKind,
  sessionInteractionMode,
} from '../src/lib/readonlySession';
import { TranscriptStore } from '../src/lib/transcriptStore';

function sampleSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'paseo:agent-123',
    title: 'Inspect 3DPrint desk model',
    cwd: 'C:\\Projects\\3DPrint',
    nativeProjectId: null,
    projectId: null,
    source: 'paseo',
    updatedAt: 1_765_000_000_000,
    createdAt: 1_765_000_000_000,
    status: 'idle',
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
    preview: 'Inspect 3DPrint desk model',
    liveOwner: null,
    ownership: 'linked-readonly',
    provider: 'agy',
    paseoProvider: 'antigravity',
    ...overrides,
  };
}

test('readonlyMirrorKind distinguishes Paseo mirrors, local AGY transcripts, and live sessions', () => {
  const paseo = sampleSession();
  assert.equal(isPaseoSession(paseo.id, paseo), true);
  assert.equal(isLocalAgySession(paseo.id, paseo), false);
  assert.equal(readonlyMirrorKind(paseo.id, paseo), 'paseo');
  assert.equal(isReadonlyMirrorSession(paseo.id, paseo), true);
  assert.equal(sessionInteractionMode(paseo.id, paseo), 'paseo-mirror');

  const localAgy = sampleSession({
    id: 'agy:11111111-2222-4333-8444-555555555555',
    source: 'agy-local',
    ownership: 'native-external',
    paseoProvider: null,
  });
  assert.equal(isPaseoSession(localAgy.id, localAgy), false);
  assert.equal(isLocalAgySession(localAgy.id, localAgy), true);
  assert.equal(readonlyMirrorKind(localAgy.id, localAgy), 'agy-local');
  assert.equal(isReadonlyMirrorSession(localAgy.id, localAgy), false);
  assert.equal(sessionInteractionMode(localAgy.id, localAgy), 'agy-local-direct');

  const busyLocalAgy = sampleSession({
    id: 'agy:11111111-2222-4333-8444-555555555555',
    source: 'agy-local',
    ownership: 'native-external',
    status: 'running',
    liveOwner: 'external',
    externalBusy: true,
    externalActivity: {
      source: 'agy-transcript',
      observedAt: Date.now() - 500,
      expiresAt: Date.now() + 9_500,
    },
    originSource: 'paseo',
    paseoProvider: 'antigravity',
  });
  assert.equal(isExternalBusySession(busyLocalAgy.id, busyLocalAgy), true);
  assert.equal(sessionInteractionMode(busyLocalAgy.id, busyLocalAgy), 'external-busy');

  const liveAgy = sampleSession({
    id: 'agy:11111111-2222-4333-8444-555555555555',
    source: 'agy',
    ownership: 'hub-owned',
  });
  assert.equal(readonlyMirrorKind(liveAgy.id, liveAgy), null);
  assert.equal(isReadonlyMirrorSession(liveAgy.id, liveAgy), false);
  assert.equal(sessionInteractionMode(liveAgy.id, liveAgy), null);

  const liveCodex = sampleSession({
    id: '019a1111-2222-7333-8444-555566667777',
    source: 'codex',
    provider: 'codex',
  });
  assert.equal(readonlyMirrorKind(liveCodex.id, liveCodex), null);
  assert.equal(sessionInteractionMode(liveCodex.id, liveCodex), null);
});

test('buildReadonlyContinuationContext formats bounded user/assistant context for continuation', () => {
  const store = new TranscriptStore();
  store.reset([
    {
      id: 'turn-1',
      status: 'completed',
      startedAt: 1_765_000_000_000,
      completedAt: 1_765_000_010_000,
      items: [
        { id: 'i1', type: 'userMessage', text: 'Check desk height and legs' },
        { id: 'i2', type: 'reasoning', text: 'Internal thought skipped from summary' },
        { id: 'i3', type: 'agentMessage', text: 'Desk height is 75cm and looks balanced.' },
      ],
    },
  ]);

  const summary = buildReadonlyContinuationContext(
    sampleSession(),
    store.getStructure(),
    store,
  );
  assert.ok(summary.includes('Paseo (antigravity)'));
  assert.ok(summary.includes('Inspect 3DPrint desk model'));
  assert.ok(summary.includes('Workspace: C:\\Projects\\3DPrint'));
  assert.ok(summary.includes('[User]\nCheck desk height and legs'));
  assert.ok(summary.includes('[Assistant]\nDesk height is 75cm and looks balanced.'));
  assert.equal(summary.includes('Internal thought skipped'), false);
});
