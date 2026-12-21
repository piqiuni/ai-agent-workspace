import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  DEFAULT_MAX_JSON_DEPTH,
  DEFAULT_MAX_JSON_STRING_LENGTH,
  validateRequest,
} from '@sovrel/mobile-contracts';
import { installExpoCryptoRuntime } from '../src/shared/expoCryptoRuntime';
import { ComposerOperationIdAllocator } from '../src/features/composer/composerOperationIds';
import {
  createMobileOperationId,
  createMobileOperationRequest,
  createMobileOperationUuid,
  isMobileOperationId,
  isValidMobileOperationRequest,
  setMobileOperationUuidSource,
} from '../src/shared/mobileOperationIds';

function requestWithParams(params: Readonly<Record<string, unknown>>) {
  return {
    v: 1 as const,
    type: 'request' as const,
    requestId: createMobileOperationUuid(),
    method: 'models.chat.send',
    operationId: createMobileOperationUuid(),
    params,
  };
}

function nestedObject(depth: number): unknown {
  let value: unknown = 'leaf';
  for (let index = 0; index < depth; index += 1) value = { child: value };
  return value;
}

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
  setMobileOperationUuidSource(null);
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
  setMobileOperationUuidSource(null);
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

test('Expo native randomUUID source is used ahead of Node/global crypto', () => {
  let calls = 0;
  try {
    installExpoCryptoRuntime(() => ({
      randomUUID: () => {
        calls += 1;
        return 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
      },
    }));
    assert.equal(
      createMobileOperationUuid(),
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    );
    assert.equal(calls, 1);
  } finally {
    setMobileOperationUuidSource(null);
  }
});

test('production mobile entry declares and installs the Expo cryptographic runtime', () => {
  const packageJson = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { dependencies?: Record<string, string> };
  const layout = readFileSync(new URL('../app/_layout.tsx', import.meta.url), 'utf8');
  const runtime = readFileSync(
    new URL('../src/shared/expoCryptoRuntime.ts', import.meta.url),
    'utf8',
  );
  const generator = readFileSync(
    new URL('../src/shared/mobileOperationIds.ts', import.meta.url),
    'utf8',
  );

  assert.match(packageJson.dependencies?.['expo-crypto'] ?? '', /^~58\.0\./);
  assert.match(layout, /installExpoCryptoRuntime\(\)/);
  assert.match(runtime, /require\('expo-crypto'\)/);
  assert.match(runtime, /randomUUID\.call/);
  assert.doesNotMatch(`${runtime}\n${generator}`, /Math\.random/);
});

test('missing Expo native crypto is caught at install and fails closed before sending', () => {
  setMobileOperationUuidSource(null);
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  try {
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: {} });
    assert.doesNotThrow(() =>
      installExpoCryptoRuntime(() => {
        throw new Error('native module unavailable');
      }),
    );
    assert.throws(() => createMobileOperationId(), /secure_random_unavailable/);
  } finally {
    setMobileOperationUuidSource(null);
    if (descriptor) Object.defineProperty(globalThis, 'crypto', descriptor);
    else Reflect.deleteProperty(globalThis, 'crypto');
  }
});

test('mobile request validation matches shared contract JSON depth and string boundaries', () => {
  const withinDepth = requestWithParams({
    value: nestedObject(DEFAULT_MAX_JSON_DEPTH - 1),
  });
  const beyondDepth = requestWithParams({
    value: nestedObject(DEFAULT_MAX_JSON_DEPTH),
  });
  const withinString = requestWithParams({
    value: 'x'.repeat(DEFAULT_MAX_JSON_STRING_LENGTH),
  });
  const beyondString = requestWithParams({
    value: 'x'.repeat(DEFAULT_MAX_JSON_STRING_LENGTH + 1),
  });

  for (const [request, expected] of [
    [withinDepth, true],
    [beyondDepth, false],
    [withinString, true],
    [beyondString, false],
  ] as const) {
    assert.equal(validateRequest(request).ok, expected);
    assert.equal(isValidMobileOperationRequest(request), expected);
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

test('default Composer send/interrupt IDs validate and cancel keeps the original ID', () => {
  const allocator = new ComposerOperationIdAllocator();
  const sendId = allocator.next();
  const interruptId = allocator.next();
  const cancelId = sendId;

  assert.equal(isMobileOperationId(sendId), true);
  assert.equal(isMobileOperationId(interruptId), true);
  assert.notEqual(sendId, interruptId);

  for (const [method, operationId] of [
    ['sessions.send', sendId],
    ['sessions.interrupt', interruptId],
    ['operations.cancel', cancelId],
  ] as const) {
    const request = {
      ...createMobileOperationRequest(method, {}),
      operationId,
    };
    assert.equal(validateRequest(request).ok, true);
  }
});
