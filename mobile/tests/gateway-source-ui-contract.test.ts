import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function source(relativePath: string): string {
  return fs.readFileSync(path.join(mobileRoot, relativePath), 'utf8');
}

test('root layout provides GatewaySource and never uses a preview cache scope', () => {
  const layout = source('app/_layout.tsx');
  assert.match(layout, /<GatewaySourceProvider>/);
  assert.match(layout, /offlinePartitionForGatewaySource\(source\)/);
  assert.match(layout, /<ScopedOfflineDataProvider>/);
  assert.match(layout, /demoRuntime\.available/);
  assert.doesNotMatch(layout, /encrypted-at-rest|NativeEncryptedStorage|controller=/);
  const offlineProvider = source('src/features/drafts/OfflineDataProvider.tsx');
  assert.doesNotMatch(offlineProvider, /gw:v1:preview|preview-user|PREVIEW_SCOPE/);
  assert.match(offlineProvider, /DO_NOT_PERSIST_POLICY/);
  assert.match(offlineProvider, /policy: DO_NOT_PERSIST_POLICY/);
});

test('connection surfaces explicitly distinguish demo simulation from the real Gateway', () => {
  const header = source('src/components/GatewayHeader.tsx');
  assert.match(header, /useGatewaySource\(\)/);
  assert.match(header, /sourceDemo/);
  assert.match(header, /sourceReal/);
  assert.match(header, /instanceMarker/);
  const summary = source('src/features/connect/ConnectionSummaryCard.tsx');
  assert.match(summary, /useGatewaySource\(\)/);
  assert.match(summary, /sourceDemo/);
  assert.match(summary, /sourceRealReadyBody/);
});

test('AppShell does not start in a writable demo-ready state', () => {
  const shell = source('src/state/AppShellContext.tsx');
  assert.match(shell, /useState<ScenarioId>\('loading'\)/);
  assert.doesNotMatch(shell, /useState<ScenarioId>\('ready'\)/);
  assert.match(shell, /useState\(false\)/);
  assert.match(shell, /demoPreviewEnabled/);
  assert.match(shell, /useDeviceSettings\(true\)/);
  const more = source('src/i18n/locales/connectSourceCopy.ts');
  assert.match(more, /Demo simulation/);
  assert.match(more, /演示模拟/);
});

test('demo mode is explicit and the More preview selector is unavailable in real-ready mode', () => {
  const provider = source('src/features/connect/GatewaySourceProvider.tsx');
  const boundary = source('src/features/connect/gatewayStreamBoundary.ts');
  assert.match(provider, /demoSelected: demoPreviewAvailable && demoPreviewEnabled/);
  assert.match(provider, /retainedCacheScope: retainedCacheScopeRef\.current/);
  assert.match(provider, /setDemoPreviewEnabled\(false\)/);
  assert.match(provider, /openGatewaySourceStream\(\s*connection,\s*activeInvalidationsRef\.current,/);
  assert.match(boundary, /event\.kind === 'closed' \|\| event\.kind === 'resync-required'/);
  assert.match(boundary, /close: async \(\) =>/);
  assert.match(boundary, /activeInvalidations\.delete\(entry\)/);
  const more = source('app/(tabs)/more.tsx');
  assert.match(more, /useGatewaySource\(\)/);
  assert.match(more, /canChooseDemo/);
  assert.match(more, /demoPreviewAvailable &&/);
  assert.match(more, /gatewaySource\.mode === 'real-not-ready'/);
  assert.match(more, /gatewaySource\.reason === 'no-gateway'/);
  assert.match(more, /demoPreviewEnabled \?/);
  assert.match(more, /onChange=\{setThemePreference\}/);
});

test('Direct Assistant consumes GatewaySource without a fixture fallback in real modes', () => {
  const assistant = source('app/assistant.tsx');
  const layout = source('app/_layout.tsx');
  const hook = source('src/features/models/useDirectAssistant.ts');
  const provider = source('src/features/models/DirectAssistantProvider.tsx');
  const session = source('src/features/models/directAssistantSession.ts');
  const selection = source('src/features/models/createDirectAssistantClient.ts');
  assert.match(assistant, /useGatewaySource\(\)/);
  assert.match(assistant, /useDirectAssistant\(\)/);
  assert.match(assistant, /source\.mode === 'real-not-ready'/);
  assert.doesNotMatch(assistant, /useFixtureAssistant|createFixtureModelGateway/);
  assert.match(assistant, /buildDirectAssistantScreenModel\(/);
  assert.match(assistant, /editable=\{screen\.editable\}/);
  assert.match(assistant, /screen\.errorNotice/);
  assert.match(assistant, /screen\.recoveryAction/);
  assert.match(assistant, /screen\.terminalGuidance/);
  assert.match(assistant, /copy\.models\.rejected/);
  assert.match(assistant, /copy\.models\.checkStatus/);
  assert.match(layout, /<DirectAssistantProvider>[\s\S]*<RootNavigator\s*\/>/);
  assert.match(provider, /new DirectAssistantSession\(\)/);
  assert.match(provider, /session\.sync\(source\)/);
  assert.match(provider, /gateway_not_ready/);
  assert.match(hook, /createContext<DirectAssistantScopeValue \| null>/);
  assert.match(session, /GatewayModelClientBinding/);
  assert.match(session, /connectionEpoch/);
  assert.match(session, /\.resume\(\)/);
  assert.match(session, /clearSource\(\)/);
  assert.match(selection, /source\.mode === 'real-ready'[\s\S]*createGatewayModelClient/);
  assert.match(selection, /source\.mode === 'demo'[\s\S]*demoRuntime\.createDirectAssistantClient/);
  assert.match(selection, /return null;\s*\}/);
});
