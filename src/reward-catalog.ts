import { z } from 'zod';
import { bingoRewardItemSchema } from './bingo-config.js';

export const costumeRewardBoxes = {
  CostumeBoxBronze: 'bronze', CostumeBoxSilver: 'silver', CostumeBoxGold: 'gold',
} as const;
export const rewardBoxTypes = ['JourneyBox', 'BingoBox', 'CostumeBoxBronze', 'CostumeBoxSilver', 'CostumeBoxGold'] as const;
export const rewardCurrencyTypes = [...bingoRewardItemSchema.shape.rewardType.options, 'Shield'] as const;
export const rewardCatalogTypes = [...rewardCurrencyTypes, ...rewardBoxTypes] as const;
export const rewardBoxMaximum = 20;
export const rewardCatalogItemSchema = bingoRewardItemSchema.extend({ rewardType: z.enum(rewardCatalogTypes) })
  .refine(item => !(rewardBoxTypes as readonly string[]).includes(item.rewardType) || item.rewardAmount <= rewardBoxMaximum,
    { path: ['rewardAmount'], message: 'Box quantity cannot exceed 20' });
