import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { configSchemas } from '../src/game-config.js';
import { maxYPRewardAmount, rewardCatalogItemSchema } from '../src/reward-catalog.js';

const seed = (name: string) => JSON.parse(readFileSync(new URL(`../config/dev/${name}.json`, import.meta.url), 'utf8')).data;

it.each(['YallaPoint', 'Gold'] as const)('allows Int32 %s in Daily Gifts, special periods, referrals and Bingo', rewardType => {
  const reward = { rewardType, rewardAmount: maxYPRewardAmount };
  const daily = seed('daily-gifts');
  daily.defaultDays[0] = [reward];
  daily.specials = [{ id: 'special', startDate: '2026-01-01', endDate: '2026-01-02', days: daily.defaultDays }];
  const referral = seed('referral-rewards');
  referral.tiers = [{ id: '22222222-2222-4222-8222-222222222222', requiredInvites: 1, rewards: [reward] }];
  const bingo = seed('bingo');
  Object.assign(bingo.rewards.find((row: { presentationType: string }) => row.presentationType === 'Currency'), { rewardType, rewardAmount: maxYPRewardAmount });
  const box = bingo.rewards.find((row: { presentationType: string }) => row.presentationType === 'BingoBox');
  Object.assign(box, { rewardAmount: 1, rewardItems: [reward] });
  expect(configSchemas['daily-gifts'].safeParse(daily).success).toBe(true);
  expect(configSchemas['referral-rewards'].safeParse(referral).success).toBe(true);
  expect(configSchemas.bingo.safeParse(bingo).success).toBe(true);
  box.rewardAmount = 2;
  expect(() => configSchemas.bingo.parse(bingo)).toThrow(/최대 YP.*2,147,483,647/);
  expect(() => rewardCatalogItemSchema.parse({ ...reward, rewardAmount: maxYPRewardAmount + 1 }))
    .toThrow(/1~2,147,483,647/);
});

it.each(['Energy', 'Clover', 'CostumePoint', 'Shield', 'JourneyBox', 'BingoBox', 'CostumeBoxGold'] as const)(
  'preserves the existing %s limit', rewardType => {
    const maximum = rewardType.endsWith('Box') || rewardType.startsWith('CostumeBox') ? 20 : 10000;
    expect(rewardCatalogItemSchema.safeParse({ rewardType, rewardAmount: maximum }).success).toBe(true);
    expect(() => rewardCatalogItemSchema.parse({ rewardType, rewardAmount: maximum + 1 }))
      .toThrow(new RegExp(`1~${maximum.toLocaleString('ko-KR')}`));
  });

it('computes the basic Drop YP bound from the active Drop and outcome multipliers', () => {
  const data = seed('journey');
  data.dropMultipliers = { maximum: 1000, active: [1, 1000] };
  data.rates = { yallaPoint: 268435, distance: { Y: 5, A: 5, L: 5, Star: 10, Crown: 20, Camel: 30 },
    multipliers: { miss: 1, match: 2, gold: 8 } };
  expect(configSchemas.journey.safeParse(data).success).toBe(true);
  data.rates.yallaPoint++;
  expect(() => configSchemas.journey.parse(data)).toThrow(/0~268,435/);
});
