import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calculateGrowth } from '../src/growth.js';
import { classifyDailyGrowth, parseRadarFilters } from '../src/radar-filters.js';

const metric = (baseline: number | null, current: number) => calculateGrowth([
  ...(baseline === null ? [] : [{ day: '2026-10-31', stars: baseline }]),
  { day: '2026-11-01', stars: current },
], '2026-11-01')[1];

test('daily filters parse optional thresholds, percentages, zero and invalid requests', () => {
  assert.deepEqual(parseRadarFilters(new URLSearchParams()), {});
  assert.deepEqual(parseRadarFilters(new URLSearchParams('min_delta=&min_rate=')), {});
  assert.deepEqual(parseRadarFilters(new URLSearchParams('min_delta=20&min_rate=0.29')), { minDelta: 20, minRatePercent: 0.29 });
  assert.deepEqual(parseRadarFilters(new URLSearchParams('min_delta=0&min_rate=0')), { minDelta: 0, minRatePercent: 0 });
  for (const query of ['min_delta=-1', 'min_delta=1.5', 'min_delta=NaN', 'min_delta=9007199254740992',
    'min_rate=Infinity', 'min_rate=-1', 'min_rate=1.234', 'min_rate=1e3', 'min_rate=%3Cscript%3E',
    'min_delta=1&min_delta=2', 'min_rate=&min_rate=2']) {
    assert.throws(() => parseRadarFilters(new URLSearchParams(query)), /筛选/);
  }
});

test('daily filter classification preserves unknowns, AND semantics and inclusive boundaries', () => {
  const filters = { minDelta: 20, minRatePercent: 20 };
  assert.equal(classifyDailyGrowth(metric(10, 30), filters), 'matched');
  assert.equal(classifyDailyGrowth(metric(100, 120), filters), 'matched');
  assert.equal(classifyDailyGrowth(metric(10000, 10030), filters), 'excluded');
  assert.equal(classifyDailyGrowth(metric(100, 110), filters), 'excluded');
  assert.equal(classifyDailyGrowth(metric(0, 30), filters), 'pending');
  assert.equal(classifyDailyGrowth(metric(null, 30), filters), 'pending');
  assert.equal(classifyDailyGrowth(metric(0, 10), filters), 'excluded');
  assert.equal(classifyDailyGrowth(metric(0, 30), { minDelta: 20 }), 'matched');
  assert.equal(classifyDailyGrowth(metric(null, 30), {}), 'matched');
  assert.equal(classifyDailyGrowth(metric(100, 100), { minDelta: 0, minRatePercent: 0 }), 'matched');
  assert.equal(classifyDailyGrowth(metric(100, 99), { minDelta: 0 }), 'excluded');
  assert.equal(classifyDailyGrowth(metric(10000, 10029), { minRatePercent: 0.29 }), 'matched');
});
