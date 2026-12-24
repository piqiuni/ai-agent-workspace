import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import '../src/i18n/settingsCatalogs';
import { configureHubClient, createHubClient } from '../src/lib/api';
import { mcpTokensApi, type ExternalMcpTokensListResponse } from '../src/lib/api/mcpTokens';

Object.assign(globalThis, { React });
const { ExternalMcpTokensSection } = await import(
  '../src/views/settings/ExternalMcpTokensSection'
);
const { SettingsDrawer } = await import('../src/views/SettingsDrawer');
const { configureDesktopBridge, createBrowserDesktopBridge } = await import('../src/lib/desktop');

const SAMPLE_STATE: ExternalMcpTokensListResponse = {
  enabled: true,
  endpointPath: '/api/mcp/external',
  availableScopes: [
    'hosts:read',
    'workspaces:read',
    'sessions:read',
    'sessions:write',
    'approvals:read',
  ],
  tokens: [
    {
      id: 'tok-active',
      name: 'Desktop Copilot',
      prefix: 'svm_AbCd1234',
      scopes: ['hosts:read', 'sessions:read'],
      status: 'active',
      createdAt: Date.now() - 3_600_000,
      lastUsedAt: Date.now() - 60_000,
      expiresAt: Date.now() + 86_400_000 * 7,
      revokedAt: null,
    },
    {
      id: 'tok-revoked',
      name: 'Old Script',
      prefix: 'svm_OldT9999',
      scopes: ['workspaces:read'],
      status: 'revoked',
      createdAt: Date.now() - 86_400_000 * 10,
      lastUsedAt: null,
      expiresAt: null,
      revokedAt: Date.now() - 86_400_000,
    },
  ],
};

test('ExternalMcpTokensSection renders bilingual controls, one-time reveal, scopes, and revoke dialog', () => {
  const samplePlaintext = 'svm_oneTimeSampleTokenValueForTestRender12345';

  setLocale('en-US');
  const enHtml = renderToStaticMarkup(
    createElement(ExternalMcpTokensSection, {
      initialState: SAMPLE_STATE,
      initialPlaintextToken: samplePlaintext,
      initialRevokeTargetId: 'tok-active',
    }),
  );
  assert.match(enHtml, /data-settings-section="external-mcp-tokens"/);
  assert.match(enHtml, /External MCP Tokens/);
  assert.match(enHtml, /\/api\/mcp\/external/);
  assert.match(enHtml, /Copy this token now/);
  assert.ok(enHtml.includes(samplePlaintext));
  assert.match(enHtml, /Desktop Copilot/);
  assert.match(enHtml, /svm_AbCd1234/);
  assert.match(enHtml, /hosts:read/);
  assert.match(enHtml, /approvals:read/);
  assert.match(enHtml, /Active/);
  assert.match(enHtml, /Revoked/);
  assert.match(enHtml, /Last used/);
  assert.match(enHtml, /Never used/);
  assert.match(enHtml, /role="alertdialog"/);
  assert.doesNotMatch(enHtml, /⟦/);

  setLocale('zh-CN');
  const zhHtml = renderToStaticMarkup(
    createElement(ExternalMcpTokensSection, {
      initialState: { ...SAMPLE_STATE, enabled: false },
      initialPlaintextToken: null,
      initialRevokeTargetId: null,
    }),
  );
  assert.match(zhHtml, /外部 MCP 访问令牌/);
  assert.match(zhHtml, /外部 MCP 端点已停用/);
  assert.match(zhHtml, /授权范围（最小权限原则）/);
  assert.match(zhHtml, /生效中/);
  assert.match(zhHtml, /已吊销/);
  assert.match(zhHtml, /从未使用/);
  assert.doesNotMatch(zhHtml, /⟦/);
});

test('Security settings group mounts ExternalMcpTokensSection cleanly', () => {
  setLocale('en-US');
  configureDesktopBridge(createBrowserDesktopBridge());
  const html = renderToStaticMarkup(
    createElement(SettingsDrawer, {
      user: { id: 'u1', username: 'owner', role: 'admin' },
      hosts: [],
      logicalProjects: [],
      onLogicalProjectsChange: () => {},
      onSetHostEnabled: async () => {
        throw new Error('unused');
      },
      onAddHost: () => {},
      onEditHost: () => {},
      onClose: () => {},
      onAttentionMutedChange: () => {},
      onSignedOut: () => {},
      onNewSession: () => {},
      onDelegateTask: () => {},
      initialGroup: 'security',
    }),
  );
  assert.match(html, /data-settings-section="external-mcp-tokens"/);
});

test('mcpTokensApi builds expected CRUD and revoke HTTP requests', async () => {
  const calls: Array<{ url: string; method: string; body: string | null }> = [];
  configureHubClient(
    createHubClient({
      baseUrl: 'http://localhost/api',
      fetcher: async (input, init) => {
        calls.push({
          url: String(input),
          method: String(init?.method ?? 'GET'),
          body: typeof init?.body === 'string' ? init.body : null,
        });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    }),
  );

  await mcpTokensApi.listMcpTokens();
  await mcpTokensApi.createMcpToken({
    name: 'Local IDE',
    scopes: ['hosts:read', 'sessions:read'],
    expiresInDays: 30,
  });
  await mcpTokensApi.updateMcpToken('tok/1', { name: 'Renamed' });
  await mcpTokensApi.revokeMcpToken('tok/1');
  await mcpTokensApi.deleteMcpToken('tok/1');

  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.url}`),
    [
      'GET http://localhost/api/mcp/tokens',
      'POST http://localhost/api/mcp/tokens',
      'PATCH http://localhost/api/mcp/tokens/tok%2F1',
      'POST http://localhost/api/mcp/tokens/tok%2F1/revoke',
      'DELETE http://localhost/api/mcp/tokens/tok%2F1',
    ],
  );
  assert.deepEqual(JSON.parse(calls[1]!.body!), {
    name: 'Local IDE',
    scopes: ['hosts:read', 'sessions:read'],
    expiresInDays: 30,
  });
});
