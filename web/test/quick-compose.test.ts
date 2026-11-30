import assert from 'node:assert/strict';
import test from 'node:test';

import type { HostProviderCapability } from '../src/lib/api';
import { quickComposeCanSend } from '../src/lib/quickCompose';

const descriptor = (
  provider: HostProviderCapability['provider'],
  send: HostProviderCapability['capabilities']['send'],
): HostProviderCapability => ({
  hostId: 'host-1',
  provider,
  availability: 'available',
  runtimeStatus: 'online',
  version: null,
  probe: null,
  capabilities: {
    discover: 'supported',
    read: 'supported',
    stream: 'supported',
    send,
    interrupt: 'unsupported',
    approval: 'unsupported',
    fork: 'unsupported',
    slash: 'unknown',
    mention: 'unknown',
    terminal: 'unsupported',
  },
});

test('quick compose only sends through an explicitly supported Codex or AGY adapter', () => {
  assert.equal(quickComposeCanSend('codex', descriptor('codex', 'supported')), true);
  assert.equal(quickComposeCanSend('agy', descriptor('agy', 'supported')), true);
  assert.equal(quickComposeCanSend('codex', descriptor('codex', 'unknown')), false);
  assert.equal(quickComposeCanSend('codex', descriptor('agy', 'supported')), false);
  assert.equal(quickComposeCanSend('claude-code', descriptor('claude-code', 'supported')), false);
  assert.equal(quickComposeCanSend(undefined, undefined), false);
});
