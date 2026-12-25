import { z } from 'zod';
import { eligibleCards, stickerSources, stickerWeight, type StickerSource, type StickerCatalog, type StickerPack } from './sticker-catalog.js';
import { compileStickerPack } from './sticker-draw.js';

import { rewardPackIds, type StickerRewardItem } from './sticker-source.js';

export type SimulatedReward = (day: number, world: number, roll: (max: number) => number) => StickerRewardItem[];

const seed = z.number().int().min(0).max(0xffffffff).default(1);
export const stickerPackSimulationInput = z.strictObject({
  packId: z.string(), openings: z.number().int().min(1).max(20000), seed,
});
export const stickerEconomySimulationInput = z.strictObject({
  players: z.number().int().min(1).max(2000),
  days: z.number().int().min(1).max(3650),
  playsPerDay: z.number().int().min(0).max(5000),
  dropMultiplier: z.number().int().min(1).max(1000),
  distancePerPlay: z.number().min(0).max(100),
  journeyBoxDistance: z.number().positive().max(100000).optional(),
  opportunities: z.record(z.enum(stickerSources), z.number().int().min(0).max(100)),
  worlds: z.array(z.strictObject({
    day: z.number().int().positive(), world: z.number().int().min(1).max(300),
  })).min(1).max(100).refine(rows => rows[0]?.day === 1 && rows.every((row, i) => !i || row.day > rows[i - 1]!.day)),
  seed,
});

function random(seedValue: number) {
  let state = seedValue >>> 0;
  function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), state | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return (value ^ (value >>> 14)) >>> 0;
  }
  return (max: number) => Math.floor(((next() + (next() >>> 11) / 2048) / 0x100000000) * max);
}
function ratio(numerator: number, denominator: number) {
  return denominator ? numerator / denominator : 0;
}

export function simulateStickerPack(catalog: StickerCatalog, pack: StickerPack, input: z.infer<typeof stickerPackSimulationInput>) {
  const draw = compileStickerPack(catalog, pack);
  const roll = random(input.seed);
  const pool = eligibleCards(catalog, pack);
  const cards = new Map(pool.map(card => [card.id, { rarity: card.rarity, copies: 0, openings: 0 }]));
  const weightsByRarity = new Map<number, number>();
  for (const card of pool)
    weightsByRarity.set(card.rarity, (weightsByRarity.get(card.rarity) ?? 0) + stickerWeight(pack, card));
  const normalWeight = [...weightsByRarity.keys()].reduce((sum, rarity) => sum + pack.rarityWeights[rarity - 1]!, 0);
  const guaranteedWeight = [...weightsByRarity.keys()].filter(rarity => rarity >= pack.minimumRarity)
    .reduce((sum, rarity) => sum + pack.rarityWeights[rarity - 1]!, 0);
  const exact = new Map(pool.map(card => {
    const weight = pack.rarityWeights[card.rarity - 1]! * stickerWeight(pack, card) / weightsByRarity.get(card.rarity)!;
    const normal = weight / normalWeight;
    const guaranteed = card.rarity >= pack.minimumRarity ? ratio(weight, guaranteedWeight) : 0;
    const expected = normal * (pack.cardCount - pack.guaranteedSlots) + guaranteed * pack.guaranteedSlots;
    return [card.id, { firstSlotRate: pack.guaranteedSlots ? guaranteed : normal,
      expectedSlotRate: pack.allowDuplicates ? expected / pack.cardCount : null }];
  }));
  const rarities = Array<number>(6).fill(0);
  let duplicates = 0, packsWithDuplicates = 0, guaranteeFailures = 0;
  let preview: string[] = [];
  for (let i = 0; i < input.openings; i++) {
    const ids = draw(roll).stickerIds;
    if (!i) preview = ids;
    const distinct = new Set(ids);
    const extra = ids.length - distinct.size;
    duplicates += extra;
    if (extra) packsWithDuplicates++;
    let guaranteed = 0;
    for (const id of ids) {
      const card = cards.get(id)!;
      card.copies++;
      rarities[card.rarity - 1]!++;
      if (card.rarity >= pack.minimumRarity) guaranteed++;
    }
    for (const id of distinct) cards.get(id)!.openings++;
    if (guaranteed < pack.guaranteedSlots) guaranteeFailures++;
  }
  const total = input.openings * pack.cardCount;
  return {
    openings: input.openings, preview, total, guaranteeFailures,
    duplicates, duplicateRate: ratio(duplicates, total), packDuplicateRate: ratio(packsWithDuplicates, input.openings),
    rarities: rarities.map((copies, i) => ({ rarity: i + 1, copies, rate: ratio(copies, total) })),
    cards: [...cards].map(([id, row]) => ({
      id, ...row, ...exact.get(id)!, slotRate: ratio(row.copies, total), openingRate: ratio(row.openings, input.openings),
    })),
  };
}

