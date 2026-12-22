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
  const offlineProvider = source('src/features/drafts/OfflineDataProvider.tsx');
  assert.doesNotMatch(offlineProvider, /gw:v1:preview|preview-user|PREVIEW_SCOPE/);
  assert.match(offlineProvider, /do-not-persist/);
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
  const more = source('src/i18n/locales/connectSourceCopy.ts');
  assert.match(more, /Demo simulation/);
  assert.match(more, /演示模拟/);
});
