import { z } from 'zod';

export const costumeRewardBoxes = {
  CostumeBoxBronze: 'bronze', CostumeBoxSilver: 'silver', CostumeBoxGold: 'gold',
} as const;
export const rewardBoxTypes = ['JourneyBox', 'BingoBox', 'CostumeBoxBronze', 'CostumeBoxSilver', 'CostumeBoxGold'] as const;
export const bingoRewardCurrencyTypes = ['YallaPoint', 'Energy', 'Gold', 'Clover', 'CostumePoint'] as const;
export const rewardCurrencyTypes = [...bingoRewardCurrencyTypes, 'Shield'] as const;
export const rewardCatalogTypes = [...rewardCurrencyTypes, ...rewardBoxTypes] as const;
export const stickerPackTypes = ['BronzeStickerPack', 'SilverStickerPack', 'GoldStickerPack', 'PlatinumStickerPack'] as const;
export const stickerPackType = z.enum(stickerPackTypes);
export type StickerPackReward = { rewardType: typeof stickerPackTypes[number]; rewardAmount: number };
export function isStickerPackReward(item: { rewardType: string; rewardAmount: number }): item is StickerPackReward {
  return (stickerPackTypes as readonly string[]).includes(item.rewardType);
}

export const rewardBoxMaximum = 20;
export const maxYPRewardAmount = 2147483647;
export const rewardAmountMaximums = Object.fromEntries([...rewardCatalogTypes, ...stickerPackTypes].map(type => [
  type, type === 'YallaPoint' || type === 'Gold' ? maxYPRewardAmount
    : (rewardBoxTypes as readonly string[]).includes(type) || (stickerPackTypes as readonly string[]).includes(type) ? rewardBoxMaximum : 10000,
])) as Record<(typeof rewardCatalogTypes)[number] | StickerPackReward['rewardType'], number>;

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


export const directStickerPackRewardSchema = z.strictObject({
  rewardType: stickerPackType, rewardAmount: z.number(),
}).superRefine(validateRewardAmount);