function completionDays(values: number[], players: number) {
  values.sort((a, b) => a - b);
  // Quantiles are for the entire cohort. Missing observations remain right-censored.
  const percentile = (p: number) => values[Math.ceil(p * players) - 1] ?? null;
  return {
    completed: values.length, incompleteRate: 1 - ratio(values.length, players),
    meanCompletedDays: values.length ? values.reduce((sum, day) => sum + day, 0) / values.length : null,
    p10: percentile(.1), median: percentile(.5), p90: percentile(.9), p99: percentile(.99),
  };
}

export function simulateStickerEconomy(catalog: StickerCatalog, input: z.infer<typeof stickerEconomySimulationInput>,
  rewardTables: Record<StickerSource, SimulatedReward>) {
  const { players, days, opportunities } = input;
  const distance = input.playsPerDay * input.distancePerPlay * input.dropMultiplier;
  const estimatedBoxes = input.journeyBoxDistance ? Math.ceil(distance / input.journeyBoxDistance) : 0;
  const eventCeiling = players * days * (estimatedBoxes + Object.values(opportunities).reduce((sum, n) => sum + n, 0));
  const activePacks = catalog.packs.filter(pack => pack.active);
  const workPerEvent = 4 * Math.max(1, ...activePacks.map(pack => pack.cardCount * (pack.allowDuplicates ? 1 : 12)));
  if (players * days > 500000 || eventCeiling > 300000 || eventCeiling * workPerEvent > 10000000)
    throw new RangeError('시뮬레이션 범위를 줄여 주세요. 유저 수, 기간, 일일 보상 횟수 및 팩 구성이 실행 비용을 결정합니다.');
  const roll = random(input.seed);
  const draws = new Map(activePacks.map(pack => [pack.id, {
    draw: compileStickerPack(catalog, pack), work: pack.cardCount * (pack.allowDuplicates ? 1 : 12),
  }]));
  const schedule = input.worlds;
  const album = catalog.albums.find(row => row.public);
  const sets = catalog.sets.filter(row => row.albumId === album?.id && row.public);
  const setByCard = new Map(catalog.stickers.map(card => [card.id, card.setId]));
  const setDays = new Map(sets.map(set => [set.id, [] as number[]]));
  const setRewards = { energy: 0, yallaPoint: 0 };
  const albumRewards = { energy: 0, yallaPoint: 0 };
  const firstDays: number[] = [], albumDays: number[] = [];
  let packs = 0, copies = 0, novel = 0, rewardOpportunities = 0, drawWork = 0;
  for (let player = 0; player < players; player++) {
    const inventory = new Set<string>(), counts = new Map<string, number>();
    let completed = 0, tier = 0, traveled = 0;
    for (let day = 1; day <= days; day++) {
      if (schedule[tier + 1]?.day === day) tier++;
      const oldBoxes = input.journeyBoxDistance ? Math.floor(traveled / input.journeyBoxDistance) : 0;
      traveled += distance;
      const journeyBoxes = input.journeyBoxDistance ? Math.floor(traveled / input.journeyBoxDistance) - oldBoxes : 0;
      for (const source of stickerSources) {
        const attempts = (opportunities[source] ?? 0) + (source === 'journey' ? journeyBoxes : 0);
        rewardOpportunities += attempts;
        if (!catalog.enabled) continue;
        const pick = rewardTables[source];
        for (let i = 0; i < attempts; i++) {
          for (const packId of pick(day, schedule[tier]!.world, roll).flatMap(item => rewardPackIds(catalog, item))) {
            const pack = draws.get(packId)!;
            drawWork += pack.work;
            if (drawWork > 10000000) throw new RangeError('팩 추첨량이 한도를 초과했습니다. 시뮬레이션 범위를 줄여 주세요.');
            packs++;
            for (const id of pack.draw(roll).stickerIds) {
              copies++;
              if (inventory.has(id)) continue;
              inventory.add(id);
              novel++;
              const setId = setByCard.get(id)!;
              const count = (counts.get(setId) ?? 0) + 1;
              counts.set(setId, count);
              const marks = setDays.get(setId);
              if (!marks || count !== 9) continue;
              marks.push(day);
              const reward = sets.find(set => set.id === setId)?.reward;
              setRewards.energy += reward?.energy ?? 0;
              setRewards.yallaPoint += reward?.yallaPoint ?? 0;
              if (++completed === 1) firstDays.push(day);
              if (completed === sets.length) {
                albumDays.push(day);
                albumRewards.energy += album?.reward?.energy ?? 0;
                albumRewards.yallaPoint += album?.reward?.yallaPoint ?? 0;
              }
            }
          }
        }
      }
    }
  }
  return {
    players, days, rewardOpportunities, packsPerPlayerDay: ratio(packs, players * days),
    cardsPerPlayerDay: ratio(copies, players * days),
    newRate: ratio(novel, copies), duplicateRate: ratio(copies - novel, copies),
    firstSet: completionDays(firstDays, players), album: completionDays(albumDays, players),
    sets: Object.fromEntries([...setDays].map(([id, values]) => [id, completionDays(values, players)])),
    rewards: { sets: setRewards, album: albumRewards },
  };
}
