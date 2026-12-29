import { z } from 'zod';
import { bingoRewardCurrencyTypes, isStickerPackReward, stickerPackTypes, maxYPRewardAmount, rewardBoxMaximum, validateRewardAmount } from './reward-catalog.js';

export const bingoEvents = ['Play', 'RedMatch', 'BlueMatch', 'Multiplier', 'Attack', 'Upgrade', 'JourneyChest', 'Jackpot', 'Raid'] as const;
export type BingoEvent = typeof bingoEvents[number];
export const maximumBingoRewardTiers = 8;
const count = z.number().int().min(1).max(10000);
const asset = z.string().regex(/^bingo_ui_icon_[a-z_]+$/);
const rewardShape = { rewardType: z.enum(bingoRewardCurrencyTypes), rewardAmount: z.number() };
const boxItems = z.array(z.strictObject({ ...rewardShape, rewardType: z.enum([...bingoRewardCurrencyTypes, ...stickerPackTypes]),
  weightBps: z.number().int().min(0).max(10000).optional(),
}).superRefine(validateRewardAmount))
  .min(1).max(8)
  .refine(items => items.filter(item => !isStickerPackReward(item)).length <= 4, 'Bingo Box supports at most four currency items')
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
    z.strictObject({ ...display, presentationType: z.literal('Currency'), ...rewardShape,
      rewardType: z.enum([...bingoRewardCurrencyTypes, ...stickerPackTypes]) }).superRefine(validateRewardAmount),
    z.strictObject({ ...display, presentationType: z.literal('JourneyChest'),
      rewardType: z.literal('JourneyChest'), rewardAmount: z.number().int().min(1, '상자 수량은 1~20 정수여야 합니다.').max(rewardBoxMaximum, '상자 수량은 1~20 정수여야 합니다.') }),
    z.strictObject({ ...display, presentationType: z.literal('BingoBox'), rewardType: z.literal('BingoBox'),
      rewardAmount: z.number().int().min(1, '상자 수량은 1~20 정수여야 합니다.').max(rewardBoxMaximum, '상자 수량은 1~20 정수여야 합니다.'), rewardItems: boxItems }).superRefine((box, ctx) => {
        const yp = box.rewardItems.filter(item => item.rewardType === 'YallaPoint' || item.rewardType === 'Gold');
        const perBox = box.rewardItems[0]?.weightBps === undefined
          ? yp.reduce((sum, item) => sum + item.rewardAmount, 0)
          : Math.max(0, ...yp.filter(item => item.weightBps! > 0).map(item => item.rewardAmount));
        if (Number.isSafeInteger(perBox) && perBox * box.rewardAmount > maxYPRewardAmount)
          ctx.addIssue({ code: 'custom', path: ['rewardItems'],
            message: `Bingo Box의 수량 적용 후 최대 YP는 0~${maxYPRewardAmount.toLocaleString('ko-KR')}여야 합니다.` });
      }),
  ])).min(1).max(maximumBingoRewardTiers),
}).refine(({ missions, rewards }) => new Set(missions.map(m => m.missionId)).size === 9 &&
  new Set(missions.map(m => m.gridPosition)).size === 9 &&
  missions.every(m => m.eventType === 'Multiplier' || m.minimumMultiplier === undefined) &&
  new Set(rewards.map(r => r.rewardId)).size === rewards.length &&
  new Set(rewards.map(r => r.requiredLines)).size === rewards.length, 'Invalid bingo mission or reward configuration');
