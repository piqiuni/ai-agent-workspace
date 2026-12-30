import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { ApiError, type Host, type SessionSummary, type SessionStatus } from '../src/lib/api';
import { hostsLoadErrorMessage, useHostsData } from '../src/views/console/useHostsData';
import { COMPACT_HEADER_MAX_WIDTH } from '../src/views/console/useConsoleNavigation';
import {
  buildSessionIndex,
  sessionIndexDebounceMs,
  sessionIndexFilterKey,
  sessionIndexLoadErrorMessage,
  sessionIndexQuery,
  useSessionIndex,
  type SessionIndexFilters,
} from '../src/views/console/useSessionIndex';

const allFilters: SessionIndexFilters = {
  hostFilter: 'all',
  search: '',
  archivedView: false,
  providerFilter: 'all',
  statusFilter: 'all',
  projectFilter: 'all',
};

function host(id: string, enabled = true): Host {
  return {
    id,
    name: id,
    kind: 'local',
    status: 'online',
    lastSeenAt: null,
    error: null,
    serverVersion: null,
    enabled,
  };
}

function session(
  hostId: string,
  id: string,
  status: SessionStatus,
  updatedAt: number | null,
  provider: 'codex' | 'agy' = 'codex',
): SessionSummary {
  return {
    id,
    hostId,
    title: id,
    status,
    updatedAt,
    provider,
  } as SessionSummary;
}

function HostsProbe() {
  const { hosts, hostsLoading, hostsLoadError } = useHostsData();
  return createElement(
    'span',
    null,
    `loading=${hostsLoading};hosts=${hosts.length};error=${hostsLoadError}`,
  );
}

function SessionIndexProbe() {
  const index = useSessionIndex({
    hosts: [],
    ...allFilters,
  });
  return createElement(
    'span',
    null,
    `loading=${index.sessionsLoading};warnings=${index.indexWarnings.length};` +
      `projects=${index.logicalProjects.length};hosts=${index.sessionsByHost.size}`,
  );
}

test('hosts hook starts loading and an index hook starts empty', () => {
  const hostsMarkup = renderToStaticMarkup(createElement(HostsProbe));
  assert.equal(hostsMarkup, '<span>loading=true;hosts=0;error=</span>');

  const indexMarkup = renderToStaticMarkup(createElement(SessionIndexProbe));
  assert.equal(indexMarkup, '<span>loading=false;warnings=0;projects=0;hosts=0</span>');
});

test('host load errors keep Hub messages and fall back for opaque failures', () => {
  assert.equal(hostsLoadErrorMessage(new ApiError(503, 'Hub is offline'), 'fb'), 'Hub is offline');
  assert.equal(hostsLoadErrorMessage(new Error('socket closed'), 'fb'), 'socket closed');
  assert.equal(hostsLoadErrorMessage({ weird: true }, 'fb'), 'fb');
  assert.equal(sessionIndexLoadErrorMessage(new ApiError(500, 'index failed'), 'fb'), 'index failed');
});

test('filter key and query preserve the existing filter mapping', () => {
  assert.equal(
    sessionIndexFilterKey(allFilters),
    JSON.stringify(['all', '', false, 'all', 'all', 'all']),
  );
  assert.notEqual(
    sessionIndexFilterKey({ ...allFilters, search: 'build' }),
    sessionIndexFilterKey(allFilters),
  );
  assert.deepEqual(
    sessionIndexQuery({
      ...allFilters,
      hostFilter: 'host-1',
      search: 'build',
      providerFilter: 'agy',
      statusFilter: 'running',
      projectFilter: 'project-1',
      archivedView: true,
    }),
    {
      host: 'host-1',
      search: 'build',
      provider: 'agy',
      status: 'running',
      project: 'project-1',
      archived: '1',
      limit: 500,
    },
  );
  assert.equal(
    sessionIndexFilterKey({ ...allFilters, archiveFilter: 'all' }),
    JSON.stringify(['all', '', 'all', 'all', 'all', 'all']),
  );
  assert.equal(
    sessionIndexQuery({ ...allFilters, archiveFilter: 'all' }).archived,
    'all',
  );
});

test('search keeps the 220ms debounce while filter changes repaint immediately', () => {
  assert.equal(sessionIndexDebounceMs(''), 0);
  assert.equal(sessionIndexDebounceMs('build'), 220);
});

test('compact navigation shares the drawer breakpoint through 1023px', () => {
  assert.equal(COMPACT_HEADER_MAX_WIDTH, 1023);
});

test('index grouping ignores unknown hosts and retains warned provider rows', () => {
  const active = [host('h1'), host('h2')];
  const result = {
    sessions: [
      session('h1', 'a', 'idle', 1),
      session('h1', 'b', 'running', 2),
      session('h2', 'c', 'idle', 3),
      session('h3', 'outside', 'idle', 4),
    ],
    warnings: [],
    nextCursor: null,
  };
  const grouped = buildSessionIndex(active, new Map(), result, false);
  assert.deepEqual(grouped.sessionsByHost.get('h1')?.map((row) => row.id), ['a', 'b']);
  assert.deepEqual(grouped.sessionsByHost.get('h2')?.map((row) => row.id), ['c']);
  assert.equal(grouped.sessionsByHost.has('h3'), false);

  const previous = new Map([
    ['h1', [session('h1', 'old', 'running', 10)]],
  ]);
  const partial = {
    sessions: [session('h1', 'a', 'idle', 1)],
    warnings: [{ hostId: 'h1', provider: 'codex', message: 'timed out' }],
    nextCursor: null,
  };
  const retained = buildSessionIndex(active, previous, partial, true);
  const rows = retained.sessionsByHost.get('h1') ?? [];
  assert.deepEqual(rows.map((row) => row.id), ['a', 'old']);
  assert.equal(rows.find((row) => row.id === 'old')?.status, 'unknown');
  assert.equal(retained.warnings.length, 1);

  const replaced = buildSessionIndex(active, previous, partial, false);
  assert.deepEqual(replaced.sessionsByHost.get('h1')?.map((row) => row.id), ['a']);
});
