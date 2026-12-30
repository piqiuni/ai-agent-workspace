import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { api, type Host, type HostProviderCapability, type ModelInfo } from '../src/lib/api';
import type { KeyValueStore } from '../src/lib/desktop';
import { readComposerDraft, writeComposerDraft } from '../src/lib/composerDraft';
import { pendingMessagesKey } from '../src/components/composer/usePendingMessages';
import { resolveDraftSession, submitDraftSession } from '../src/lib/draftSession';
import {
  clearNewSessionDraft,
  NEW_SESSION_DRAFT_KEY,
  newSessionDraftKey,
  readNewSessionDraft,
  writeNewSessionDraft,
} from '../src/lib/newSessionDraft';
import { providerSelectable } from '../src/lib/providerSelection';
import { ComposerModelEffortPopover } from '../src/components/ComposerModelEffortPopover';
import { DraftComposerOptions } from '../src/components/composer/DraftComposerOptions';
import { HostProviderToggles } from '../src/views/hostDialog/HostProviderToggles';
import { setLocale } from '../src/i18n/store';
import { effectiveHostStatus, hostTrouble } from '../src/lib/environmentsSummary';

setLocale('en-US');

function memoryStore(): KeyValueStore {
  const values = new Map<string, string>();
  return {
    getItem(key) {
      return values.get(key) ?? null;
    },
    setItem(key, value) {
      values.set(key, value);
    },
    removeItem(key) {
      values.delete(key);
    },
  };
}

function host(overrides: Partial<Host> = {}): Host {
  return {
    id: 'host-claude',
    name: 'Claude box',
    kind: 'local',
    enabled: true,
    status: 'online',
    providers: ['claude-code'],
    lastSeenAt: null,
    error: null,
    serverVersion: null,
    ...overrides,
  };
}

const models: ModelInfo[] = [
  {
    id: 'gpt-5',
    displayName: 'GPT-5',
    description: 'Codex fixture',
    isDefault: true,
    defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: ['low', 'medium', 'high'],
  },
];

test('Issue 349: Host Provider switches and selection reasons stay consistent', () => {
  const target = host({ kind: 'ssh', providers: ['claude-code', 'agy'] });
  assert.equal(providerSelectable(target, 'claude-code', [], 'turn-resume'), false);
  assert.equal(providerSelectable(target, 'codex', [], 'turn-resume'), false);

  const claudeOnly = host();
  const claudeReady: HostProviderCapability = {
    hostId: claudeOnly.id,
    provider: 'claude-code',
    availability: 'available',
    version: null,
    capabilities: {
      discover: 'supported',
      read: 'supported',
      send: 'supported',
      interrupt: 'supported',
      approval: 'unsupported',
      fork: 'unsupported',
      slash: 'unsupported',
      mention: 'unsupported',
      terminal: 'supported',
    },
    probe: null,
  };
  assert.equal(providerSelectable(claudeOnly, 'claude-code', [claudeReady], 'turn-resume'), true);
  assert.equal(providerSelectable(claudeOnly, 'codex', [claudeReady], 'turn-resume'), false);
  assert.equal(
    providerSelectable(
      claudeOnly,
      'claude-code',
      [{ ...claudeReady, probe: { ...readyProbe('claude-code'), availability: 'missing' } }],
      'turn-resume',
    ),
    false,
  );
});

test('Issue 349: Claude/AGY-only Hosts stay online without a missing-Codex label', () => {
  const claudeOnly = host({
    kind: 'ssh',
    status: 'offline',
    hostReachable: true,
    cliStatus: 'ready',
    error: null,
    errorKind: null,
  });
  assert.equal(effectiveHostStatus(claudeOnly), 'online');
  assert.equal(hostTrouble(claudeOnly), null);

  const refreshed = host({
    kind: 'ssh',
    status: 'offline',
    hostReachable: true,
    cliStatus: 'ready',
    error: 'stale probe said Codex CLI was missing',
    errorKind: 'cli-missing',
  });
  assert.equal(effectiveHostStatus(refreshed), 'online');

  const unavailable = host({
    kind: 'ssh',
    status: 'offline',
    hostReachable: true,
    cliStatus: 'missing',
    error: 'claude CLI was not found on the host',
    errorKind: 'cli-missing',
  });
  assert.equal(effectiveHostStatus(unavailable), 'degraded');
  assert.doesNotMatch(hostTrouble(unavailable)?.detail ?? '', /Codex/i);
});

test('Issue 349: Host dialog exposes Codex, Claude, and AGY switches', () => {
  const html = renderToStaticMarkup(
    createElement(HostProviderToggles, {
      kind: 'local',
      providers: ['codex', 'claude-code'],
      onChange: () => {},
      t: ((key: string) => key) as never,
    }),
  );
  assert.match(html, /data-host-provider="codex"/);
  assert.match(html, /data-host-provider="agy"/);
  assert.match(html, /data-host-provider="claude-code"/);
  assert.match(html, /aria-checked="true"[^>]*data-host-provider="codex"/);
  assert.match(html, /aria-checked="false"[^>]*data-host-provider="agy"/);

  const wsHtml = renderToStaticMarkup(
    createElement(HostProviderToggles, {
      kind: 'ws',
      providers: ['codex'],
      onChange: () => {},
      t: ((key: string) => key) as never,
    }),
  );
  assert.match(wsHtml, /data-host-provider="claude-code"[^>]*disabled=""/);
});

