import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as growth from '../src/growth.js';
import { fixture } from './helpers.js';

const day = '2026-10-30';
const history = Array.from({ length: 31 }, (_, i) => ({
  day: new Date(Date.parse('2026-09-30T00:00:00Z') + i * 86400000).toISOString().slice(0, 10), stars: 100 + i * 10,
}));

test('exact 1/7/30-day windows use real endpoints, ratios and inclusive daily coverage', () => {
  const result = growth.calculateGrowth(history, day);
  for (const n of [1, 7, 30] as const) {
    assert.equal(result[n].delta, n * 10);
    assert.equal(result[n].rate, n * 10 / (400 - n * 10));
    assert.equal(result[n].coverage, 1);
    assert.equal(result[n].observedDays, n + 1);
    assert.equal(result[n].status, 'complete');
  }
});

test('missing middle dates preserve net change but disclose incomplete coverage', () => {
  const r = growth.calculateGrowth(history.filter(s => s.day !== '2026-10-27'), day)[7];
  assert.equal(r.delta, 70); assert.equal(r.rate, 70 / 330);
  assert.equal(r.coverage, 7 / 8); assert.equal(r.status, 'incomplete');
});

test('first collection, missing baseline and missing current stay null instead of zero', () => {
  const first = growth.calculateGrowth([{ day, stars: 400 }], day);
  assert.equal(first[1].status, 'insufficient_history');
  assert.equal(first[30].delta, null); assert.equal(first[30].rate, null);
  assert.equal(first[30].coverage, 1 / 31);
  const gap = growth.calculateGrowth(history.filter(s => s.day !== '2026-10-23'), day)[7];
  assert.equal(gap.status, 'missing_baseline'); assert.equal(gap.delta, null);
  const missing = growth.calculateGrowth(history.slice(0, -1), day)[1];
  assert.equal(missing.status, 'missing_current'); assert.equal(missing.delta, null);
  assert.equal(growth.calculateGrowth([], day)[30].coverage, 0);
});

test('zero baselines, unchanged and falling stars have explicit mathematical meanings', () => {
  for (const [before, after, delta, rate] of [[0, 10, 10, null], [10, 10, 0, 0], [100, 80, -20, -0.2]]) {
    const r = growth.calculateGrowth([{ day: '2026-10-29', stars: before! }, { day, stars: after! }], day)[1];
    assert.equal(r.delta, delta); assert.equal(r.rate, rate); assert.equal(r.status, 'complete');
  }
});

test('historical dates ignore future snapshots and calendar windows cross leap days', () => {
  const r = growth.calculateGrowth(history, '2026-10-23')[7];
  assert.equal(r.delta, 70); assert.equal(r.observedDays, 8);
  const leap = growth.calculateGrowth([{ day: '2024-02-29', stars: 100 }, { day: '2024-03-01', stars: 125 }], '2024-03-01')[1];
  assert.equal(leap.baselineDay, '2024-02-29'); assert.equal(leap.delta, 25);
});

test('batch reads only selected candidates and retain earliest history before the 31-day range', () => {
  const f = fixture();
  try {
    const save = f.db.prepare('INSERT INTO snapshots VALUES(?,?,?)');
    for (const s of history.filter(s => s.day !== '2026-09-30')) save.run('a/repo', s.day, s.stars);
    save.run('a/repo', '2020-01-01', 1);
    save.run('a/repo', '2026-10-31', 500);
    save.run('b/repo', '2026-10-29', 20);
    const result = growth.loadGrowth(f.db, day);
    assert.deepEqual([...result.keys()], ['a/repo']);
    assert.equal(result.get('a/repo')![30].status, 'missing_baseline');
    assert.equal(result.get('a/repo')![30].observedDays, 30);
    assert.equal(growth.loadGrowth(f.db, '2000-01-01').size, 0);
  } finally { f.close(); }
});
