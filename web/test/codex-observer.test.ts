import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CODEX_OBSERVER_PROTOCOL,
  CODEX_OBSERVER_REPLAY_CAPACITY,
  isCodexObserverDescriptor,
  isCodexObservedEvent,
  projectObserverActivity,
} from '../src/lib/codexObserver';

const descriptor = {
  hostId: 'host-1',
  descriptor: {
    version: CODEX_OBSERVER_PROTOCOL,
    readMethods: ['initialize', 'thread/list', 'thread/read', 'thread/loaded/list'],
    observedNotifications: ['turn/started', 'turn/completed', 'item/started', 'item/completed'],
    writeMethods: ['thread/start', 'thread/fork', 'turn/start', 'turn/interrupt'],
    observationMode: 'read_only',
  },
  replay: 'bounded',
  replayCapacity: CODEX_OBSERVER_REPLAY_CAPACITY,
  cursorScope: 'host-connection',
  replayStatus: 'initial',
};

test('accepts only the frozen observer descriptor', () => {
  assert.equal(isCodexObserverDescriptor(descriptor), true);
  assert.equal(isCodexObserverDescriptor({
    ...descriptor,
    descriptor: { ...descriptor.descriptor, writeMethods: ['turn/start'] },
  }), false);
  assert.equal(isCodexObserverDescriptor({
    ...descriptor,
    replayStatus: 'unknown',
  }), false);
});

test('accepts only known turn/item observer events', () => {
  assert.equal(isCodexObservedEvent({
    protocol: CODEX_OBSERVER_PROTOCOL,
    kind: 'turn',
    method: 'turn/completed',
    threadId: 'thread-1',
    turnId: 'turn-1',
    itemId: null,
    status: 'completed',
    itemType: null,
    errorCode: null,
    error: null,
    at: 123,
  }), true);
  assert.equal(isCodexObservedEvent({
    protocol: CODEX_OBSERVER_PROTOCOL,
    kind: 'turn',
    method: 'item/completed',
    threadId: 'thread-1',
    turnId: 'turn-1',
    itemId: null,
    status: 'completed',
    itemType: null,
    errorCode: null,
    error: null,
    at: 123,
  }), false);
});

test('projects a read-only observer event without exposing write controls', () => {
  const activity = projectObserverActivity({
    protocol: CODEX_OBSERVER_PROTOCOL,
    kind: 'turn',
    method: 'turn/completed',
    threadId: 'thread-1',
    turnId: 'turn-1',
    itemId: null,
    status: 'completed',
    itemType: null,
    errorCode: null,
    error: null,
    at: 123,
  });
  assert.deepEqual(activity, {
    threadId: 'thread-1',
    turnId: 'turn-1',
    status: 'completed',
    itemType: null,
    error: null,
    at: 123,
  });
});
