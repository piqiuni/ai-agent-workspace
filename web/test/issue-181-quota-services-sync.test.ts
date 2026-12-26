import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import type {
  DeviceRecord,
  Host,
  OwnerSecretBundleSummary,
  ServiceInfo,
  ServiceStatusProbe,
  UsageOverviewResponse,
  User,
} from '../src/lib/api';

Object.assign(globalThis, { React });

const { QuotaRemainingBar } = await import('../src/views/usage/QuotaRemainingBar');
const { ServiceTabView } = await import('../src/components/ServiceTabView');
const { ServicesDialog } = await import('../src/views/ServicesDialog');
const { NodesRemoteView } = await import('../src/views/nodes/NodesRemoteView');
const { NodesSecretBundlesSection } = await import(
  '../src/views/nodes/NodesSecretBundlesSection'
);
const { zhCN } = await import('../src/i18n/locales/zh-CN');
const { enUS } = await import('../src/i18n/locales/en-US');

const here = path.dirname(fileURLToPath(import.meta.url));
const webSrc = path.resolve(here, '../src');

const ADMIN_USER: User = {
  id: 'u-1',
  username: 'owner',
  role: 'admin',
};

const LOCAL_HOST: Host = {
  id: 'host-local',
  name: 'Dev Workstation',
  kind: 'local',
  enabled: true,
  status: 'online',
  lastSeenAt: 1_765_000_000_000,
  error: null,
  serverVersion: '0.1.62',
};

const SAMPLE_SERVICE: ServiceInfo = {
  id: 'svc-3000',
  hostLabel: 'dev3000',
  token: 'tok-3000',
  hostId: 'host-local',
  port: 3000,
  label: '网页开发',
  url: '/svc/svc-3000/',
  directUrl: 'http://127.0.0.1:3000/',
  publicUrl: null,
  createdAt: 1_765_000_000_000,
  lastUsedAt: null,
};

const NOW_MS = Date.UTC(2026, 11, 7, 16, 0, 0);

const SAMPLE_QUOTA_OVERVIEW: Pick<
  UsageOverviewResponse,
  'quotas' | 'subscriptionWindows' | 'budgets' | 'timezone'
> = {
  quotas: [
    {
      hostId: 'host-local',
      hostName: 'Dev Workstation',
      provider: 'agy',
      limitId: 'agy-gemini',
      limitName: 'Antigravity · Gemini',
      planType: null,
      credits: null,
      spendControlReached: null,
      primary: {
        usedPercent: 16,
        remainingPercent: 84,
        windowMinutes: 300,
        resetsAt: Date.UTC(2026, 11, 7, 18, 51, 49),
        isResetting: false,
        projectedExhaustedAt: Date.UTC(2026, 11, 7, 17, 45, 0),
        bucketId: 'gemini-5h',
        label: '5h',
      },
      secondary: {
        usedPercent: 29,
        remainingPercent: 71,
        windowMinutes: 10080,
        resetsAt: Date.UTC(2026, 11, 12, 21, 51, 49),
        isResetting: false,
        projectedExhaustedAt: Date.UTC(2026, 11, 12, 4, 32, 0),
        bucketId: 'gemini-weekly',
        label: 'Weekly',
      },
      buckets: [
        {
          usedPercent: 29,
          remainingPercent: 71,
          windowMinutes: 10080,
          resetsAt: Date.UTC(2026, 11, 12, 21, 51, 49),
          isResetting: false,
          projectedExhaustedAt: Date.UTC(2026, 11, 12, 4, 32, 0),
          bucketId: 'gemini-weekly',
          label: 'Weekly',
        },
        {
          usedPercent: 16,
          remainingPercent: 84,
          windowMinutes: 300,
          resetsAt: Date.UTC(2026, 11, 7, 18, 51, 49),
          isResetting: false,
          projectedExhaustedAt: null,
          bucketId: 'gemini-5h',
          label: '5h',
        },
      ],
      detectionSource: 'agy-cli',
      sampledAt: NOW_MS,
    },
    {
      hostId: 'host-local',
      hostName: 'Dev Workstation',
      provider: 'agy',
      limitId: 'agy-3p',
      limitName: 'Antigravity · Claude and GPT',
      planType: null,
      credits: null,
      spendControlReached: null,
      primary: {
        usedPercent: 10,
        remainingPercent: 90,
        windowMinutes: 300,
        resetsAt: NOW_MS - 10_000,
        isResetting: true,
        projectedExhaustedAt: null,
        bucketId: '3p-5h',
        label: '5h',
      },
      secondary: {
        usedPercent: 31,
        remainingPercent: 69,
        windowMinutes: 10080,
        resetsAt: Date.UTC(2026, 11, 13, 4, 49, 33),
        isResetting: false,
        projectedExhaustedAt: null,
        bucketId: '3p-weekly',
        label: 'Weekly',
      },
      buckets: [
        {
          usedPercent: 31,
          remainingPercent: 69,
          windowMinutes: 10080,
          resetsAt: Date.UTC(2026, 11, 13, 4, 49, 33),
          isResetting: false,
          projectedExhaustedAt: null,
          bucketId: '3p-weekly',
          label: 'Weekly',
        },
        {
          usedPercent: 10,
          remainingPercent: 90,
          windowMinutes: 300,
          resetsAt: NOW_MS - 10_000,
          isResetting: true,
          projectedExhaustedAt: null,
          bucketId: '3p-5h',
          label: '5h',
        },
      ],
      detectionSource: 'agy-cli',
      sampledAt: NOW_MS,
    },
  ],
  subscriptionWindows: [
    {
      provider: 'codex',
      planType: null,
      primary: null,
      secondary: null,
      tokens5h: 120_000,
      sessions5h: 3,
      tokens7d: 640_000,
      sessions7d: 9,
      sampledAt: NOW_MS,
      detectionSource: 'rollout-rate-limits',
      noQuotaReason: 'api-key-direct',
    },
  ],
  budgets: [],
  timezone: {
    mode: 'fixed',
    offsetMinutes: 480,
    tzName: 'UTC+08:00',
  },
};

