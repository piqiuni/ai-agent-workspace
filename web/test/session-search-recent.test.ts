import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  groupSessionsByRecency,
  parseSessionSearchQuery,
  searchRankedSessions,
  splitHighlightSegments,
  type SearchableSessionEntry,
} from '../src/lib/sessionSearch.js';
import type { Host, LogicalProject, SessionSummary } from '../src/lib/api.js';

function makeHost(id: string, name: string): Host {
  return {
    id,
    name,
    kind: 'local',
    status: 'online',
    platform: 'win32',
    caseSensitivity: 'insensitive',
    homePath: null,
    lastSeenAt: null,
    lastAttemptAt: null,
    lastErrorAt: null,
    errorKind: null,
    error: null,
    serverVersion: null,
  };
}

function makeEntry(
  host: Host,
  session: Partial<SessionSummary> & { id: string },
  extra: Partial<Pick<SearchableSessionEntry, 'workspaceKey' | 'workspaceName' | 'projectName'>> = {},
): SearchableSessionEntry {
  return {
    host,
    session: {
      provider: 'codex',
      hostId: host.id,
      title: session.id,
      preview: '',
      cwd: 'C:/Projects/sovrel',
      updatedAt: Date.now(),
      status: 'idle',
      archived: false,
      tags: [],
      ...session,
    },
    workspaceKey: extra.workspaceKey ?? 'ws-1',
    workspaceName: extra.workspaceName ?? 'sovrel',
    projectName: extra.projectName ?? null,
  };
}

test('parseSessionSearchQuery handles structured tokens cleanly', () => {
  const parsed = parseSessionSearchQuery('host:dev project:ui agent:claude is:active tag:bug search fix');
  assert.equal(parsed.hostToken, 'dev');
  assert.equal(parsed.projectToken, 'ui');
  assert.equal(parsed.providerToken, 'claude-code');
  assert.equal(parsed.archiveToken, 'active');
  assert.deepEqual(parsed.tags, ['bug']);
  assert.deepEqual(parsed.terms, ['search', 'fix']);
});

test('searchRankedSessions scores title higher than preview and enforces 3-state archive filter', () => {
  const h1 = makeHost('h1', 'Local');
  const h2 = makeHost('h2', 'Remote GPU');
  const projects: LogicalProject[] = [{ id: 'p1', name: 'Sovrel App', workspaces: [] }];
  const entries = [
    makeEntry(h1, { id: 'a', title: 'alpha preview hit', preview: 'ranked search docs', updatedAt: 100 }),
    makeEntry(h1, { id: 'b', title: 'ranked search', projectId: 'p1', updatedAt: 50 }),
    makeEntry(h2, { id: 'c', title: 'ranked search old', archived: true, updatedAt: 200 }),
  ];

  const activeOnly = searchRankedSessions(entries, 'ranked search', {
    archiveFilter: 'active',
    logicalProjects: projects,
  });
  assert.deepEqual(activeOnly.map((m) => m.session.id), ['b', 'a']);
  assert.equal(activeOnly[0]!.matchedField, 'title');
  assert.ok(activeOnly[0]!.score > activeOnly[1]!.score);

  const archivedOnly = searchRankedSessions(entries, 'ranked', {
    archiveFilter: 'archived',
    logicalProjects: projects,
  });
  assert.deepEqual(archivedOnly.map((m) => m.session.id), ['c']);

  const all = searchRankedSessions(entries, 'ranked', {
    archiveFilter: 'all',
    logicalProjects: projects,
  });
  assert.equal(all.length, 3);

  const scoped = searchRankedSessions(entries, 'host:remote is:all ranked', {
    logicalProjects: projects,
  });
  assert.deepEqual(scoped.map((m) => m.session.id), ['c']);
});

test('splitHighlightSegments splits safely without regex injection or HTML markup', () => {
  const segments = splitHighlightSegments('Fix <script>alert(1)</script> (v0.1.90)', ['<script>', '(v0.1.90)']);
  assert.deepEqual(segments, [
    { text: 'Fix ', highlighted: false },
    { text: '<script>', highlighted: true },
    { text: 'alert(1)</script> ', highlighted: false },
    { text: '(v0.1.90)', highlighted: true },
  ]);
});

test('groupSessionsByRecency buckets into today, yesterday, week, and earlier', () => {
  const host = makeHost('h1', 'Local');
  const now = new Date(2026, 11, 30, 15, 0, 0).getTime();
  const todayTs = new Date(2026, 11, 30, 10, 0, 0).getTime();
  const yesterdayTs = new Date(2026, 11, 29, 12, 0, 0).getTime();
  const weekTs = new Date(2026, 11, 26, 12, 0, 0).getTime();
  const earlierTs = new Date(2026, 11, 10, 12, 0, 0).getTime();

  const grouped = groupSessionsByRecency(
    [
      makeEntry(host, { id: 'earlier', updatedAt: earlierTs }),
      makeEntry(host, { id: 'today', updatedAt: todayTs }),
      makeEntry(host, { id: 'week', updatedAt: weekTs }),
      makeEntry(host, { id: 'yesterday', updatedAt: yesterdayTs }),
    ],
    now,
  );
  assert.deepEqual(
    grouped.map((g) => [g.bucket, g.items.map((i) => i.session.id)]),
    [
      ['today', ['today']],
      ['yesterday', ['yesterday']],
      ['week', ['week']],
      ['earlier', ['earlier']],
    ],
  );
});

test('93-recent-search-naming.css uses zero literal hex or rgb/rgba colors', () => {
  const cssPath = path.resolve(
    import.meta.dirname,
    '../src/styles/components/93-recent-search-naming.css',
  );
  const css = fs.readFileSync(cssPath, 'utf8');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, 'unexpected hex color in 93-recent-search-naming.css');
  assert.equal(/\brgba?\s*\(/i.test(css), false, 'unexpected rgb/rgba color in 93-recent-search-naming.css');
});