test('Issue 349: grouped model picker explains disabled Providers without selectable rows', () => {
  const html = renderToStaticMarkup(
    createElement(ComposerModelEffortPopover, {
      open: true,
      models,
      providerGroups: [
        { provider: 'codex', label: 'Codex', enabled: true, models },
        {
          provider: 'agy',
          label: 'AGY',
          enabled: false,
          reason: 'Disabled in Host settings',
          models: [],
        },
      ],
      modelOverride: 'gpt-5',
      effortOverride: 'high',
      effortOptions: ['low', 'medium', 'high'],
      onSelectModel: () => {},
      onSelectProviderModel: () => {},
      onResetModel: () => {},
      onChangeEffort: () => {},
      onResetEffort: () => {},
      onClose: () => {},
    }),
  );
  assert.match(html, /data-testid="composer-model-cli-rail"/);
  assert.match(html, /data-cli-preview="codex"/);
  assert.match(html, /data-cli-preview="agy"/);
  assert.match(html, /Disabled in Host settings/);
  assert.match(html, /data-model-provider="codex"/);
  assert.doesNotMatch(html, /data-model-provider="agy"/);
});

test('Issue 349: blank draft options render inline and survive option edits', () => {
  const target = host();
  const draft = resolveDraftSession({
    hosts: [target],
    logicalProjects: [],
    workspaces: [],
    seed: { hostId: target.id, provider: 'claude-code' },
    id: 'draft-349',
  });
  draft.model = 'claude-opus-4-6';
  draft.effort = 'high';
  draft.permission = 'workspace';

  const html = renderToStaticMarkup(
    createElement(DraftComposerOptions, {
      draft,
      host: target,
      capabilities: [],
      hostModels: models,
      claudeResumeMode: 'turn-resume',
      onChangeDraft: () => {},
    }),
  );
  assert.match(html, /data-testid="draft-composer-options"/);
  assert.match(html, /data-active-provider="claude-code"/);
  assert.match(html, /data-agent-provider="claude-code"[^>]*aria-label="Claude"/);
  assert.match(html, /data-testid="composer-model-effort-trigger"/);
  assert.match(html, /claude-opus-4-6/);
  assert.match(html, /Workspace write/);
});

test('Issue 349: new-session draft persistence keeps text and all run options', () => {
  const store = memoryStore();
  writeNewSessionDraft(
    store,
    {
      text: 'Keep this draft',
      provider: 'agy',
      model: 'gemini-2.5-pro',
      effort: 'max',
      agyMode: 'plan',
      permission: 'readonly',
    },
    42,
  );
  assert.deepEqual(readNewSessionDraft(store), {
    text: 'Keep this draft',
    provider: 'agy',
    model: 'gemini-2.5-pro',
    effort: 'max',
    agyMode: 'plan',
    permission: 'readonly',
    updatedAt: 42,
  });
  clearNewSessionDraft(store);
  assert.equal(store.getItem(NEW_SESSION_DRAFT_KEY), null);

  store.setItem(NEW_SESSION_DRAFT_KEY, JSON.stringify({ text: 'safe', provider: 'invalid' }));
  assert.equal(readNewSessionDraft(store)?.provider, 'codex');

  writeNewSessionDraft(
    store,
    {
      text: 'Account A only',
      provider: 'codex',
      model: '',
      effort: '',
      agyMode: '',
      permission: 'default',
    },
    43,
    'user-a',
  );
  writeNewSessionDraft(
    store,
    {
      text: 'Account B only',
      provider: 'codex',
      model: '',
      effort: '',
      agyMode: '',
      permission: 'default',
    },
    44,
    'user-b',
  );
  assert.equal(readNewSessionDraft(store, 'user-a')?.text, 'Account A only');
  assert.equal(readNewSessionDraft(store, 'user-b')?.text, 'Account B only');
  assert.notEqual(newSessionDraftKey('user-a'), NEW_SESSION_DRAFT_KEY);
  clearNewSessionDraft(store, 'user-a');
  assert.equal(store.getItem(newSessionDraftKey('user-a')), null);
  assert.equal(readNewSessionDraft(store, 'user-b')?.text, 'Account B only');
});

test('Issue 349: signed-in composers never import shared drafts or another account queue', () => {
  const store = memoryStore();
  writeComposerDraft(store, 'h', 's', 'legacy');
  assert.equal(readComposerDraft(store, 'h', 's', 'alice'), null);
  writeComposerDraft(store, 'h', 's', 'alice only', 1, 'alice');
  writeComposerDraft(store, 'h', 's', 'bob only', 2, 'bob');
  writeComposerDraft(store, 'h', 's', '', 3, 'alice');
  assert.equal(readComposerDraft(store, 'h', 's', 'bob')?.text, 'bob only');
  assert.equal(readComposerDraft(store, 'h', 's')?.text, 'legacy');
  assert.notEqual(pendingMessagesKey('alice', 'h', 's'), pendingMessagesKey('bob', 'h', 's'));
  assert.notEqual(pendingMessagesKey('a', 'h:s', '1'), pendingMessagesKey('a', 'h', 's:1'));
});

