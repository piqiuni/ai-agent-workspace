import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';

setLocale('en-US');
Object.assign(globalThis, { React });

import {
  configureDesktopBridge,
  createBrowserDesktopBridge,
  createTauriDesktopBridge,
  desktopBridge,
  type DelegationCapabilityIssueInput,
} from '../src/lib/desktop';
const { DelegationCapabilityIssuer, DelegationCapabilityResult, remainingCapabilitySeconds } =
  await import('../src/components/DelegationCapabilityIssuer');

const binding: DelegationCapabilityIssueInput = {
  userId: 'user-1',
  sourceAgentId: 'agent-1',
  sourceHostId: 'host-1',
  sourceSessionId: 'session-1',
};

test('native issuer forwards the exact binding and no authority fields', async () => {
  const calls: { command: string; args?: Record<string, unknown> }[] = [];
  const bridge = createTauriDesktopBridge(async <T>(
    command: string,
    args?: Record<string, unknown>,
  ): Promise<T> => {
    calls.push({ command, args });
    return {
      filePath: 'C:\\data\\agent-capabilities\\a.token',
      nonce: 'a'.repeat(64),
      expiresAt: 2_000,
      aclUnverified: false,
    } as T;
  });
  assert.deepEqual(await bridge.issueDelegationCapability(binding), {
    filePath: 'C:\\data\\agent-capabilities\\a.token',
    nonce: 'a'.repeat(64),
    expiresAt: 2_000,
    aclUnverified: false,
  });
  assert.deepEqual(calls, [
    {
      command: 'issue_delegation_capability',
      args: { binding },
    },
  ]);
});

test('browser bridge exposes no issuer command', async () => {
  const bridge = createBrowserDesktopBridge();
  assert.equal(bridge.issueDelegationCapability, undefined);
  configureDesktopBridge(bridge);
  assert.equal(await desktopBridge.issueDelegationCapability(binding), null);
});

test('native issuer redacts an error payload to a public code', async () => {
  const secret = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const capabilityPath = 'C:\\Users\\admin\\AppData\\Local\\ai-agent-workspace\\hub\\agent-capabilities\\a.token';
  const bridge = createTauriDesktopBridge(async <T>(): Promise<T> => {
    throw { code: 'gateway_control_rejected', secret, filePath: capabilityPath };
  });
  await assert.rejects(
    bridge.issueDelegationCapability(binding),
    (error: Error) =>
      error.message === 'gateway_control_rejected' &&
      !error.message.includes(secret) &&
      !error.message.includes(capabilityPath),
  );
});

test('remote web projection hides the native mint action', () => {
  configureDesktopBridge(createBrowserDesktopBridge());
  const markup = renderToStaticMarkup(
    createElement(DelegationCapabilityIssuer, { binding }),
  );
  assert.equal(markup, '');
  assert.doesNotMatch(markup, /CLI delegate token|Create CLI delegate token/);
});

test('native projection offers the local mint action', () => {
  configureDesktopBridge({
    ...createBrowserDesktopBridge(),
    hasNativeShell: true,
  });
  const markup = renderToStaticMarkup(
    createElement(DelegationCapabilityIssuer, { binding }),
  );
  assert.match(markup, /CLI delegate token/);
  assert.match(markup, /Create CLI delegate token/);
  assert.doesNotMatch(markup, /Confirm|Execute|Dispatch/);
});

test('issued projection shows path, TTL, and copy without decision authority', () => {
  configureDesktopBridge(createBrowserDesktopBridge());
  const now = 1_000_000;
  const markup = renderToStaticMarkup(
    createElement(DelegationCapabilityResult, {
      filePath: 'C:\\data\\agent-capabilities\\a.token',
      expiresAt: now + 60_000,
      now,
      onCopy: () => {},
    }),
  );
  assert.match(markup, /Token file/);
  assert.match(markup, /Expires in 60s/);
  assert.match(markup, /C:\\data\\agent-capabilities\\a\.token/);
  assert.match(markup, /Copy/);
  assert.doesNotMatch(markup, /Confirm|Execute|Dispatch/);
});

test('TTL projection reaches zero at expiry', () => {
  assert.equal(remainingCapabilitySeconds(61_000, 1_000), 60);
  assert.equal(remainingCapabilitySeconds(61_000, 61_000), 0);
  assert.equal(remainingCapabilitySeconds(61_000, 62_000), 0);
});