test('Task 1 (#15): QuotaRemainingBar renders Antigravity grouped cards, countdown + exhaustion prediction, resetting state, and Codex API-key note', () => {
  try {
    setLocale('zh-CN');
    const html = renderToStaticMarkup(
      createElement(QuotaRemainingBar, {
        quotas: SAMPLE_QUOTA_OVERVIEW.quotas,
        subscriptionWindows: SAMPLE_QUOTA_OVERVIEW.subscriptionWindows,
        budgets: SAMPLE_QUOTA_OVERVIEW.budgets,
        timezone: SAMPLE_QUOTA_OVERVIEW.timezone,
        now: NOW_MS,
        activeAgyEmail: 'ldl@example.com',
        onManageAccounts: () => {},
        onOpenSettings: () => {},
      }),
    );

    // #192: Gemini + Claude/GPT groups on the same host render inside ONE unified Antigravity card
    assert.equal((html.match(/usage-quota-card--agy-unified/g) ?? []).length, 1);
    assert.equal((html.match(/data-quota-provider="agy"/g) ?? []).length, 1);
    assert.match(html, /data-testid="agy-active-account-pill"[^>]*>ldl@example\.com</);
    assert.match(html, /data-testid="agy-manage-accounts-btn"/);
    assert.match(html, /Gemini · Weekly/);
    assert.match(html, /Gemini · 5h/);
    assert.match(html, /Claude and GPT · Weekly/);
    assert.match(html, /Claude and GPT · 5h/);
    assert.match(html, /已使用 29%/);
    assert.match(html, /已使用 16%/);
    assert.match(html, /将在 .*后重置 · /);
    assert.match(html, /预计将在 .* 用尽/);
    assert.match(html, /正在重置/);
    assert.match(html, /当前 Codex 使用 API Key \/ 账户直连，未下发 5h\/7d 订阅配额窗口（已实时统计本地消耗）/);
    assert.match(html, /usage-quota-card__head--agy/);
    assert.match(html, /usage-quota-card__meta-row/);
    assert.match(html, /Antigravity 实时订阅/);
  } finally {
    setLocale('zh-CN');
  }
});

