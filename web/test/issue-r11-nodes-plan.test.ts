import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { isMissingProjectError } from '../src/views/plan/planLoadErrors';
import {
  hasAnyMetricData,
  humanizeTelemetryFailure,
  looksLikeRawException,
  readTelemetryPayload,
} from '../src/views/nodes/telemetryError';
import { zhCN } from '../src/i18n/locales/zh-CN';
import { enUS } from '../src/i18n/locales/en-US';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => fs.readFileSync(path.resolve(HERE, '..', rel), 'utf8');

test('telemetry payload reader is null-safe', () => {
  assert.equal(readTelemetryPayload(undefined), null);
  assert.equal(readTelemetryPayload({}), null);
  assert.equal(readTelemetryPayload({ telemetry: null }), null);
  assert.deepEqual(readTelemetryPayload({ telemetry: { status: 'fresh' } }), { status: 'fresh' });
});

test('failure pill is humanised, raw detail goes to tooltip', () => {
  const raw = "Cannot read properties of undefined (reading 'refreshState')";
  assert.ok(looksLikeRawException(raw));
  const view = humanizeTelemetryFailure(raw, '遥测暂不可用 · 重试', 'x');
  assert.equal(view.label, '遥测暂不可用 · 重试');
  assert.equal(view.detail, raw);
  assert.equal(humanizeTelemetryFailure('', 'L', 'fallback').detail, 'fallback');
});

test('metric data detection drives skeleton vs tiles', () => {
  assert.equal(hasAnyMetricData(null), false);
  assert.equal(hasAnyMetricData({ cpuPercent: null, memory: null, disk: null, gpu: null } as never), false);
  assert.equal(hasAnyMetricData({ cpuPercent: 3 } as never), true);
});

test('missing project is classified as onboarding, not an error', () => {
  assert.equal(isMissingProjectError({ status: 404, message: 'x' }), true);
  assert.equal(isMissingProjectError(new Error('Project not found')), true);
  assert.equal(isMissingProjectError(new Error('network down')), false);
  assert.equal(isMissingProjectError(null), false);
});

test('i18n keys exist in both locales', () => {
  for (const key of [
    'shell.nodes.hosts.telemetryUnavailable', 'shell.nodes.hosts.skeletonLabel',
    'pm.error.retry', 'pm.notFound.title', 'pm.notFound.desc',
  ]) {
    assert.ok((zhCN as Record<string, string>)[key], `zh ${key}`);
    assert.ok((enUS as Record<string, string>)[key], `en ${key}`);
  }
});

test('r11 css uses tokens only and files stay small', () => {
  const css = read('src/styles/components/91-nodes-plan-r11.css');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|backdrop-filter/.test(css));
  assert.ok(!/font-size:\s*\d+px/.test(css));
  for (const f of ['src/views/plan/PlanView.tsx', 'src/views/nodes/HostResourceCard.tsx', 'src/views/nodes/NodesRemoteView.tsx']) {
    assert.ok(read(f).split('\n').length <= 800, f);
  }
  assert.match(read('src/views/nodes/NodesRemoteView.tsx'), /readTelemetryPayload/);
});
