import type { Db } from './db.js';

export const growthWindows = [1, 7, 30] as const;
export type GrowthWindow = typeof growthWindows[number];
export interface Snapshot { day: string; stars: number }
export interface StarGrowth {
  baselineDay: string;
  delta: number | null;
  /** Fraction, not percentage points. Null when baseline is zero or absent. */
  rate: number | null;
  observedDays: number;
  expectedDays: number;
  coverage: number;
  status: 'complete' | 'incomplete' | 'insufficient_history' | 'missing_baseline' | 'missing_current';
}
export type GrowthMetrics = Record<GrowthWindow, StarGrowth>;

const daysBefore = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) - n * 86400000).toISOString().slice(0, 10);

/** Exact calendar endpoints only; missing middle observations do not invalidate net change. */
export function calculateGrowth(snapshots: readonly Snapshot[], day: string, firstObservedDay?: string): GrowthMetrics {
  const observed = new Map(snapshots.filter(s => s.day <= day).map(s => [s.day, s.stars]));
  const first = firstObservedDay ?? [...observed.keys()].sort()[0];
  const current = observed.get(day);
  return Object.fromEntries(growthWindows.map(n => {
    const baselineDay = daysBefore(day, n), baseline = observed.get(baselineDay);
    const observedDays = [...observed.keys()].filter(d => d >= baselineDay).length;
    const expectedDays = n + 1;
    const delta = current === undefined || baseline === undefined ? null : current - baseline;
    const status: StarGrowth['status'] = current === undefined ? 'missing_current'
      : baseline === undefined ? (!first || first > baselineDay ? 'insufficient_history' : 'missing_baseline')
      : observedDays < expectedDays ? 'incomplete' : 'complete';
    return [n, { baselineDay, delta, rate: delta === null || !baseline ? null : delta / baseline,
      observedDays, expectedDays, coverage: observedDays / expectedDays, status }];
  })) as GrowthMetrics;
}

/** One bounded history read for all candidates observed on the selected day. */
export function loadGrowth(db: Db, day: string): Map<string, GrowthMetrics> {
  const rows = db.prepare(`SELECT s.full_name,h.day,h.stars,
      (SELECT min(f.day) FROM snapshots f WHERE f.full_name=s.full_name AND f.day<=?) AS first_day
    FROM snapshots s JOIN snapshots h ON h.full_name=s.full_name AND h.day BETWEEN ? AND ?
    WHERE s.day=? ORDER BY s.full_name,h.day`).all(day, daysBefore(day, 30), day, day) as (Snapshot & { full_name: string; first_day: string })[];
  const grouped = new Map<string, { snapshots: Snapshot[]; first: string }>();
  for (const r of rows) {
    let group = grouped.get(r.full_name);
    if (!group) { group = { snapshots: [], first: r.first_day }; grouped.set(r.full_name, group); }
    group.snapshots.push(r);
  }
  return new Map([...grouped].map(([name, group]) => [name, calculateGrowth(group.snapshots, day, group.first)]));
}
