import { shieldLimit } from './construction-stars.js';
import { energyLimit } from './star-rules.js';
import { loadEnergyCapacity } from './game-config.js';
import { bingoBoxItems } from './bingo.js';
import { changeCostumeQuantity } from './costume-inventory.js';
import { rewardBoxTypes, costumeRewardBoxes, isStickerPackReward, type StickerPackReward, type rewardCurrencyTypes, type rewardCatalogItemSchema } from './reward-catalog.js';
import { collectionSchema, grantShields, newCollection, recharge, rollJourneyReward } from './drop-economy.js';
import type { DropStore, Write } from './drop.js';
import { grantClover } from './friend-help.js';
import type { ConfigSource } from './game-config.js';
import { ApiError, type PlayerRepository } from './repository.js';
import type { z } from 'zod';

export type RewardItem = z.infer<typeof rewardCatalogItemSchema> | StickerPackReward;
export type PaidItems = { rewardType: typeof rewardCurrencyTypes[number] | StickerPackReward['rewardType']; rewardAmount: number }[];

export async function prepareCatalogRewards(player: string, configured: RewardItem[], now: string,
  players: Pick<PlayerRepository, 'read'>, store: DropStore, configs: ConfigSource, roll: (max: number) => number, errorPrefix: string) {
  const items: PaidItems = [];
  const bingoBoxes: PaidItems[] = [];
  const add = (rewardType: PaidItems[number]['rewardType'], rewardAmount: number) => {
    if (!rewardAmount) return;
    const existing = items.find(item => item.rewardType === rewardType);
    if (existing) existing.rewardAmount += rewardAmount;
    else items.push({ rewardType, rewardAmount });
  };
  const costumeCounts = new Map<string, number>();
  for (const { rewardType, rewardAmount } of configured) {
    switch (rewardType) {
      case 'JourneyBox': {
        const rules = (await configs.load('journey')).data;
        for (let i = 0; i < rewardAmount; i++) {
          const item = rollJourneyReward(rules, roll);
          add(item.rewardType, item.rewardAmount);
        }
        break;
      }
      case 'BingoBox': {
        const box = (await configs.load('bingo')).data.rewards.find(reward => reward.presentationType === 'BingoBox');
        if (!box) throw new ApiError(503, errorPrefix + '_BINGO_BOX_NOT_CONFIGURED');
        for (let i = 0; i < rewardAmount; i++) {
          const draw = bingoBoxItems({ ...box, rewardAmount: 1 }, () => roll(10000));
          bingoBoxes.push(draw);
          for (const item of draw) add(item.rewardType, item.rewardAmount);
        }
        break;
      }
      case 'CostumeBoxBronze':
      case 'CostumeBoxSilver':
      case 'CostumeBoxGold': {
        const box = (await configs.load('world-rewards')).data.boxes?.[costumeRewardBoxes[rewardType]];
        if (!box) throw new ApiError(503, errorPrefix + '_COSTUME_BOX_NOT_CONFIGURED');
        add('Energy', box.energy * rewardAmount);
        add('CostumePoint', box.costumePoint * rewardAmount);
        add('YallaPoint', box.yallaPoint * rewardAmount);
        for (const pack of box.guaranteedStickerPacks ?? []) add(pack.rewardType, pack.rewardAmount * rewardAmount);
        for (let i = 0; i < rewardAmount; i++) {
          let ticket = roll(10000);
          const prize = box.pool.find(entry => (ticket -= entry.weight) < 0)!;
          if ('itemId' in prize) costumeCounts.set(prize.itemId, (costumeCounts.get(prize.itemId) ?? 0) + 1);
          else add(prize.rewardType, prize.rewardAmount);
        }
        break;
      }
      default: add(rewardType, rewardAmount);
    }
  }
  const hasBoxes = configured.some(item => (rewardBoxTypes as readonly string[]).includes(item.rewardType));
  const costumes = [...costumeCounts].map(([itemId, quantity]) => ({ itemId, quantity }));
  const {wallet:before,progress} = (await players.read(player))!;
  const capacity = energyLimit(await loadEnergyCapacity(configs),before);
  const wallet = recharge(before, Date.parse(now), capacity);
  const writes: Write[] = [];
  for (const { rewardType, rewardAmount } of items.slice()) {
    if (isStickerPackReward({ rewardType, rewardAmount })) continue;
    if (rewardType === 'Shield') {
      const rules = (await configs.load('collection')).data.camel;
      const stored = await store.get(player, 'COLLECTION');
      const collection = stored ? collectionSchema.parse(stored) : newCollection(now);
      const grant = grantShields(collection, rewardAmount, {...rules, maximumShields:shieldLimit(rules.maximumShields,progress)});
      writes.push({ sk: 'COLLECTION', expectedVersion: stored?.version,
        value: { ...collection, version: (stored?.version ?? 0) + 1, updatedAt: now } });
      wallet.energy += grant.energy;
      const shield = items.findIndex(item => item.rewardType === 'Shield');
      if (grant.shields) items[shield] = { rewardType, rewardAmount: grant.shields };
      else items.splice(shield, 1);
      add(rules.overflowRewardType, grant.energy);
      continue;
    }
    if (rewardType === 'Clover') {
      const sk = 'FRIEND_HELP_CLOVER';
      const stored = await store.get(player, sk);
      writes.push({ sk, expectedVersion: stored?.version, value: grantClover(stored, Date.parse(now), rewardAmount) });
    } else if (rewardType === 'Energy') wallet.energy += rewardAmount;
    else if (rewardType === 'CostumePoint') wallet.costumePoint += rewardAmount;
    else wallet.yallaPoint += rewardAmount;
  }
  if (costumes.length) {
    const stored = await store.get(player, 'COSTUME');
    let inventory = stored;
    for (const { itemId, quantity } of costumes)
      inventory = changeCostumeQuantity(inventory, itemId, quantity, now).value;
    writes.push({ sk: 'COSTUME', expectedVersion: stored?.version,
      value: { ...inventory, version: (stored?.version ?? 0) + 1 } });
  }
  if (wallet.energy >= capacity) wallet.energyRechargeAnchor = '0';
  wallet.version++;
  wallet.updatedAt = now;
  return { items, costumes, bingoBoxes, hasBoxes, before, wallet, writes };
}
