import assert from 'node:assert/strict';
import test from 'node:test';
import { createUser, getConversationState, insertHost, saveConversationState } from '../src/db.js';
import { parseConversationStatePatch, resolveConversationMetadata } from '../src/routes/conversationStateHelpers.js';
import { parseClaudeSessionTail } from '../src/claude/discovery.js';
import { sanitizeObservedModelName } from '../src/claude/shared.js';
import { extractClaudeUsageFromText } from '../src/claude/usage.js';
import { buildUsageOverview } from '../src/usage/aggregation.js';
import { upsertUsageLedgerAndQuotas } from '../src/usage/store.js';

test('v0.1.93: conversation_state persists pinned boolean and patch validation rejects non-booleans', () => {
  assert.deepEqual(parseConversationStatePatch({ pinned: true }), {
    ok: true,
    patch: { pinned: true },
  });
  assert.equal(parseConversationStatePatch({ pinned: 'yes' }).ok, false);

  const user = createUser({
    id: `u-pin-${Date.now()}`,
    username: `pin-user-${Date.now()}`,
    passwordHash: 'hash',
    role: 'member',
  });
  const host = insertHost(user.id, `h-pin-${Date.now()}`, {
    name: 'win-pin',
    kind: 'local',
    enabled: true,
  });
  const convId = `codex:${host.id}:thread-1`;
  const saved = saveConversationState({
    userId: user.id,
    conversationId: convId,
    provider: 'codex',
    hostId: host.id,
    nativeId: 'thread-1',
    pinned: true,
    tags: ['重要', 'Bug'],
  });
  assert.equal(saved.pinned, true);
  assert.deepEqual(saved.tags, ['重要', 'Bug']);

  const loaded = getConversationState(user.id, convId);
  assert.equal(loaded?.pinned, true);
  const meta = resolveConversationMetadata('Original', Date.now(), loaded);
  assert.equal(meta.pinned, true);
  assert.deepEqual(meta.tags, ['重要', 'Bug']);

  // Updating tags alone must preserve pinned state.
  const updated = saveConversationState({
    userId: user.id,
    conversationId: convId,
    provider: 'codex',
    hostId: host.id,
    nativeId: 'thread-1',
    tags: ['重要'],
  });
  assert.equal(updated.pinned, true);
  assert.deepEqual(updated.tags, ['重要']);
});

test('v0.1.93: Claude <synthetic> placeholder models are filtered in discovery, usage parsing, and aggregation', () => {
  assert.equal(sanitizeObservedModelName('<synthetic>'), null);
  assert.equal(sanitizeObservedModelName(' <unknown> '), null);
  assert.equal(sanitizeObservedModelName('claude-sonnet-4-6'), 'claude-sonnet-4-6');

  const jsonl = [
    JSON.stringify({
      type: 'user',
      timestamp: '2026-12-30T10:00:00Z',
      message: { role: 'user', content: 'hello' },
    }),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-30T10:00:01Z',
      message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'Not logged in' }] },
    }),
  ].join('\n');

  const summary = parseClaudeSessionTail(jsonl, 'sess-synth', 1_700_000_000_000);
  assert.equal(summary.model, null);

  const parsedUsage = extractClaudeUsageFromText(jsonl);
  assert.equal(parsedUsage.model, null);

  const user = createUser({
    id: `u-synth-${Date.now()}`,
    username: `synth-user-${Date.now()}`,
    passwordHash: 'hash',
    role: 'member',
  });
  const host = insertHost(user.id, `h-synth-${Date.now()}`, {
    name: 'win-synth',
    kind: 'local',
    enabled: true,
  });
  const now = Date.now();
  upsertUsageLedgerAndQuotas(
    user.id,
    [
      {
        hostId: host.id,
        hostName: 'win-synth',
        provider: 'claude-code',
        sessionId: 'claude:synth-1',
        title: 'Synthetic only',
        workspacePath: '/work',
        model: '<synthetic>',
        models: ['<synthetic>'],
        turnCount: 1,
        inputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        nativeCostUsd: null,
        estimatedCostUsd: 0,
        costSource: 'unpriced',
        startedAt: now - 1000,
        lastActivityAt: now,
        syncedAt: now,
      },
      {
        hostId: host.id,
        hostName: 'win-synth',
        provider: 'codex',
        sessionId: 'codex:real-1',
        title: 'Real session',
        workspacePath: '/work',
        model: 'gpt-6.3-astra',
        models: ['gpt-6.3-astra'],
        turnCount: 2,
        inputTokens: 1000,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 200,
        reasoningTokens: 0,
        totalTokens: 1200,
        nativeCostUsd: null,
        estimatedCostUsd: 1.25,
        costSource: 'estimated',
        startedAt: now - 2000,
        lastActivityAt: now,
        syncedAt: now,
      },
    ],
    [],
    now,
  );
  const overview = buildUsageOverview(user.id, { range: '30d' }, now);
  assert.equal(overview.byModel.some((m) => m.model === '<synthetic>'), false);
  assert.equal(overview.byModel.some((m) => m.model === 'unknown' && m.totalTokens === 0), false);
  assert.equal(overview.byModel.length, 1);
  assert.equal(overview.byModel[0]?.model, 'gpt-6.3-astra');
});
