import { z } from 'zod';

export const repairDiscountBands = [
  { min: 1, max: 1, weight: 1 },
  { min: 2, max: 2, weight: 1 },
  { min: 3, max: 5, weight: 45 },
  { min: 6, max: 10, weight: 30 },
  { min: 11, max: 15, weight: 13 },
  { min: 16, max: 20, weight: 6 },
  { min: 21, max: 25, weight: 3 },
  { min: 26, max: 30, weight: 1 },
] as const;

export const repairDiscountWeight = repairDiscountBands.reduce((total, band) => total + band.weight, 0);
if (repairDiscountWeight !== 100) throw new Error('Friend HELP discount weights must sum to 100');

export const friendRepairWeightsSchema = z.array(z.number().int().min(0).max(10000))
  .length(repairDiscountBands.length)
  .refine(weights => weights.reduce((total, weight) => total + weight, 0) === 10000,
    'Friend repair weights must sum to 10000');

export const defaultFriendRepairBands = repairDiscountBands.map(({ min, max, weight }) =>
  ({ min, max, weightBps: weight * 100 }));
