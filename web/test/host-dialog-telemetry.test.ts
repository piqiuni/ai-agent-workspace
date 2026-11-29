import assert from 'node:assert/strict';
import test from 'node:test';

import { shouldApplyTelemetryResponse } from '../src/views/HostDialog';

test('telemetry applies only the latest request response', () => {
  assert.equal(shouldApplyTelemetryResponse(3, 3), true);
  assert.equal(shouldApplyTelemetryResponse(2, 3), false);
  assert.equal(shouldApplyTelemetryResponse(4, 3), false);
});
