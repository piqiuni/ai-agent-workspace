import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFixturePreferenceStorage } from '../src/features/settings/fixtureStorage';
import { MobileSettingsController } from '../src/features/settings/settingsController';
import { validatePreferencePatch } from '../src/features/settings/settingsPolicy';
import { DEFAULT_MOBILE_PREFERENCES } from '../src/features/settings/types';
import { createFixtureTemplateGateway } from '../src/features/templates/fixtureGateway';
import { MobileTemplateController } from '../src/features/templates/templateController';
import { createFixtureUsageGateway } from '../src/features/usage/fixtureGateway';
import { MobileUsageController } from '../src/features/usage/usageController';
import {
  formatUsageBudgetBillingMode,
  formatUsageUsd,
} from '../src/features/usage/usageFormat';
import { copyFor } from '../src/i18n/copy';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const mobileRoot = path.resolve(testDir, '..');

function source(relativePath: string): string {
  return fs.readFileSync(path.join(mobileRoot, relativePath), 'utf8');
}

function infoRowFor(sourceText: string, titleExpression: string): string {
  const marker = `title={${titleExpression}}`;
  const markerIndex = sourceText.indexOf(marker);
  assert.notEqual(markerIndex, -1, `missing ${marker}`);
  const start = sourceText.lastIndexOf('<InfoRow', markerIndex);
  const end = sourceText.indexOf('/>', markerIndex);
  assert.ok(start >= 0 && end > start, `unterminated InfoRow for ${marker}`);
  return sourceText.slice(start, end + 2);
}

test('More exposes direct Usage, Templates, and Settings routes while keeping later entries pending', () => {
  const more = source('app/(tabs)/more.tsx');

  const usage = infoRowFor(more, 'copy.more.usage');
  assert.match(usage, /detail=\{copy\.usage\.subtitle\}/);
  assert.match(usage, /onPress=\{\(\) => router\.push\('\/usage'\)\}/);
  assert.match(usage, /testID="open-usage"/);

  const templates = infoRowFor(more, 'copy.more.templates');
  assert.match(templates, /detail=\{copy\.templates\.subtitle\}/);
  assert.match(templates, /onPress=\{\(\) => router\.push\('\/templates'\)\}/);
  assert.match(templates, /testID="open-templates"/);

  const settings = infoRowFor(more, 'copy.settings.title');
  assert.match(settings, /detail=\{copy\.settings\.subtitle\}/);
  assert.match(settings, /onPress=\{\(\) => router\.push\('\/settings'\)\}/);
  assert.match(settings, /testID="open-settings"/);

  for (const [expression, detail, route, testId] of [
    ['copy.more.services', 'copy.services.subtitle', '/services', 'open-services'],
    ['copy.more.diagnostics', 'copy.diagnostics.subtitle', '/diagnostics', 'open-diagnostics'],
  ] as const) {
    const row = infoRowFor(more, expression);
    assert.match(row, new RegExp(`detail=\\{${detail.replace(/\./g, '\\.')}\\}`));
    assert.match(row, new RegExp(`onPress=\\{\\(\\) => router\\.push\\('${route}'\\)\\}`));
    assert.match(row, new RegExp(`testID="${testId}"`));
    assert.doesNotMatch(row, /\bunavailable\b/);
  }
  assert.match(more, /accessibilityRole="button"/);
  assert.match(more, /accessibilityState=\{unavailable \? \{ disabled: true \} : undefined\}/);
  assert.match(more, /<ChevronRight/);
});

