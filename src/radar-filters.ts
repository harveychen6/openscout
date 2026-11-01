import type { StarGrowth } from './growth.js';

export interface RadarFilters { minDelta?: number; minRatePercent?: number }
export class RadarFilterError extends Error {}

export function parseRadarFilters(params: URLSearchParams): RadarFilters {
  const result: RadarFilters = {};
  for (const [name, field, decimal] of [
    ['min_delta', 'minDelta', false], ['min_rate', 'minRatePercent', true],
  ] as const) {
    const values = params.getAll(name);
    if (values.length > 1) throw new RadarFilterError('筛选参数不能重复');
    const raw = values[0] ?? '';
    if (raw === '') continue;
    const valid = decimal ? /^\d+(?:\.\d{1,2})?$/.test(raw) : /^\d+$/.test(raw);
    const value = Number(raw);
    if (raw.length > 32 || !valid || !Number.isFinite(value) || value > Number.MAX_SAFE_INTEGER) {
      throw new RadarFilterError('筛选条件无效：最低日增量须为非负整数，最低日增长率须为非负百分数（最多两位小数）');
    }
    result[field] = value;
  }
  return result;
}

export function classifyDailyGrowth(growth: StarGrowth, filters: RadarFilters): 'matched' | 'pending' | 'excluded' {
  if (filters.minDelta !== undefined && growth.delta !== null && growth.delta < filters.minDelta) return 'excluded';
  if (filters.minRatePercent !== undefined && growth.rate !== null && growth.rate < filters.minRatePercent / 100) return 'excluded';
  if ((filters.minDelta !== undefined && growth.delta === null) || (filters.minRatePercent !== undefined && growth.rate === null)) return 'pending';
  return 'matched';
}
