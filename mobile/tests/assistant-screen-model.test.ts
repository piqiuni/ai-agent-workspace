import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDirectAssistantScreenModel } from '../src/features/models/assistantScreenModel';

const BASE = {
  sourceMode: 'real-ready' as const,
  phase: 'ready' as const,
  attemptState: null,
  errorCode: null,
  pendingOperation: false,
  hasSelectedModel: true,
  draft: 'edited message',
};

test('rejected send keeps the assistant editable and visible for a new explicit send', () => {
  const screen = buildDirectAssistantScreenModel({
    ...BASE,
    errorCode: 'model_send_rejected',
  });
  assert.equal(screen.editable, true);
  assert.equal(screen.canSend, true);
  assert.equal(screen.showRecovery, false);
  assert.equal(screen.errorNotice, 'rejected');
});

test('unknown outcomes still require recovery instead of offering another send', () => {
  const screen = buildDirectAssistantScreenModel({
    ...BASE,
    phase: 'error',
    errorCode: 'model_send_outcome_unknown',
    pendingOperation: true,
  });
  assert.equal(screen.editable, false);
  assert.equal(screen.canSend, false);
  assert.equal(screen.showRecovery, true);
  assert.equal(screen.recoveryNotice, 'outcomeUnknown');
  assert.equal(screen.recoveryAction, 'checkStatus');
  assert.equal(screen.errorNotice, 'outcomeUnknown');
  assert.equal(screen.terminalGuidance, null);
});

test('offline state keeps editing and sending disabled while recovery remains available', () => {
  const screen = buildDirectAssistantScreenModel({
    ...BASE,
    phase: 'offline',
    errorCode: 'model_stream_offline',
  });
  assert.equal(screen.editable, false);
  assert.equal(screen.canSend, false);
  assert.equal(screen.showRecovery, true);
  assert.equal(screen.recoveryNotice, 'offline');
  assert.equal(screen.recoveryAction, 'resume');
  assert.equal(screen.errorNotice, null);
});

test('exhausted in-progress polling exposes a locked manual status check', () => {
  const screen = buildDirectAssistantScreenModel({
    ...BASE,
    phase: 'error',
    errorCode: 'model_operation_in_progress',
    pendingOperation: true,
  });
  assert.equal(screen.editable, false);
  assert.equal(screen.canSend, false);
  assert.equal(screen.showRecovery, true);
  assert.equal(screen.recoveryNotice, 'inProgress');
  assert.equal(screen.recoveryAction, 'checkStatus');
  assert.equal(screen.errorNotice, 'inProgress');
});

test('terminal authorization sources show guidance without recovery or send actions', () => {
  for (const [reason, guidance] of [
    ['revoked', 'revoked'],
    ['auth-rejected', 'authRejected'],
    ['incompatible', 'incompatible'],
  ] as const) {
    const screen = buildDirectAssistantScreenModel({
      ...BASE,
      sourceMode: 'real-not-ready',
      sourceReason: reason,
      phase: 'offline',
      errorCode: 'gateway_not_ready',
    });
    assert.equal(screen.editable, false);
    assert.equal(screen.canSend, false);
    assert.equal(screen.showRecovery, false);
    assert.equal(screen.recoveryAction, null);
    assert.equal(screen.terminalGuidance, guidance);
  }
});