test('Expo routes gate development fixtures and preserve production state boundaries', () => {
  const layout = source('app/_layout.tsx');
  for (const route of ['usage', 'templates', 'services', 'diagnostics', 'settings']) {
    assert.match(layout, new RegExp(`<Stack\\.Screen name="${route}"`));
  }

  const servicesRoute = source('app/services.tsx');
  assert.match(servicesRoute, /useGatewaySource\(\)/);
  assert.match(servicesRoute, /useGatewayServices\(source, true\)/);
  assert.match(servicesRoute, /<ProductionEntryState/);
  assert.match(servicesRoute, /<ServicesListView/);
  assert.doesNotMatch(servicesRoute, /demoData|fixtureGateway|useFixture/);

  const diagnosticsRoute = source('app/diagnostics.tsx');
  assert.match(diagnosticsRoute, /useGatewaySource\(\)/);
  assert.match(diagnosticsRoute, /useGatewayDiagnostics\(source, true\)/);
  assert.match(diagnosticsRoute, /<ProductionEntryState/);
  assert.match(diagnosticsRoute, /<DiagnosticsView/);
  assert.doesNotMatch(diagnosticsRoute, /demoData|fixtureGateway|useFixture/);

  const usageRoute = source('app/usage.tsx');
  assert.match(usageRoute, /useGatewaySource\(\)/);
  assert.match(usageRoute, /classifyProductionEntryCondition\(source, demoPreviewAvailable\)/);
  assert.match(usageRoute, /demoRuntime\.useDemoUsage\(demoEnabled, scenarioId\)/);
  assert.match(usageRoute, /useGatewayUsage\(source, !demoEnabled\)/);
  assert.match(usageRoute, /<ProductionEntryState/);
  assert.doesNotMatch(usageRoute, /trackingIssue="#414"/);
  assert.doesNotMatch(usageRoute, /useFixtureUsage|fixtureGateway/);
  assert.match(usageRoute, /<UsageSummaryView/);
  assert.match(usageRoute, /onLoad=\{\(range\) => demo\.reload\(range\)\}/);
  assert.match(usageRoute, /onLoad=\{\(range\) => real\.reload\(range\)\}/);
  assert.match(usageRoute, /onRefresh=\{\(\) => demo\.reload\(\)\}/);
  assert.match(usageRoute, /onRefresh=\{\(\) => real\.reload\(\)\}/);
  assert.match(usageRoute, /backAction=\{\{ label: copy\.common\.back, onPress: \(\) => router\.back\(\) \}\}/);

  const templatesRoute = source('app/templates.tsx');
  assert.match(templatesRoute, /useGatewaySource\(\)/);
  assert.match(templatesRoute, /demoRuntime\.useDemoTemplates\(/);
  assert.match(templatesRoute, /useGatewayTemplates\(source, !demoEnabled\)/);
  assert.match(templatesRoute, /<ProductionEntryState/);
  assert.doesNotMatch(templatesRoute, /trackingIssue="#414"/);
  assert.doesNotMatch(templatesRoute, /demoData|useFixtureTemplates|fixtureGateway/);
  assert.match(templatesRoute, /useOfflineData\(\)/);
  assert.match(templatesRoute, /<TemplateCatalogView/);
  assert.match(templatesRoute, /onRefresh=\{demo\.refresh\}/);
  assert.match(templatesRoute, /onRefresh=\{real\.refresh\}/);
  assert.match(templatesRoute, /onInsertDraft=\{insertDraft\}/);
  assert.match(templatesRoute, /real\.selectForDraft\(templateId\)/);
  assert.match(templatesRoute, /saveDraft\(\{/);
  assert.match(templatesRoute, /backAction=\{\{ label: copy\.common\.back, onPress: \(\) => router\.back\(\) \}\}/);

  const settingsRoute = source('app/settings.tsx');
  assert.match(settingsRoute, /settingsState/);

  const composeRoute = source('app/compose.tsx');
  assert.match(composeRoute, /useGatewaySource\(\)/);
  assert.match(composeRoute, /useGatewayCompose\(source, !demoEnabled/);
  assert.match(composeRoute, /<ProductionEntryState/);
  assert.match(composeRoute, /<ComposeView/);
  assert.doesNotMatch(composeRoute, /demoData|fixtureGateway/);
  assert.match(settingsRoute, /updateSettings/);
  assert.match(settingsRoute, /resetSettings/);
  assert.match(settingsRoute, /reloadSettings/);
  assert.doesNotMatch(
    settingsRoute,
    /useFixtureSettings|useDeviceSettings|demoRuntime|fixtureStorage/,
  );
  assert.match(settingsRoute, /useGatewayConnection\(\)/);
  assert.match(settingsRoute, /<LightSettingsView/);
  assert.match(settingsRoute, /gateways=\{gateways\}/);
  assert.match(settingsRoute, /onUpdate=\{updateSettings\}/);
  assert.match(settingsRoute, /onReset=\{resetSettings\}/);
  assert.match(settingsRoute, /onReload=\{reloadSettings\}/);
  assert.match(settingsRoute, /backAction=\{\{ label: copy\.common\.back, onPress: \(\) => router\.back\(\) \}\}/);
  const shell = source('src/state/AppShellContext.tsx');
  assert.match(shell, /useDeviceSettings\(true\)/);
  assert.match(shell, /updateSettings\(\{ theme: mode \}\)/);
  assert.match(shell, /updateSettings\(\{ language: mode \}\)/);
  const more = source('app/(tabs)/more.tsx');
  assert.match(more, /onChange=\{setThemePreference\}/);

  for (const view of [
    'src/features/usage/UsageSummaryView.tsx',
    'src/features/templates/TemplateCatalogView.tsx',
    'src/features/settings/LightSettingsView.tsx',
  ]) {
    const viewSource = source(view);
    assert.match(viewSource, /<ScreenContainer/, view);
    assert.match(viewSource, /<ScreenHeader/, view);
    assert.match(viewSource, /backAction=\{backAction\}/, view);
  }
});

test('wired feature states keep empty, error, offline, and unavailable outcomes distinct', async () => {
  const usageReady = new MobileUsageController(createFixtureUsageGateway('ready'));
  await usageReady.load('7d');
  assert.equal(usageReady.getState().phase, 'ready');
  assert.ok(usageReady.getState().summary);
  await usageReady.dispose();

  const usageEmpty = new MobileUsageController(createFixtureUsageGateway('empty'));
  await usageEmpty.load('7d');
  assert.equal(usageEmpty.getState().phase, 'empty');
  assert.equal(usageEmpty.getState().summary?.isEmpty, true);
  assert.equal(usageEmpty.getState().errorCode, null);
  await usageEmpty.dispose();

  const usageError = new MobileUsageController(createFixtureUsageGateway('error'));
  await usageError.load('7d');
  assert.equal(usageError.getState().phase, 'error');
  assert.equal(usageError.getState().errorCode, 'usage_unknown');
  assert.equal(usageError.getState().summary, null);
  await usageError.dispose();

  const usageOffline = new MobileUsageController(createFixtureUsageGateway('ready'));
  await usageOffline.load('7d');
  usageOffline.markOffline();
  assert.equal(usageOffline.getState().phase, 'stale');
  assert.equal(usageOffline.getState().cached, true);
  assert.ok(usageOffline.getState().summary);
  await usageOffline.dispose();

  const templatesReady = new MobileTemplateController(createFixtureTemplateGateway('ready'));
  await templatesReady.load();
  assert.equal(templatesReady.getState().phase, 'ready');
  await templatesReady.dispose();

  const templatesEmpty = new MobileTemplateController(createFixtureTemplateGateway('empty'));
  await templatesEmpty.load();
  assert.equal(templatesEmpty.getState().phase, 'empty');
  assert.equal(templatesEmpty.getState().errorCode, null);
  await templatesEmpty.dispose();

  const templatesError = new MobileTemplateController(createFixtureTemplateGateway('error'));
  await templatesError.load();
  assert.equal(templatesError.getState().phase, 'error');
  assert.equal(templatesError.getState().errorCode, 'templates_unknown');
  assert.deepEqual(templatesError.getState().templates, []);
  await templatesError.dispose();

  const templatesOffline = new MobileTemplateController(
    createFixtureTemplateGateway('ready'),
  );
  await templatesOffline.load();
  templatesOffline.markOffline();
  assert.equal(templatesOffline.getState().phase, 'stale');
  assert.equal(templatesOffline.getState().cached, true);
  assert.ok(templatesOffline.getState().templates.length > 0);
  await templatesOffline.dispose();

  const unavailableSettings = new MobileSettingsController({
    async read() {
      throw new Error('synthetic read failure');
    },
    async write() {
      throw new Error('write should not be called');
    },
  });
  await unavailableSettings.load();
  assert.equal(unavailableSettings.getState().phase, 'error');
  assert.equal(unavailableSettings.getState().errorCode, 'preferences_unavailable');
  assert.deepEqual(unavailableSettings.getState().preferences, DEFAULT_MOBILE_PREFERENCES);
  await unavailableSettings.dispose();

  const corruptSettings = new MobileSettingsController(
    createFixturePreferenceStorage('{broken'),
  );
  await corruptSettings.load();
  assert.equal(corruptSettings.getState().phase, 'ready');
  assert.equal(corruptSettings.getState().errorCode, 'preferences_invalid');
  assert.deepEqual(corruptSettings.getState().preferences, DEFAULT_MOBILE_PREFERENCES);
  await corruptSettings.dispose();

  const usageView = source('src/features/usage/UsageSummaryView.tsx');
  for (const key of [
    'loadingTitle',
    'permissionTitle',
    'unsupportedTitle',
    'revokedTitle',
    'authRejectedTitle',
    'incompatibleTitle',
    'timeoutTitle',
    'offlineTitle',
    'errorTitle',
    'unknownTitle',
    'emptyTitle',
    'staleNotice',
    'mixedModels',
    'noMixedModels',
    'mixedModelNotice',
    'truncatedNotice',
    'modelsTruncatedNotice',
  ]) {
    assert.match(usageView, new RegExp(`copy\\.usage\\.${key}`), key);
  }
  assert.match(usageView, /summary\.truncatedArrays\.length > 0/);
  assert.match(usageView, /modelsTruncated\s*\?\s*null\s*:/);
  assert.match(usageView, /quotasTruncated\s*\?\s*copy\.usage\.truncatedNotice/);
  const templatesView = source('src/features/templates/TemplateCatalogView.tsx');
  for (const key of [
    'loadingTitle',
    'permissionTitle',
    'unsupportedTitle',
    'offlineTitle',
    'errorTitle',
    'unknownTitle',
    'emptyTitle',
    'draftInsertFailed',
  ]) {
    assert.match(templatesView, new RegExp(`copy\\.templates\\.${key}`), key);
  }
  const settingsView = source('src/features/settings/LightSettingsView.tsx');
  assert.match(settingsView, /copy\.settings\.loadingTitle/);
  assert.match(settingsView, /copy\.settings\.errorTitle/);
  assert.match(settingsView, /copy\.settings\.retry/);
});

test('light settings exposes only allowlisted theme, language, and connection preferences', async () => {
  for (const patch of [
    { theme: 'light' },
    { language: 'zh' },
    { connection: { preferredRoute: 'relay' } },
    { connection: { gatewayId: 'gw:v1:abc-123', preferredRoute: 'ssh' } },
  ]) {
    assert.equal(validatePreferencePatch(patch).ok, true, JSON.stringify(patch));
  }

  const rejected: Array<[unknown, string]> = [
    [{ apiKey: 'sk-synthetic123456' }, 'secret_write_forbidden'],
    [{ workspacePath: 'C:\\Users\\Alice\\project' }, 'path_write_forbidden'],
    [{ baseUrl: 'https://example.invalid' }, 'desktop_only_setting'],
    [
      { connection: { host: 'gateway.example.invalid', port: 22 } },
      'connection_details_desktop_only',
    ],
    [{ displayDensity: 'compact' }, 'desktop_only_setting'],
  ];
  for (const [patch, code] of rejected) {
    const result = validatePreferencePatch(patch);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, code);
  }

  const settingsView = source('src/features/settings/LightSettingsView.tsx');
  for (const key of [
    'themeSystem',
    'themeDark',
    'themeLight',
    'languageSystem',
    'languageChinese',
    'languageEnglish',
    'routeAuto',
    'routeRelay',
    'routeSsh',
    'selectedGateway',
    'noPairedGateways',
  ]) {
    assert.match(settingsView, new RegExp(`copy\\.settings\\.${key}`), key);
  }
  const shell = source('src/state/AppShellContext.tsx');
  assert.match(shell, /languagePreference/);
  assert.match(shell, /setLanguagePreference/);
  assert.match(shell, /resolveMobileLocale\(languagePreference\)/);

  const storage = createFixturePreferenceStorage();
  const controller = new MobileSettingsController(storage);
  await controller.load();
  const updated = await controller.update({
    theme: 'light',
    language: 'zh',
    connection: { gatewayId: 'gw:v1:abc-123', preferredRoute: 'relay' },
  });
  assert.equal(updated.ok, true);
  assert.deepEqual(updated.preferences, {
    ...DEFAULT_MOBILE_PREFERENCES,
    theme: 'light',
    language: 'zh',
    connection: { gatewayId: 'gw:v1:abc-123', preferredRoute: 'relay' },
  });
  await controller.dispose();
});

test('subscription budgets qualify USD amounts inline with bilingual billingMode copy', async () => {
  const english = copyFor('en');
  const chinese = copyFor('zh');

  const englishSubscription = formatUsageBudgetBillingMode('subscription', english);
  const chineseSubscription = formatUsageBudgetBillingMode('subscription', chinese);
  assert.match(englishSubscription, /Subscription billing/i);
  assert.match(englishSubscription, /API-equivalent/i);
  assert.match(englishSubscription, /not an actual charge/i);
  assert.match(chineseSubscription, /订阅计费/);
  assert.match(chineseSubscription, /API 等效估算/);
  assert.match(chineseSubscription, /不代表实际扣费/);

  assert.notEqual(
    formatUsageBudgetBillingMode('api', english),
    englishSubscription,
  );
  assert.notEqual(
    formatUsageBudgetBillingMode('mixed', english),
    englishSubscription,
  );
  assert.match(formatUsageBudgetBillingMode('mixed', english), /API-equivalent/i);
  assert.match(formatUsageBudgetBillingMode('mixed', chinese), /API 等效估算/);
  assert.equal(formatUsageUsd(2), '$2.00');

  const quotaSource = source('src/features/usage/UsageQuotaSections.tsx');
  assert.match(
    quotaSource,
    /formatUsageBudgetBillingMode\(budget\.billingMode, copy\)/,
  );
  assert.match(quotaSource, /\{billingLabel\}/);

  const controller = new MobileUsageController(createFixtureUsageGateway('ready'));
  await controller.load('7d');
  const subscriptionBudget = controller
    .getState()
    .summary?.budgets.find((budget) => budget.billingMode === 'subscription');
  assert.ok(subscriptionBudget);
  assert.equal(
    formatUsageBudgetBillingMode(subscriptionBudget.billingMode, english),
    englishSubscription,
  );
  await controller.dispose();
});
