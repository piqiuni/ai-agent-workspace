import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ApiError, type Host, type HostProviderAuthGroup } from '../src/lib/api';
import {
  disabledJob,
  failJob,
  idleJob,
  isHostActionable,
  jobPhaseForFailure,
  probeResultJobPhase,
  providerJobLastSuccessAt,
  providerProbeJobPhase,
  startJob,
  telemetryStatusJobPhase,
} from '../src/lib/hostStatusJobs';
import { TELEMETRY_DEFAULT_METRICS } from '../src/lib/telemetryPrefs';
import { setLocale } from '../src/i18n/store';
import { HostResourceCard } from '../src/views/nodes/HostResourceCard';

Object.assign(globalThis, { React });

const now = Date.now();
const disabledHost: Host = {
  id: 'disabled-host',
  name: 'disabled-host',
  kind: 'ssh',
  enabled: false,
  status: 'offline',
  error: null,
};
const cliGroup: HostProviderAuthGroup = {
  hostId: disabledHost.id,
  name: disabledHost.name,
  kind: disabledHost.kind,
  providers: [
    {
      provider: 'codex',
      availability: 'available',
      version: '0.172.0',
      loginStatus: 'authenticated',
      cachedAt: now - 5_000,
      expiresAt: now + 60_000,
      stale: false,
      errorKind: null,
    },
  ],
};

test('#444 disabled Host results are non-actionable and guarded', () => {
  const apiError = new ApiError(409, 'host is disabled', 'conflict', null, {
    kind: 'disabled',
    disabled: true,
  });
  assert.equal(jobPhaseForFailure(apiError), 'disabled');
  assert.equal(isHostActionable(disabledHost), false);
  assert.equal(telemetryStatusJobPhase('disabled'), 'disabled');
  assert.equal(
    probeResultJobPhase({ ok: false, disabled: true, kind: 'disabled' }),
    'disabled',
  );
  const state = disabledJob(startJob(idleJob(now - 10_000), now - 1_000), now);
  assert.equal(state.phase, 'disabled');
  assert.equal(state.lastSuccessAt, now - 10_000);
});

test('#444 failed cached Provider rows keep business failures and no seeded success', () => {
  assert.equal(providerProbeJobPhase({ availability: 'missing', errorKind: 'cli-missing' }), 'error');
  assert.equal(
    providerProbeJobPhase({ availability: 'missing', errorKind: 'cli-not-executable' }),
    'error',
  );
  assert.equal(
    providerProbeJobPhase({ availability: 'unsupported', errorKind: 'not-configured' }),
    'error',
  );
  assert.equal(
    providerProbeJobPhase({ availability: 'unsupported', errorKind: 'unsupported-host' }),
    'error',
  );
  assert.equal(providerProbeJobPhase({ availability: null, errorKind: null }), 'idle');
  assert.equal(telemetryStatusJobPhase('fresh'), 'success');
  assert.equal(telemetryStatusJobPhase('stale'), 'error');
  assert.equal(telemetryStatusJobPhase('offline'), 'error');
  assert.equal(telemetryStatusJobPhase('unsupported'), 'error');
  assert.equal(probeResultJobPhase({ ok: true, kind: undefined }), 'success');
  assert.equal(probeResultJobPhase({ ok: false, kind: 'timeout' }), 'timeout');
  assert.equal(probeResultJobPhase({ ok: false, kind: 'unreachable' }), 'error');
  const cachedFailure = {
    ...cliGroup.providers[0]!,
    availability: 'missing' as const,
    errorKind: 'cli-missing' as const,
    cachedAt: now,
  };
  const failedRefresh = failJob(startJob(idleJob(), now - 1_000), 'error', 'missing', now);
  assert.equal(providerJobLastSuccessAt(cachedFailure, failedRefresh), null);
  assert.equal(providerJobLastSuccessAt(cachedFailure), null);
});

test('#444 disabled Host card has no retry or skip controls', () => {
  setLocale('zh-CN');
  const state = disabledJob(idleJob(now - 10_000), now);
  const html = renderToStaticMarkup(
    createElement(HostResourceCard, {
      host: disabledHost,
      sample: null,
      probe: { ok: false, disabled: true, kind: 'disabled', detail: 'host is disabled' },
      cliGroup,
      telemetryGraceMs: 15_000,
      paused: false,
      metrics: TELEMETRY_DEFAULT_METRICS,
      toggleBusy: false,
      telemetryState: state,
      probeState: state,
      cliProviderStates: { codex: state },
      onProbe: () => {},
      onRetryProbe: () => {},
      onSkipProbe: () => {},
      onRefreshCli: () => {},
      onRetryCliProvider: () => {},
      onSkipCliProvider: () => {},
      onToggleHost: () => {},
      onEditHost: () => {},
      onRetryTelemetry: () => {},
      onSkipTelemetry: () => {},
    }),
  );
  assert.match(html, /data-nodes-telemetry-state="disabled"/);
  assert.match(html, /data-nodes-probe-state="disabled-host"[^>]*data-probe-phase="disabled"/);
  assert.match(html, /data-nodes-cli-row="disabled-host:codex"[^>]*data-cli-phase="disabled"/);
  assert.match(html, /已禁用/);
  assert.doesNotMatch(html, /data-node-retry-probe|data-node-skip-probe/);
  assert.doesNotMatch(html, /data-nodes-retry-telemetry|data-nodes-skip-telemetry/);
  assert.doesNotMatch(html, /data-cli-retry|data-cli-skip/);
  assert.doesNotMatch(html, /data-nodes-refresh-cli/);
});
