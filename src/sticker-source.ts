import type { StickerCatalog } from './sticker-catalog.js';
import { isStickerPackReward } from './reward-catalog.js';
import { randomInt } from 'node:crypto';
import type { ConfigSource } from './game-config.js';
import { ApiError } from './repository.js';
import { drawRewardStickers } from './sticker-draw.js';

export type StickerRewardItem = { rewardType: string; rewardAmount: number };

export async function rewardStickers(configs: ConfigSource, items: readonly (StickerRewardItem | undefined)[]) {
  const quantity = items.reduce((total, item) => total + (item && isStickerPackReward(item) ? item.rewardAmount : 0), 0);
  if (!quantity) return undefined;
  if (quantity > 100) throw new ApiError(409, 'STICKER_REWARD_PAYLOAD_CAPACITY');
  const catalog = await configs.load('sticker-catalog').catch(error => {
    if (error instanceof ApiError && error.code === 'GAME_CONFIG_UNAVAILABLE') return undefined;
    throw error;
  });
  if (!catalog?.data.enabled) {
    if (quantity) throw new ApiError(503, 'STICKER_CATALOG_UNAVAILABLE');
    return undefined;
  }
  const configured = items.map(item => rewardPackIds(catalog.data, item));
  const result = drawRewardStickers(catalog.data, configured, maximum => randomInt(maximum));
  // Source and display receipts each store a copy of cards. Bound payload size before any wallet commit.
  if (result && Buffer.byteLength(JSON.stringify(result)) > 80_000)
    throw new ApiError(409, 'STICKER_REWARD_PAYLOAD_CAPACITY');
  return result;
}

export function rewardPackIds(catalog: StickerCatalog, item: StickerRewardItem | undefined): string[] {
  if (!item || !isStickerPackReward(item)) return [];
  const grade = item.rewardType.replace('StickerPack', '').toUpperCase();
  const active = catalog.packs.filter(pack => pack.active && pack.grade === grade);
  const pack = active.find(pack => pack.id === grade.toLowerCase()) ?? (active.length === 1 ? active[0] : undefined);
  if (!pack) throw new ApiError(503, 'STICKER_PACK_NOT_CONFIGURED');
  return Array<string>(item.rewardAmount).fill(pack.id);
}
