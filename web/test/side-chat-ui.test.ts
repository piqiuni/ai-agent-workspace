import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import type { Host, SessionSummary } from '../src/lib/api';
import { loadCss } from './cssStyles';

Object.assign(globalThis, { React });
setLocale('en-US');

const { SideChatDialog } = await import('../src/components/SideChatDialog');

const host: Host = {
  id: 'side-chat-host',
  name: 'Local',
  kind: 'local',
  status: 'online',
  enabled: true,
  providers: ['codex', 'claude-code', 'agy'],
};
const source: SessionSummary = {
  id: 'parent',
  title: 'Parent conversation',
  cwd: '/workspace/side',
  nativeProjectId: null,
  projectId: null,
  source: 'codex',
  updatedAt: Date.now(),
  createdAt: Date.now(),
  status: 'idle',
  model: 'gpt-6.2-sol',
  reasoningEffort: 'medium',
  preview: null,
  liveOwner: null,
  ownership: 'unknown',
  rolloutPath: null,
  provider: 'codex',
  nativeId: 'parent-thread',
  hostId: host.id,
  workspaceId: 'workspace-id',
  identityKey: 'conversation:v1:["codex","default","side-chat-host","parent-thread"]',
};

test('side chat dialog exposes bounded storage, model, and effort controls', () => {
  const html = renderToStaticMarkup(
    createElement(SideChatDialog, {
      source,
      sourceHostId: host.id,
      hosts: [host],
      onClose: () => {},
      onCreated: () => {},
    }),
  );
  assert.match(html, /id="side-chat-title"/);
  assert.match(html, /Reference only:/);
  assert.match(html, /id="side-chat-storage"/);
  assert.match(html, /Temporary/);
  assert.match(html, /Persistent/);
  assert.match(html, /id="side-chat-model"/);
  assert.match(html, /id="side-chat-effort"/);
  assert.match(html, /Read-only boundary; parent permissions are not widened\./);
  assert.doesNotMatch(html, /id="side-chat-initial"/);
  assert.match(html, /data-split-mode=|class="dialog-layer"/);
});

test('Claude side chat requires its first native-fork message', () => {
  const html = renderToStaticMarkup(
    createElement(SideChatDialog, {
      source: { ...source, provider: 'claude-code', nativeId: 'claude-parent' },
      sourceHostId: host.id,
      hosts: [host],
      onClose: () => {},
      onCreated: () => {},
    }),
  );
  assert.match(html, /id="side-chat-initial"/);
  assert.match(html, /Claude Code needs this first message/);
  assert.match(html, /disabled=""/);
});

test('side chat layout keeps long values inside their rows at desktop and narrow widths', () => {
  const css = loadCss('components/70-side-chat.css');
  assert.match(css, /grid-template-columns:\s*minmax\(0,\s*1fr\)\s+auto/);
  assert.match(css, /@media \(max-width:\s*720px\)/);
  assert.match(css, /text-overflow:\s*ellipsis/);
  assert.match(css, /overflow:\s*hidden/);
});
