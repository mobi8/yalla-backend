import { z } from 'zod';

export const bingoEvents = ['Play', 'RedMatch', 'BlueMatch', 'Multiplier', 'Attack', 'Upgrade', 'JourneyChest', 'Jackpot', 'Raid'] as const;
export type BingoEvent = typeof bingoEvents[number];
export const maximumBingoRewardTiers = 8;
const count = z.number().int().min(1).max(10000);
const asset = z.string().regex(/^bingo_ui_icon_[a-z_]+$/);
const currency = z.enum(['YallaPoint', 'Energy', 'Gold', 'Clover', 'CostumePoint']);
export const bingoRewardItemSchema = z.strictObject({ rewardType: currency, rewardAmount: count });
const boxItems = z.array(bingoRewardItemSchema.extend({ weightBps: z.number().int().min(0).max(10000).optional() }))
  .min(1).max(4)
  .refine(items => items.every(item => item.weightBps === undefined) ||
    (items.every(item => item.weightBps !== undefined) &&
      items.reduce((sum, item) => sum + (item.weightBps ?? 0), 0) === 10000),
  'Bingo Box weights must all be set and sum to 10000');
const display = {
  rewardId: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
  displayName: z.string().min(1).max(32),
  icon: asset,
  requiredLines: count.max(maximumBingoRewardTiers),
};
export const bingoConfigSchema = z.strictObject({
  missions: z.array(z.strictObject({
    missionId: z.enum(bingoEvents), displayName: z.string().min(1).max(32), icon: asset,
    eventType: z.enum(bingoEvents), requiredCount: count, gridPosition: z.number().int().min(0).max(8),
    minimumMultiplier: count.optional(),
  })).length(9),
  rewards: z.array(z.discriminatedUnion('presentationType', [
    z.strictObject({ ...display, presentationType: z.literal('Currency'), ...bingoRewardItemSchema.shape }),
    z.strictObject({ ...display, presentationType: z.literal('JourneyChest'),
      rewardType: z.literal('JourneyChest'), rewardAmount: count.max(20) }),
    z.strictObject({ ...display, presentationType: z.literal('BingoBox'), rewardType: z.literal('BingoBox'),
      rewardAmount: count.max(20), rewardItems: boxItems }),
  ])).min(1).max(maximumBingoRewardTiers),
}).refine(({ missions, rewards }) => new Set(missions.map(m => m.missionId)).size === 9 &&
  new Set(missions.map(m => m.gridPosition)).size === 9 &&
  missions.every(m => m.eventType === 'Multiplier' || m.minimumMultiplier === undefined) &&
  new Set(rewards.map(r => r.rewardId)).size === rewards.length &&
  new Set(rewards.map(r => r.requiredLines)).size === rewards.length, 'Invalid bingo mission or reward configuration');
