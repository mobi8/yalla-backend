import { z } from 'zod';

export const costumeRewardBoxes = {
  CostumeBoxBronze: 'bronze', CostumeBoxSilver: 'silver', CostumeBoxGold: 'gold',
} as const;
export const rewardBoxTypes = ['JourneyBox', 'BingoBox', 'CostumeBoxBronze', 'CostumeBoxSilver', 'CostumeBoxGold'] as const;
export const bingoRewardCurrencyTypes = ['YallaPoint', 'Energy', 'Gold', 'Clover', 'CostumePoint'] as const;
export const rewardCurrencyTypes = [...bingoRewardCurrencyTypes, 'Shield'] as const;
export const rewardCatalogTypes = [...rewardCurrencyTypes, ...rewardBoxTypes] as const;
export const rewardBoxMaximum = 20;
export const maxYPRewardAmount = 2147483647;
export const rewardAmountMaximums = Object.fromEntries(rewardCatalogTypes.map(type => [
  type, type === 'YallaPoint' || type === 'Gold' ? maxYPRewardAmount
    : (rewardBoxTypes as readonly string[]).includes(type) ? rewardBoxMaximum : 10000,
])) as Record<(typeof rewardCatalogTypes)[number], number>;

export function validateRewardAmount(item: { rewardType: keyof typeof rewardAmountMaximums; rewardAmount: number }, ctx: z.RefinementCtx) {
  const maximum = rewardAmountMaximums[item.rewardType];
  if (!Number.isSafeInteger(item.rewardAmount) || item.rewardAmount < 1 || item.rewardAmount > maximum) {
    ctx.addIssue({ code: 'custom', path: ['rewardAmount'],
      message: `${item.rewardType} 보상 수량은 1~${maximum.toLocaleString('ko-KR')} 정수여야 합니다.` });
  }
}

export const rewardCatalogItemSchema = z.strictObject({
  rewardType: z.enum(rewardCatalogTypes), rewardAmount: z.number(),
}).superRefine(validateRewardAmount);
