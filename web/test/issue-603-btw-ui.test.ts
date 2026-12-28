import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import { parseBtwSlashCommand } from '../src/lib/inputSemantics';
import {
  getDefaultShortcutCombo,
  getShortcutDefinition,
} from '../src/lib/customShortcuts';
import { loadCss } from './cssStyles';

Object.assign(globalThis, { React });

const { BtwSideChatPanel } = await import('../src/components/BtwSideChatPanel');
const { Composer } = await import('../src/components/Composer');
const { ModelChatSection } = await import('../src/views/models/ModelChatSection');

test('parseBtwSlashCommand parses bare /btw and /btw questions without matching unrelated text', () => {
  assert.equal(parseBtwSlashCommand('/btw'), '');
  assert.equal(parseBtwSlashCommand('   /btw   '), '');
  assert.equal(parseBtwSlashCommand('/btw what does line 12 do?'), 'what does line 12 do?');
  assert.equal(parseBtwSlashCommand('/BTW multi\nline question'), 'multi\nline question');
  assert.equal(parseBtwSlashCommand('/btwise no'), null);
  assert.equal(parseBtwSlashCommand('explain /btw please'), null);
  assert.equal(parseBtwSlashCommand('/compact'), null);
});

test('btw-side-chat shortcut uses Alt+B and does not collide with fork (Ctrl+Shift+B)', () => {
  assert.equal(getDefaultShortcutCombo('btw-side-chat'), 'Alt+B');
  assert.equal(getDefaultShortcutCombo('fork'), 'Ctrl+Shift+B');
  const def = getShortcutDefinition('btw-side-chat');
  assert.ok(def);
  assert.equal(def.customizable, true);
});

test('BtwSideChatPanel renders honest native vs context badges in en-US and zh-CN', () => {
  setLocale('en-US');
  const nativeHtml = renderToStaticMarkup(
    createElement(BtwSideChatPanel, {
      open: true,
      parentTitle: 'Refactor parser',
      sideChat: {
        id: 'rel-1',
        parentConversationId: 'conversation:v1:["codex","default","h1","p1"]',
        childConversationId: 'conversation:v1:["codex","default","h1","c1"]',
        providerId: 'codex',
        hostId: 'h1',
        workspaceId: 'w1',
        forkKind: 'native',
        executionMode: 'native',
        fallbackReason: null,
        canKeepPersistent: false,
        storage: 'ephemeral',
        requestedStorage: 'ephemeral',
        storageDowngraded: false,
        boundary: { at: 1, sourceTurnId: null, sourceItems: 1, digest: 'abc', executionMode: 'native' },
        status: 'ready',
        model: null,
        reasoningEffort: null,
        permission: 'readonly',
        parentStatus: 'running',
        childStatus: 'idle',
        error: null,
        createdAt: 1,
        updatedAt: 1,
        closedAt: null,
      },
      executionMode: 'native',
      fallbackReason: null,
      messages: [
        { id: 'u1', role: 'user', text: 'Quick check?', createdAt: 1, status: 'done' },
        { id: 'a1', role: 'assistant', text: '**Yes**, safe.', createdAt: 2, status: 'done' },
      ],
      executors: [
        {
          id: 'ep1',
          displayName: 'Local',
          protocol: 'openai-compatible-chat',
          networkClass: 'loopback',
          authMode: 'none',
          enabled: true,
          credentialConfigured: false,
          available: true,
          models: [{ modelId: 'mini', source: 'manual', streaming: 'supported' }],
        },
      ],
      selectedDirectModel: null,
      busy: false,
      running: false,
      error: '',
      onSelectDirectModel: () => {},
      onSend: () => {},
      onInterrupt: () => {},
      onClose: () => {},
    }),
  );
  assert.match(nativeHtml, /data-testid="btw-side-chat-panel"/);
  assert.match(nativeHtml, /Native fork/);
  assert.match(nativeHtml, /Read-only/);
  assert.match(nativeHtml, /Copy answer/);
  assert.match(nativeHtml, /Local · mini/);
  assert.doesNotMatch(nativeHtml, /data-testid="btw-fallback-note"/);

  setLocale('zh-CN');
  const contextHtml = renderToStaticMarkup(
    createElement(BtwSideChatPanel, {
      open: true,
      parentTitle: '重构解析器',
      sideChat: null,
      executionMode: 'context_direct_model',
      fallbackReason: 'parent_busy',
      messages: [],
      executors: [],
      selectedDirectModel: null,
      busy: false,
      running: false,
      error: '',
      onSelectDirectModel: () => {},
      onSend: () => {},
      onInterrupt: () => {},
      onClose: () => {},
    }),
  );
  assert.match(contextHtml, /只读上下文快照/);
  assert.match(contextHtml, /只读隔离/);
  assert.match(contextHtml, /母会话正在运行/);
  assert.match(contextHtml, /data-testid="btw-fallback-note"/);
});

test('Composer and ModelChatSection expose /btw trigger even while running', () => {
  setLocale('en-US');
  const composerHtml = renderToStaticMarkup(
    createElement(Composer, {
      userId: 'u1',
      hostId: 'h1',
      sessionId: 's1',
      provider: 'claude-code',
      running: true,
      activeTurnId: 't1',
      onTriggerBtw: () => {},
    }),
  );
  assert.match(composerHtml, /data-testid="composer-btw-trigger"/);
  assert.doesNotMatch(composerHtml, /data-testid="composer-btw-trigger"[^>]*disabled=""/);

  const modelHtml = renderToStaticMarkup(
    createElement(ModelChatSection, {
      chats: [{ id: 'c1', title: 'Chat', preview: 'hi', assistantId: null, createdAt: 1, updatedAt: 1 }],
      selectedChatId: 'c1',
      choices: [{ value: 'ep::m', endpointId: 'ep', modelId: 'm', label: 'Local · m' }],
      selectedModel: 'ep::m',
      selectedAssistantId: '',
      assistants: [],
      snapshot: {
        chat: { id: 'c1', title: 'Chat', assistantId: null, createdAt: 1, updatedAt: 1 },
        messages: [],
        attempts: [
          {
            id: 'att1',
            chatId: 'c1',
            userMessageId: 'u1',
            assistantMessageId: 'a1',
            endpointId: 'ep',
            modelId: 'm',
            state: 'in_flight',
            cancelRequested: false,
            errorCode: null,
            usage: null,
            createdAt: 1,
            startedAt: 1,
            settledAt: null,
          },
        ],
      },
      activeAttempt: {
        id: 'att1',
        chatId: 'c1',
        userMessageId: 'u1',
        assistantMessageId: 'a1',
        endpointId: 'ep',
        modelId: 'm',
        state: 'in_flight',
        cancelRequested: false,
        errorCode: null,
        usage: null,
        createdAt: 1,
        startedAt: 1,
        settledAt: null,
      },
      input: '/btw test',
      sending: false,
      onNewChat: () => {},
      onSelectChat: () => {},
      onModelChange: () => {},
      onAssistantChange: () => {},
      onDeleteChat: () => {},
      onSend: () => {},
      onStop: () => {},
      onInputChange: () => {},
      onTriggerBtw: () => {},
    }),
  );
  assert.match(modelHtml, /data-testid="models-btw-trigger"/);
  assert.doesNotMatch(modelHtml, /<textarea[^>]*disabled=""/);
});

test('70-side-chat.css uses only token colors with zero raw literals', () => {
  const css = loadCss('components/70-side-chat.css');
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/);
  assert.doesNotMatch(css, /\b(?:rgb|rgba|hsl|hsla)\s*\(/i);
});
