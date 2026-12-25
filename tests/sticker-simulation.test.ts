import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseConfig, type ConfigSource } from '../src/game-config.js';
import { stickerCatalogSchema } from '../src/sticker-catalog.js';
import { drawRewardStickers, drawStickerPack, setDefinition } from '../src/sticker-draw.js';
import { rewardStickers } from '../src/sticker-source.js';
import { simulateStickerEconomy, simulateStickerPack } from '../src/sticker-simulation.js';

const document = () => parseConfig('sticker-catalog',
  readFileSync(new URL('../config/dev/sticker-catalog.json', import.meta.url), 'utf8'), 'dev');
const load = () => document().data;

describe('Phase 4 supply and balance', () => {
  it('strips legacy add-ons and respects only selected reward quantities', async () => {
    const old = document();
    Object.assign(old.data, { journeyPacks: [{ packId: 'bronze', quantity: 4 }], sourcePolicies: [{ source: 'journey' }] });
    const catalog = parseConfig('sticker-catalog', JSON.stringify({
      schemaVersion: old.schemaVersion, environment: old.environment, version: old.version, data: old.data,
    }), 'dev');
    expect(catalog.data).not.toHaveProperty('sourcePolicies');
    expect(catalog.data).not.toHaveProperty('journeyPacks');
    catalog.data.enabled = true;
    const configs = { load: async () => catalog } as ConfigSource;
    expect(await rewardStickers(configs, [{ rewardType: 'Energy', rewardAmount: 5 }])).toBeUndefined();
    const selected = await rewardStickers(configs, [
      { rewardType: 'Energy', rewardAmount: 5 }, { rewardType: 'BronzeStickerPack', rewardAmount: 1 },
    ]);
    expect(selected?.packs.map(pack => [pack.grade, pack.boxIndex])).toEqual([['BRONZE', 1]]);
    expect(drawRewardStickers(catalog.data, [['bronze', 'bronze']], () => 0)?.packs).toHaveLength(2);
  });

  it('applies card and set weight overrides and validates without-replacement guarantees', () => {
    const catalog = load();
    const pack = catalog.packs[0]!;
    const id = 'sticker-01-02';
    pack.setWeights = { 'set-02': 0 };
    catalog.stickers.find(card => card.id === 'sticker-01-01')!.weight = 0;
    expect(drawStickerPack(catalog, pack, () => 0).stickerIds[0]).toBe(id);
    pack.allowDuplicates = false;
    pack.guaranteedSlots = 1;
    pack.minimumRarity = 2;
    const report = simulateStickerPack(catalog, pack, { packId: pack.id, openings: 500, seed: 7 });
    expect(report.guaranteeFailures).toBe(0);
    expect(report.duplicateRate).toBe(0);
    expect(report.preview).toHaveLength(pack.cardCount);
    expect(report.cards.reduce((sum, card) => sum + card.firstSlotRate, 0)).toBeCloseTo(1);
    pack.guaranteedSlots = pack.cardCount;
    pack.minimumRarity = 6;
    pack.setIds = ['set-01'];
    pack.stickerIds = [];
    expect(stickerCatalogSchema.safeParse(catalog).success).toBe(false);
  });

  it('models fixed and distance-based opportunities, right-censors completion and uses one copy per kind', () => {
    const catalog = load();
    catalog.enabled = true;
    catalog.customRequirements = true;
    catalog.stickers[0]!.requiredQuantity = 3;
    expect(setDefinition(catalog, catalog.sets[0]!).required['sticker-01-01']).toBe(3);
    const pack = catalog.packs[0]!;
    Object.assign(pack, { setIds: ['set-01'], stickerIds: [], cardCount: 9, allowDuplicates: false, guaranteedSlots: 0 });
    const report = simulateStickerEconomy(catalog, {
      players: 10, days: 2, playsPerDay: 1, distancePerPlay: 4, dropMultiplier: 2, journeyBoxDistance: 8,
      opportunities: { journey: 0, 'daily-gifts': 0, bingo: 0, world: 0 }, worlds: [{ day: 1, world: 1 }], seed: 1,
    }, { journey: () => [{ rewardType: 'BronzeStickerPack', rewardAmount: 1 }],
      bingo: () => [], 'daily-gifts': () => [], world: () => [] });
    expect(report).toMatchObject({ rewardOpportunities: 20, packsPerPlayerDay: 1, cardsPerPlayerDay: 9, duplicateRate: .5,
      firstSet: { meanCompletedDays: 1, median: 1, p10: 1, p90: 1, p99: 1, incompleteRate: 0 },
      album: { median: null, p99: null, incompleteRate: 1 },
      rewards: { sets: { energy: 10 }, album: { energy: 0 } } });
  });
});
