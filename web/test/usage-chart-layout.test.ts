import assert from 'node:assert/strict';
import test from 'node:test';
import { chartColumns } from '../src/views/usage/usageChartLayout';

test('usage charts keep labels separated and columns disjoint across compact and long ranges', () => {
  for (const width of [165, 230, 620, 1120]) {
    for (const days of [1, 2, 7, 8, 14, 30, 90, 365]) {
      const { ticks, stepX, barW } = chartColumns(days, width);
      assert.ok(barW > 0 && barW < stepX);
      assert.ok(ticks.has(0) && ticks.has(days - 1));
      const indices = [...ticks];
      for (let i = 1; i < indices.length; i++) {
        assert.ok((indices[i]! - indices[i - 1]!) * stepX >= 36);
      }
    }
  }
});
