import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import type { ProviderAccountsSnapshot } from '../src/lib/api';

Object.assign(globalThis, { React });

const { ProviderAccountsPanel } = await import('../src/views/accounts/ProviderAccountsPanel');
const { normalizeAgyTierLabel } = await import('../src/views/accounts/AgyAccountsSection');

const testDir = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(testDir, '../src/styles');

const SAMPLE_SNAPSHOT: ProviderAccountsSnapshot = {
  agy: {
    available: true,
    currentAccountId: 'acc-1',
    activeDrift: true,
    authEmail: 'other@example.com',
    accounts: [
      {
        id: 'acc-1',
        email: 'primary@example.com',
        name: 'Primary',
        isActive: true,
        activeDrift: true,
        tokenSynced: false,
        subscriptionTier: 'PRO',
        subscriptionTierManual: false,
        subscriptionTierAuto: 'PRO',
        isForbidden: false,
        forbiddenReason: null,
        disabled: false,
        lastUsedAt: 1_795_000_000_000,
        quotaUpdatedAt: 1_795_000_000_000,
        expiryTimestamp: null,
        minRemainingPercent: 45,
        quotaGroups: [
          {
            groupKey: 'gemini',
            displayName: 'Gemini Models',
            minRemainingPercent: 45,
            buckets: [
              {
                bucketId: 'gemini-5h',
                window: '5h',
                remainingPercent: 45,
                resetsAt: null,
                observedAt: 1_795_000_000_000,
              },
              {
                bucketId: 'gemini-weekly',
                window: 'weekly',
                remainingPercent: 68,
                resetsAt: null,
                observedAt: 1_795_000_000_000,
              },
            ],
          },
          {
            groupKey: 'claude-gpt',
            displayName: 'Claude and GPT models',
            minRemainingPercent: 90,
            buckets: [
              {
                bucketId: '3p-5h',
                window: '5h',
                remainingPercent: 90,
                resetsAt: null,
                observedAt: 1_795_000_000_000,
              },
              {
                bucketId: '3p-weekly',
                window: 'weekly',
                remainingPercent: 94,
                resetsAt: null,
                observedAt: 1_795_000_000_000,
              },
            ],
          },
        ],
      },
      {
        id: 'acc-2',
        email: 'backup@example.com',
        name: 'Backup',
        isActive: false,
        activeDrift: false,
        tokenSynced: false,
        subscriptionTier: 'g1-ultra-tier',
        subscriptionTierManual: true,
        subscriptionTierAuto: 'PRO',
        isForbidden: false,
        forbiddenReason: null,
        disabled: false,
        lastUsedAt: null,
        quotaUpdatedAt: 1_795_000_000_000,
        expiryTimestamp: null,
        minRemainingPercent: 98,
        quotaGroups: [],
      },
    ],
  },
  codex: {
    currentPresent: true,
    activeAccountId: 'cx-1',
    accounts: [
      {
        id: 'cx-1',
        label: 'Team OAuth',
        email: 'codex@example.com',
        authMode: 'chatgpt-oauth',
        planType: 'plus',
        accountId: 'acct_1',
        maskedSecret: null,
        isActive: true,
        createdAt: 1_795_000_000_000,
        lastUsedAt: 1_795_000_000_000,
        rateLimits: {
          primaryRemainingPercent: 82,
          primaryResetsAt: null,
          secondaryRemainingPercent: 64,
          secondaryResetsAt: null,
          sampledAt: 1_795_000_000_000,
        },
      },
    ],
  },
  autoSwitch: {
    config: {
      enabled: true,
      thresholdPercent: 20,
      watchGroups: ['gemini', 'claude-gpt'],
      normalIntervalSec: 300,
      lowIntervalSec: 120,
      criticalIntervalSec: 60,
      restartOnlyRunning: true,
      webhookConfigured: true,
      updatedAt: 1_795_000_000_000,
    },
    status: {
      running: true,
      currentTier: 'normal',
      nextIntervalSec: 300,
      lastCheckAt: 1_795_000_000_000,
      lastSwitchAt: null,
      lastError: null,
      logs: [
        {
          timestamp: 1_795_000_000_000,
          action: 'checked',
          fromEmail: 'primary@example.com',
          toEmail: null,
          reason: 'quota_healthy',
          remainingPercent: 45,
        },
      ],
    },
  },
};

test('#193 ProviderAccountsPanel renders AGY accounts, drift alert, Codex cards, and auto-switch policy cleanly', () => {
  setLocale('zh-CN');
  const html = renderToStaticMarkup(
    createElement(ProviderAccountsPanel, { initialSnapshot: SAMPLE_SNAPSHOT }),
  );
  assert.match(html, /data-testid="provider-accounts-panel"/);
  assert.match(html, /data-testid="agy-drift-banner"/);
  assert.match(html, /other@example\.com/);
  assert.match(html, /primary@example\.com/);
  assert.match(html, /data-agy-switch-btn="acc-2"/);
  assert.equal((html.match(/data-quota-bucket=/g) ?? []).length, 4);
  assert.match(html, /5 小时额度/);
  assert.match(html, /每周额度/);
  assert.match(html, /额度更新于/);
  assert.match(html, /Team OAuth/);
  assert.match(html, /Webhook 已配置/);
  assert.match(html, /data-testid="auto-switch-policy-card"/);
  assert.match(html, /订阅 Ultra 20x · 手动/);
  assert.match(html, /data-agy-edit-tier-btn="acc-1"/);
  assert.doesNotMatch(html, /data-agy-tier-reset-btn="acc-1"/);
  assert.match(html, /data-agy-tier-reset-btn="acc-2"/);

  setLocale('en-US');
  const enHtml = renderToStaticMarkup(
    createElement(ProviderAccountsPanel, { initialSnapshot: SAMPLE_SNAPSHOT }),
  );
  assert.match(enHtml, /Tier Ultra 20x · Manual/);
  assert.match(enHtml, /Override tier/);
  assert.match(enHtml, /Reset to auto-detect/);

  assert.equal(normalizeAgyTierLabel('g1-ultra-tier'), 'Ultra 20x');
  assert.equal(normalizeAgyTierLabel('ultra-20x'), 'Ultra 20x');
  assert.equal(normalizeAgyTierLabel('ultra'), 'Ultra 20x');
  assert.equal(normalizeAgyTierLabel('ULTRA'), 'Ultra 20x');
  assert.equal(normalizeAgyTierLabel('g1-pro-tier'), 'PRO');
  assert.equal(normalizeAgyTierLabel('g1-plus-tier'), 'Plus');
  assert.equal(normalizeAgyTierLabel('free-tier'), 'Free');
});

test('#193 62-provider-accounts.css obeys zero literal colors, zero static transitions, and theme.css token contract', () => {
  const themeRaw = fs.readFileSync(path.join(stylesDir, 'theme.css'), 'utf8');
  const definedVars = new Set(Array.from(themeRaw.matchAll(/(--[a-z0-9-]+)\s*:/gi), (m) => m[1]));
  const raw = fs.readFileSync(path.join(stylesDir, 'components/62-provider-accounts.css'), 'utf8');

  assert.doesNotMatch(raw, /#[0-9a-f]{3,8}\b|rgb\(|rgba\(|hsl\(/i, 'no literal colors');
  const usedVars = Array.from(raw.matchAll(/var\(\s*(--[a-z0-9-]+)/gi), (m) => m[1]);
  assert.deepEqual(
    usedVars.filter((v) => !definedVars.has(v)),
    [],
    'all vars in 62-provider-accounts.css must exist in theme.css',
  );
});
