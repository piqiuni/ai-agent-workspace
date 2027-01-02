import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

Object.assign(globalThis, { React });

import { setLocale } from '../src/i18n/store';
import { composer as enComposer } from '../src/i18n/locales/en-US/composer';
import { composer as zhComposer } from '../src/i18n/locales/zh-CN/composer';
import { AgentMessageDialog } from '../src/components/composer/AgentMessageDialog';
import { ComposerMentionChipBar } from '../src/components/composer/ComposerMentionChipBar';
import { agentMessagesApi } from '../src/lib/api/agentMessages';
import type { MentionCitation } from '../src/lib/api';
import {
  AGENT_MESSAGE_TEXT_MAX_BYTES,
  agentMessageTextBytes,
  clearPendingAgentMessageAttempt,
  preparePendingAgentMessageAttempt,
  type AgentMessageAttemptStorage,
} from '../src/lib/agentMessageAttempt';

const here = path.dirname(fileURLToPath(import.meta.url));
const cssPath = path.resolve(here, '../src/styles/components/94-agent-messages.css');

function hostCitation(): MentionCitation {
  return {
    snapshotId: 'snapshot-host',
    readOnly: true,
    snapshotState: 'live',
    capturedAt: 1,
    frozenAt: null,
    identity: {
      providerId: 'codex',
      hostId: 'remote-host',
      nativeId: 'aggregate:host:remote-host',
      providerInstanceId: 'default',
    },
    identityKey: 'aggregate-host',
    source: {
      providerId: 'codex',
      hostId: 'remote-host',
      hostName: 'Remote Host',
      nativeId: 'aggregate:host:remote-host',
      href: '/api/hosts/remote-host/sessions',
    },
    summary: {
      title: '@host:Remote Host',
      preview: 'Latest activity',
      workspaceId: null,
      updatedAt: 1,
      status: 'ready',
    },
    turns: [],
    items: [],
    text: 'Latest activity',
    truncated: false,
    omittedItemIds: [],
  };
}

test('agent message UI is a live delivery surface and @host remains visibly read-only', () => {
  setLocale('en-US');
  const dialog = renderToStaticMarkup(createElement(AgentMessageDialog, {
    defaultHostId: 'remote-host',
    initialOpen: true,
  }));
  assert.match(dialog, /role="dialog"/);
  assert.match(dialog, /Message agent/);
  assert.match(dialog, /Live/);
  assert.match(dialog, />Queue</);
  assert.match(dialog, />Steer</);
  assert.match(dialog, />Interrupt</);
  assert.match(dialog, /aria-label="Message a remote agent"/);

  const mention = renderToStaticMarkup(createElement(ComposerMentionChipBar, {
    citations: [{
      identityKey: 'aggregate-host',
      hostName: 'Remote Host',
      citation: hostCitation(),
    }],
  }));
  assert.match(mention, /read-only context/);
  assert.doesNotMatch(mention, /live delivery/i);
});

test('agent message API URL keeps message identity, cursor, and connection epoch explicit', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const url = agentMessagesApi.streamUrl(id, {
    cursor: 12,
    connectionEpoch: 'epoch:one',
  });
  assert.equal(
    url,
    `/api/agent-messages/${id}/events?follow=1&cursor=12&connectionEpoch=epoch%3Aone`,
  );
});

test('agent message retries retain one request identity until success or payload change', async () => {
  const values = new Map<string, string>();
  const storage: AgentMessageAttemptStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: (key) => { values.delete(key); },
  };
  const input = {
    target: {
      userId: 'user-1',
      hostId: 'host-1',
      providerId: 'codex' as const,
      providerInstanceId: 'default',
      sessionId: 'session-1',
      agentGeneration: 'generation-1',
    },
    mode: 'queue' as const,
    text: 'retry exactly once',
  };
  const first = await preparePendingAgentMessageAttempt(input, null, storage);
  const retry = await preparePendingAgentMessageAttempt(input, first.pending, storage);
  assert.equal(retry.reused, true);
  assert.equal(retry.pending.messageId, first.pending.messageId);

  const reloaded = await preparePendingAgentMessageAttempt(input, null, storage);
  assert.equal(reloaded.reused, true);
  assert.equal(reloaded.pending.messageId, first.pending.messageId);

  const changed = await preparePendingAgentMessageAttempt(
    { ...input, text: 'changed payload' },
    first.pending,
    storage,
  );
  assert.equal(changed.reused, false);
  assert.notEqual(changed.pending.messageId, first.pending.messageId);
  clearPendingAgentMessageAttempt(storage);
  assert.equal(values.size, 0);
});

test('agent message validation counts UTF-8 bytes rather than UTF-16 code units', () => {
  const text = '汉'.repeat(30_000);
  assert.ok(text.length < AGENT_MESSAGE_TEXT_MAX_BYTES);
  assert.ok(agentMessageTextBytes(text) > AGENT_MESSAGE_TEXT_MAX_BYTES);
});

test('agent message i18n and CSS contracts remain synchronized and theme-only', () => {
  for (const key of Object.keys(enComposer)) {
    if (key.startsWith('composer.agentMessage.')) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(zhComposer, key),
        true,
        `missing zh-CN key ${key}`,
      );
    }
  }
  const css = fs.readFileSync(cssPath, 'utf8');
  assert.equal(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i.test(css), false);
  assert.match(css, /@media \(max-width: 640px\)/);
  assert.match(css, /\.agent-message-dialog\s*\{/);
});