test('Issue 349: workspace drafts retain model and permission without stale send cleanup', () => {
  const store = memoryStore();
  const target = { hostId: 'host', workspaceId: 'a', cwd: '/root' };
  const original = writeNewSessionDraft(store, {
    provider: 'codex', text: 'first', model: 'gpt-5', effort: 'high', agyMode: '', permission: 'full',
  }, 1, 'alice', target);
  assert.deepEqual(readNewSessionDraft(store, 'alice', target), original);
  for (const other of [{ hostId: 'other' }, { workspaceId: 'b' }, { cwd: '/root/other' }]) {
    assert.equal(readNewSessionDraft(store, 'alice', { ...target, ...other }), null);
  }
  assert.equal(readNewSessionDraft(store, 'bob', target), null);
  const current = writeNewSessionDraft(store, { ...original, text: 'second' }, 2, 'alice', target);
  clearNewSessionDraft(store, 'alice', target, original);
  assert.deepEqual(readNewSessionDraft(store, 'alice', target), current);
  clearNewSessionDraft(store, 'alice', target, current);
  assert.equal(readNewSessionDraft(store, 'alice', target), null);
});

test('Issue 349: a closed draft cannot send after a slow session creation', async () => {
  const target = host();
  const draft = resolveDraftSession({ hosts: [target], logicalProjects: [], workspaces: [] });
  const create = api.createSession;
  const send = api.sendMessage;
  let active = true;
  let sends = 0;
  try {
    api.createSession = (async () => {
      await Promise.resolve();
      active = false;
      return { sessionId: 'late', provider: 'codex' };
    }) as typeof api.createSession;
    api.sendMessage = async () => { sends++; throw new Error('unexpected send'); };
    await assert.rejects(submitDraftSession({
      host: target, draft, matchedWorkspace: null, prompt: 'private', pendingCreated: null,
      onPendingCreated: () => {}, isActive: () => active,
    }), { name: 'AbortError' });
    assert.equal(sends, 0);
  } finally {
    api.createSession = create;
    api.sendMessage = send;
  }
});

test('Issue 349: AGY model and effort route on the send, not conversation creation', async () => {
  const target = host({ kind: 'ssh', providers: ['agy'] });
  const draft = resolveDraftSession({
    hosts: [target],
    logicalProjects: [],
    workspaces: [],
    seed: { hostId: target.id, provider: 'agy', cwd: '/srv/repo' },
    id: 'draft-agy-349',
  });
  draft.model = 'gemini-2.5-pro';
  draft.effort = 'max';
  draft.agyMode = 'plan';

  const originalCreate = api.createSession;
  const originalSend = api.agySend;
  const createInputs: unknown[] = [];
  const sendOptions: unknown[] = [];
  try {
    api.createSession = (async (_hostId, input) => {
      createInputs.push(input);
      return {
        provider: 'agy',
        sessionId: 'agy:new',
        session: {
          id: 'agy:new',
          nativeId: 'agy:new',
          identityKey: 'agy:new',
          hostId: target.id,
          hostName: target.name,
          provider: 'agy',
          title: 'New AGY chat',
          updatedAt: 1,
          createdAt: 1,
          cwd: '/srv/repo',
          workspaceId: null,
          nativeProjectId: null,
          projectId: null,
          source: 'native',
          status: 'idle',
          model: null,
          reasoningEffort: null,
          liveOwner: null,
          ownership: 'hub-owned',
        },
      };
    }) as typeof api.createSession;
    api.agySend = (async (_hostId, _sessionId, _text, options) => {
      sendOptions.push(options);
      return { ok: true, mode: 'start' };
    }) as typeof api.agySend;

    await submitDraftSession({
      host: target,
      draft,
      prompt: 'Implement it',
      matchedWorkspace: null,
      pendingCreated: null,
      onPendingCreated: () => {},
    });
  } finally {
    api.createSession = originalCreate;
    api.agySend = originalSend;
  }

  assert.equal(createInputs.length, 1);
  assert.equal((createInputs[0] as { model?: string }).model, undefined);
  assert.equal((createInputs[0] as { effort?: string }).effort, undefined);
  assert.deepEqual(sendOptions[0], {
    model: 'gemini-2.5-pro',
    effort: 'max',
    mode: 'plan',
    cwd: '/srv/repo',
  });
});

function readyProbe(provider: 'claude-code') {
  return {
    provider,
    availability: 'available',
    version: '1.0.0',
    loginStatus: null,
    errorKind: null,
    probedAt: 1,
    expiresAt: 2,
    error: null,
  };
}
