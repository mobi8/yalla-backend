import { z } from 'zod';

const basisPoints = z.number().int().min(0).max(5000);
export const PLAYER_WALLET_RAID_COOLDOWN_MS = 60 * 60_000;
const bagWeightsSchema = z.tuple([basisPoints, basisPoints, basisPoints, basisPoints, basisPoints])
  .refine(weights => weights.some(weight => weight > 0) && weights.reduce((total, weight) => total + weight, 0) <= 5000);

const rate = z.number().int().min(0).max(10000);
export const playerWalletRaidConfigSchema = z.strictObject({
  bagWeightsBps: z.tuple([rate, rate, rate, rate, rate]),
  protectedBalanceBps: rate,
  minimumTargetYP: z.number().int().min(0).max(2147483647),
}).refine(policy => {
  const sum = policy.bagWeightsBps.reduce((total, weight) => total + weight, 0);
  return sum > 0 && sum <= 10000 - policy.protectedBalanceBps;
}, 'Bag ratios must be positive in total and fit within the unprotected balance');

export function loadPlayerWalletRaidPolicy(weights: string | null | undefined = process.env.PLAYER_RAID_BAG_WEIGHTS_BPS) {
  return {
    bagWeightsBps: bagWeightsSchema.parse((weights ?? '0,2000,1000,0,0')
      .split(',').map(value => value.trim() === '' ? NaN : Number(value))),
    protectedBalanceBps: 5000,
    minimumTargetYP: 100,
    cooldownMs: PLAYER_WALLET_RAID_COOLDOWN_MS,
  };
}
