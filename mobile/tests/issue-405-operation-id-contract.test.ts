import assert from 'node:assert/strict';
import test from 'node:test';
import { validateRequest } from '../../packages/mobile-contracts/src/validators';
import {
  createMobileOperationId,
  createMobileOperationRequest,
  createMobileOperationUuid,
  isMobileOperationId,
  isValidMobileOperationRequest,
} from '../src/shared/mobileOperationIds';

test('shared mobile requests use generated UUIDs accepted by mobile-protocol-v1', () => {
  const request = createMobileOperationRequest('models.chat.send', {
    chatId: null,
    content: 'hello',
  });

  assert.equal(isMobileOperationId(request.requestId), true);
  assert.equal(isMobileOperationId(request.operationId), true);
  assert.equal(isValidMobileOperationRequest(request), true);
  assert.equal(validateRequest(request).ok, true);
  assert.doesNotMatch(request.operationId, /^mobile-(?:chat|op)-/);
});

test('mobile UUID fallback uses cryptographic random bytes and RFC 4122 v4 bits', () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  try {
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: {
        getRandomValues(target: Uint8Array): Uint8Array {
          for (let index = 0; index < target.length; index += 1) target[index] = index;
          return target;
        },
      },
    });
    assert.equal(
      createMobileOperationUuid(),
      '00010203-0405-4607-8809-0a0b0c0d0e0f',
    );
    assert.equal(isMobileOperationId(createMobileOperationId()), true);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'crypto', descriptor);
    else Reflect.deleteProperty(globalThis, 'crypto');
  }
});

test('mobile UUID generation fails closed without a secure random source', () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  try {
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: {},
    });
    assert.throws(() => createMobileOperationId(), /secure_random_unavailable/);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'crypto', descriptor);
    else Reflect.deleteProperty(globalThis, 'crypto');
  }
});

test('mobile-contract validator rejects legacy operation IDs', () => {
  const request = {
    ...createMobileOperationRequest('models.chat.send', {}),
    operationId: 'mobile-chat-legacy',
  };
  assert.equal(isValidMobileOperationRequest(request), false);
  assert.equal(validateRequest(request).ok, false);
});