test('Task 2 (#13): ServiceTabView renders friendly guidance for unreachable ports, iframe+links for listening ports, and 7 presets everywhere', () => {
  try {
    setLocale('zh-CN');
    const unreachableProbe: ServiceStatusProbe = {
      serviceId: SAMPLE_SERVICE.id,
      hostId: SAMPLE_SERVICE.hostId,
      port: 3000,
      reachable: false,
      state: 'unreachable',
      latencyMs: null,
      checkedAt: NOW_MS,
      detail: '127.0.0.1:3000 connection refused',
    };
    const listeningProbe: ServiceStatusProbe = {
      serviceId: SAMPLE_SERVICE.id,
      hostId: SAMPLE_SERVICE.hostId,
      port: 3000,
      reachable: true,
      state: 'listening',
      latencyMs: 3,
      checkedAt: NOW_MS,
      detail: '127.0.0.1:3000 listening',
    };

    const unreachableHtml = renderToStaticMarkup(
      createElement(ServiceTabView, {
        service: SAMPLE_SERVICE,
        host: LOCAL_HOST,
        initialStatus: unreachableProbe,
        onClose: () => {},
      }),
    );
    assert.match(unreachableHtml, /data-testid="service-tab-guidance"/);
    assert.match(unreachableHtml, /当前 Dev Workstation 的 :3000 端口尚无运行中的 Web 服务/);
    assert.match(unreachableHtml, /重新检测端口/);
    assert.doesNotMatch(unreachableHtml, /<iframe\b/);
    for (const port of [3000, 5173, 8080, 9090, 8888, 6006, 7860]) {
      assert.match(unreachableHtml, new RegExp(`data-service-preset-port="${port}"`));
    }

    const listeningHtml = renderToStaticMarkup(
      createElement(ServiceTabView, {
        service: SAMPLE_SERVICE,
        host: LOCAL_HOST,
        initialStatus: listeningProbe,
        onClose: () => {},
      }),
    );
    assert.match(listeningHtml, /<iframe class="service-tab-frame"/);
    assert.match(listeningHtml, /http:\/\/127\.0\.0\.1:3000\//);
    assert.match(listeningHtml, /\/svc\/svc-3000\//);
    assert.doesNotMatch(listeningHtml, /data-testid="service-tab-guidance"/);

    const dialogHtml = renderToStaticMarkup(
      createElement(ServicesDialog, {
        hosts: [LOCAL_HOST],
        initialHostId: LOCAL_HOST.id,
        onClose: () => {},
      }),
    );
    assert.match(dialogHtml, /常用端口快速配置/);
    for (const port of [3000, 5173, 8080, 9090, 8888, 6006, 7860]) {
      assert.match(dialogHtml, new RegExp(`data-service-preset-port="${port}"`));
    }

    const remoteHtml = renderToStaticMarkup(
      createElement(NodesRemoteView, {
        user: ADMIN_USER,
        hosts: [LOCAL_HOST],
        services: [SAMPLE_SERVICE],
        onAddHost: () => {},
        onImportSshConfig: () => {},
        onEditHost: () => {},
        onSetHostEnabled: async (h) => h,
        onOpenServiceTab: () => {},
        onOpenServices: () => {},
        onOpenSettings: () => {},
      }),
    );
    assert.match(remoteHtml, /通过安全本地代理映射到可点击的网址/);
    assert.match(remoteHtml, /常用端口快速配置/);
    for (const port of [3000, 5173, 8080, 9090, 8888, 6006, 7860]) {
      assert.match(remoteHtml, new RegExp(`data-service-preset-port="${port}"`));
    }
  } finally {
    setLocale('zh-CN');
  }
});

test('Task 3 (#14): NodesSecretBundlesSection renders plain-language intro, 4 Agent cards, and collapses crypto jargon in <details>', () => {
  try {
    setLocale('zh-CN');
    const devices: DeviceRecord[] = [
      {
        id: 'dev-phone-1',
        displayLabel: 'iPhone 16 Pro',
        status: 'active',
        scopes: ['session:read'],
        createdAt: NOW_MS - 100000,
        approvedAt: NOW_MS - 90000,
        revokedAt: null,
        lastSeenAt: NOW_MS - 1000,
        key: {
          deviceId: 'dev-phone-1',
          keyEpoch: 2,
          ed25519PublicKey: 'ed-pub',
          x25519PublicKey: 'x-pub',
          fingerprintSha256: 'fp-1',
          createdAt: NOW_MS - 100000,
        },
      },
    ];
    const bundles: OwnerSecretBundleSummary[] = [
      {
        bundleId: 'sb:v1:11111111-2222-4333-8444-555555555555',
        scopeType: 'provider',
        scopeId: 'codex',
        currentRevision: 3,
        currentKeyEpoch: 4,
        createdByDeviceId: 'dev-host-1',
        senderDeviceId: 'dev-host-1',
        senderKeyFingerprint: 'fp-sender-abc',
        recipientCount: 1,
        recipientDeviceIds: ['dev-phone-1'],
        aadSha256: 'aad-digest-123456',
        ciphertextSha256: 'cipher-digest-123456',
        recipientsDigest: 'rec-digest',
        manifestTranscriptHash: 'manifest-hash-123456',
        createdAt: NOW_MS - 60_000,
        updatedAt: NOW_MS - 60_000,
      },
    ];

    const html = renderToStaticMarkup(
      createElement(NodesSecretBundlesSection, {
        user: ADMIN_USER,
        hosts: [LOCAL_HOST],
        profiles: [],
        initialBundles: bundles,
        initialDevices: devices,
        initialAudit: [],
        loopbackSupported: true,
      }),
    );

    assert.match(
      html,
      /跨设备共享“密钥本身”：通过端到端加密，把不同 AI 工具的 API Key 或登录凭据安全同步到你的另一台电脑或手机；云端和中继全程只见密文、无法解密（需先在上方配对设备）。/,
    );
    for (const agent of ['codex', 'agy', 'claude-code', 'custom']) {
      assert.match(html, new RegExp(`data-secret-agent="${agent}"`));
    }
    assert.match(html, /Antigravity \(AGY\)/);
    assert.match(html, /Claude Code/);
    assert.match(html, /自定义凭据/);
    assert.match(html, /iPhone 16 Pro/);
    assert.match(html, /一键加密同步 Codex/);
    assert.match(
      html,
      /<details class="wp11-crypto-details" data-testid="wp11-bundle-crypto-details"><summary>高级加密校验详情<\/summary>/,
    );
    assert.match(html, /keyEpoch 4/);
    assert.match(html, /manifestTranscriptHash/);
    assert.match(html, /AAD SHA-256/);
  } finally {
    setLocale('zh-CN');
  }
});

test('59-quota-services-sync.css obeys theme hygiene, line budget, and zero literal colors or color transitions; i18n keys match 1:1', () => {
  const cssPath = path.join(webSrc, 'styles/components/59-quota-services-sync.css');
  const css = fs.readFileSync(cssPath, 'utf8');
  const lines = css.split(/\r?\n/).length;
  assert.ok(lines <= 800, `59-quota-services-sync.css must stay <= 800 lines (got ${lines})`);

  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/#[0-9a-f]{3,8}\b/i.test(withoutComments), false);
  assert.equal(/\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(withoutComments), false);
  assert.equal(
    /transition\s*:[^;]*\b(?:color|background-color|border-color)\b/i.test(withoutComments),
    false,
  );

  const themeCss = fs.readFileSync(path.join(webSrc, 'styles/theme.css'), 'utf8');
  const definedVars = new Set(
    Array.from(themeCss.matchAll(/(--[a-z0-9-]+)\s*:/gi), (m) => m[1]),
  );
  const usedVars = Array.from(
    withoutComments.matchAll(/var\(\s*(--[a-z0-9-]+)/gi),
    (m) => m[1],
  );
  const undefinedVars = usedVars.filter((name) => !definedVars.has(name));
  assert.deepEqual(undefinedVars, []);

  assert.deepEqual(Object.keys(zhCN).sort(), Object.keys(enUS).sort());
  assert.match(css, /\.usage-quota-card--agy\s+\.usage-quota-card__badges\s*\{[^}]*flex-shrink:\s*0;[^}]*white-space:\s*nowrap;/s);
});
