import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  parseSessionSearchQuery,
  scoreIndexedSession,
  searchSessionsDeep,
} from '../src/sessionSearch.js';
import type { HostRow, WorkspaceRow } from '../src/db.js';
import type { IndexedSession } from '../src/routes/conversationIndexState.js';

function makeSession(overrides: Partial<IndexedSession> = {}): IndexedSession {
  const id = overrides.id ?? 's-1';
  const nativeId = overrides.nativeId ?? id;
  return {
    id,
    nativeId,
    provider: overrides.provider ?? 'codex',
    hostId: overrides.hostId ?? 'host-1',
    hostName: overrides.hostName ?? 'Local',
    identityKey: overrides.identityKey ?? `codex:default:host-1:${nativeId}`,
    workspaceId: overrides.workspaceId ?? null,
    logicalProjectId: overrides.logicalProjectId ?? null,
    title: overrides.title ?? 'Untitled',
    preview: overrides.preview ?? '',
    cwd: overrides.cwd ?? 'C:/Projects/sovrel',
    updatedAt: overrides.updatedAt ?? 1_700_000_000_000,
    status: overrides.status ?? 'idle',
    archived: overrides.archived ?? false,
    archivedBy: overrides.archivedBy ?? [],
    archivedByUnresolved: overrides.archivedByUnresolved ?? false,
    unread: overrides.unread ?? false,
    tags: overrides.tags ?? [],
    ...overrides,
  };
}

test('parses structured query tokens and multi-term free text', () => {
  const parsed = parseSessionSearchQuery(
    'host:local project:sovrel provider:claude status:running is:archived is:unread tag:perf memory leak',
  );
  assert.equal(parsed.hostToken, 'local');
  assert.equal(parsed.projectToken, 'sovrel');
  assert.equal(parsed.providerToken, 'claude-code');
  assert.equal(parsed.statusToken, 'running');
  assert.equal(parsed.archivedToken, '1');
  assert.equal(parsed.unreadOnly, true);
  assert.deepEqual(parsed.tags, ['perf']);
  assert.deepEqual(parsed.terms, ['memory', 'leak']);
});

test('ranks title > tags > project > preview > content and requires all terms (AND)', () => {
  const titleHit = scoreIndexedSession(
    makeSession({ title: 'goal banner fix', preview: 'other' }),
    ['goal', 'banner'],
    { hostName: 'local', projectName: 'Sovrel' },
  );
  const previewHit = scoreIndexedSession(
    makeSession({ title: 'unrelated', preview: 'working on goal banner layout' }),
    ['goal', 'banner'],
    { hostName: 'local', projectName: 'Sovrel' },
  );
  const partialMiss = scoreIndexedSession(
    makeSession({ title: 'goal only', preview: '' }),
    ['goal', 'banner'],
    { hostName: 'local', projectName: 'Sovrel' },
  );
  assert.ok(titleHit && previewHit);
  assert.equal(partialMiss, null);
  assert.ok(titleHit.score > previewHit.score);
  assert.ok(titleHit.matchedFields.includes('title'));
  assert.ok(previewHit.matchedFields.includes('preview'));
  assert.match(previewHit.snippet ?? '', /goal banner/i);
});

test('content tail scan matches transcript text and skips .zst archives', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sovrel-deep-search-'));
  try {
    const sessionsDir = path.join(tmpDir, 'sessions', '2026', '12', '30');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const needle = 'UNIQUE_SEARCH_NEEDLE_706';
    const jsonlId = '11111111-1111-4111-8111-111111111111';
    const zstId = '22222222-2222-4222-8222-222222222222';

    const jsonlPath = path.join(sessionsDir, `rollout-2026-12-30T10-00-00-${jsonlId}.jsonl`);
    fs.writeFileSync(
      jsonlPath,
      JSON.stringify({
        type: 'session_meta',
        payload: { id: jsonlId, timestamp: '2026-12-30T10:00:00.000Z', cwd: tmpDir },
      }) +
        '\n' +
        JSON.stringify({
          type: 'response_item',
          payload: { role: 'user', content: [{ type: 'input_text', text: `hello ${needle} world` }] },
        }) +
        '\n',
      'utf8',
    );

    const zstPath = path.join(sessionsDir, `rollout-2026-12-30T10-01-00-${zstId}.jsonl.zst`);
    fs.writeFileSync(zstPath, `fake zst payload containing ${needle}`, 'utf8');

    const host: HostRow = {
      id: 'local-test',
      userId: 'u-test',
      config: { name: 'Local Test', kind: 'local', codexHome: tmpDir, providers: ['codex'] },
      createdAt: Date.now(),
    };
    const workspaces: WorkspaceRow[] = [];

    const scored = scoreIndexedSession(
      makeSession({ id: jsonlId, nativeId: jsonlId, title: 'plain title', preview: '' }),
      [needle.toLowerCase()],
      { hostName: 'Local Test' },
      `...before ${needle} after...`,
    );
    assert.ok(scored);
    assert.ok(scored.matchedFields.includes('content'));
    assert.match(scored.snippet ?? '', new RegExp(needle));

    const res = await searchSessionsDeep('u-test', {
      hosts: [host],
      workspaces,
      query: needle,
      includeContent: true,
      archiveFilter: 'all',
      fresh: true,
      discover: async () => ({
        sessions: [
          makeSession({
            id: jsonlId,
            nativeId: jsonlId,
            hostId: 'local-test',
            title: 'plain jsonl session',
            preview: '',
            updatedAt: 2_000,
          }),
          makeSession({
            id: zstId,
            nativeId: zstId,
            hostId: 'local-test',
            title: 'plain zst session',
            preview: '',
            updatedAt: 1_000,
          }),
        ],
        warnings: [],
      }),
    });
    const matchedIds = res.results.map((r) => r.session.nativeId ?? r.session.id);
    assert.ok(matchedIds.includes(jsonlId), 'must match plain .jsonl transcript tail');
    assert.ok(!matchedIds.includes(zstId), 'must skip .zst rollout files during tail scan');
    assert.equal(res.scannedContent, 1);
    const jsonlHit = res.results.find((r) => r.session.nativeId === jsonlId)!;
    assert.ok(jsonlHit.matchedFields.includes('content'));
    assert.match(jsonlHit.snippet ?? '', new RegExp(needle));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
