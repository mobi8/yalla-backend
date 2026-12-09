import { randomInt } from 'node:crypto';
import { z } from 'zod';
import type { WorldCatalog } from './world-config.js';

const bps = z.number().int().min(0).max(10000);
const level = z.number().int().min(1).max(4);

export const defaultAttackEconomy = {
  successBps: 9000, blockedBps: 1000, botMinLevel: 1, botMaxLevel: 4,
};
export const defaultRaidEconomy = {
  botWalletMinBps: 1000, botWalletMaxBps: 2000,
  bagWeightsBps: [2000, 2000, 1000, 0, 0], maxLootBps: 5000, minimumTargetYP: 100,
};

export const attackEconomySchema = z.strictObject({
  successBps: bps, blockedBps: bps, botMinLevel: level, botMaxLevel: level.min(2),
}).refine(value => value.botMinLevel <= value.botMaxLevel && value.blockedBps <= value.successBps,
  'Invalid bot level range or ATTACK reward rates');

export const raidEconomySchema = z.strictObject({
  botWalletMinBps: bps, botWalletMaxBps: bps,
  bagWeightsBps: z.tuple([bps, bps, bps, bps, bps]),
  maxLootBps: bps.min(1).max(5000),
  minimumTargetYP: z.number().int().min(100).max(2147483647),
}).refine(value => {
  const sum = value.bagWeightsBps.reduce((total, weight) => total + weight, 0);
  return value.botWalletMinBps <= value.botWalletMaxBps && sum > 0 && sum <= value.maxLootBps;
}, 'Invalid bot wallet range or bag ratios exceeding maximum loot');

export type AttackEconomy = z.infer<typeof attackEconomySchema>;
export type RaidEconomy = z.infer<typeof raidEconomySchema>;

export function rateAmount(amount: number, rateBps: number) {
  return Math.floor(amount * rateBps / 10000);
}

export function attackStageReward(price: number, blocked: boolean, policy: AttackEconomy) {
  return rateAmount(price, blocked ? policy.blockedBps : policy.successBps);
}

export function worldConstructionCost(world: WorldCatalog['worlds'][number]) {
  return world.buildings.reduce((total, building) =>
    total + building.levels.reduce((sum, level) => sum + (level.upgradeCost ?? 0), 0), 0);
}

export function worldAttackReward(totalCost: number, baseBps: number, blockedBps: number, tickets: number, blocked: boolean) {
  // Only the final payout is rounded down; fractional rewards can accumulate within a bundled attack.
  return Number(BigInt(totalCost) * BigInt(baseBps) * BigInt(blocked ? blockedBps : 10000) * BigInt(tickets) / 100000000n);
}

export function rollBotLevels(policy: AttackEconomy, count: number,
  roll: (minOrMax: number, max?: number) => number = randomInt) {
  const levels = Array.from({length: count}, () => roll(policy.botMinLevel, policy.botMaxLevel + 1));
  if (!levels.some(value => value > 1)) levels[roll(count)] = roll(2, policy.botMaxLevel + 1);
  return levels;
}

export function rollBotWallet(total: number, policy: RaidEconomy, roll = randomInt) {
  return rateAmount(total, roll(policy.botWalletMinBps, policy.botWalletMaxBps + 1));
}
