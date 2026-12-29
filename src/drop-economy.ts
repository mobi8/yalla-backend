import { nextDistanceBox, savedDistanceBoxProgress, type DistanceChestState } from './distance-boxes.js';
import { z } from 'zod';
import { randomInt } from 'node:crypto';
import { walletSchema, progressSchema, type Wallet, type Progress } from './model.js';
import { defaultEnergyCapacity, defaultJourneyRates, journeyRewardWeightTotal, legacyJourneyRewardWeightTotal, type ConfigData, type DistanceBoxRule } from './game-config.js';
import type { Outcome } from './pools.js';
const letterTotal = z.number().int().min(0).max(2147483647);
export const collectionSchema = z.strictObject({ schemaVersion: z.literal(1), version: z.number().int().positive(), updatedAt: z.string(),
  crownProgress: z.number().int().min(0).max(2), yallaYCount: z.number().int().min(0).max(5),
  yallaACount: z.number().int().min(0).max(10), yallaLCount: z.number().int().min(0).max(10),
  yallaLetterTotals: z.strictObject({ Y: letterTotal, A: letterTotal, L: letterTotal }).optional(),
  starProgress: z.number().int().min(0).max(4), camelProgress: z.number().int().min(0).max(4),
  jackpotTickets: z.number().int().min(0).max(2147483647), raidTickets: z.number().int().min(0).max(2147483647), shieldCount: z.number().int().min(0).max(2147483647) });
export type Collection = z.infer<typeof collectionSchema>;
export const newCollection = (now: string): Collection => ({ schemaVersion: 1, version: 1, updatedAt: now,
  crownProgress: 0, yallaYCount: 0, yallaACount: 0, yallaLCount: 0, starProgress: 0, camelProgress: 0,
  jackpotTickets: 0, raidTickets: 0, shieldCount: 0 });
export function recharge(input: Wallet, now: number, capacity = defaultEnergyCapacity): Wallet {
  const w = structuredClone(input); let time = BigInt(Math.max(1, Math.floor(now / 1000)));
  time = time > BigInt(w.energyRechargeHighWater) ? time : BigInt(w.energyRechargeHighWater);
  let anchor = BigInt(w.energyRechargeAnchor);
  if (w.energy >= capacity) anchor = 0n;
  else {
    if (anchor === 0n) anchor = time;
    if (time < anchor) time = anchor;
    const ticks = (time - anchor) / 720n;
    w.energy += Number(ticks > BigInt(capacity - w.energy) ? BigInt(capacity - w.energy) : ticks);
    anchor = w.energy >= capacity ? 0n : anchor + ticks * 720n;
  }
  w.energyRechargeAnchor = String(anchor); w.energyRechargeHighWater = String(time); return w;
}
export const multiplier = (prediction: string, actual: string, rates = defaultJourneyRates.multipliers) =>
  prediction === actual ? actual === 'GOLD' ? rates.gold : rates.match : rates.miss;
const SCALE = 10n ** 28n;
export const scaled = (s: string) => { const [a, b = ''] = s.split('.'); return BigInt(a!) * SCALE + BigInt(b.padEnd(28, '0')); };
export const decimal = (n: bigint) => `${n / SCALE}.${String(n % SCALE).padStart(28, '0')}`.replace(/\.?0+$/, '');
export function rollJourneyReward(journey: ConfigData['journey'], roll: (max: number) => number = randomInt) {
  if (!('rewards' in journey)) return { rewardType: journey.rewardType, rewardAmount: journey.rewardAmount };
  const total = journey.rewards.reduce((sum, reward) => sum + reward.weight, 0);
  const scale = total === legacyJourneyRewardWeightTotal
    ? journeyRewardWeightTotal / legacyJourneyRewardWeightTotal : 1;
  let value = roll(journeyRewardWeightTotal);
  if (!Number.isInteger(value) || value < 0 || value >= journeyRewardWeightTotal)
    throw new Error('Invalid Journey roll');
  const { rewardType, rewardAmount } = journey.rewards.find(r => (value -= r.weight * scale) < 0)!;
  return { rewardType, rewardAmount };
}
export function grantShields(collection: Collection, amount: number, rules: ConfigData['collection']['camel']) {
  const shields = Math.min(amount, Math.max(0, rules.maximumShields - collection.shieldCount));
  collection.shieldCount += shields;
  const overflow = amount - shields;
  return { shields, overflow, energy: overflow * rules.overflowRewardAmount };
}
function collectYallaLetters(collection: Collection, symbol: 'Y' | 'A' | 'L', quantity: number,
  rules: ConfigData['collection']['yalla']) {
  const totals = collection.yallaLetterTotals ?? {
    Y: collection.yallaYCount, A: collection.yallaACount, L: collection.yallaLCount,
  };
  totals[symbol] += quantity;
  const { required, maximumLetters } = rules;
  const sets = Math.min(totals.Y, Math.floor(totals.A / required.A), Math.floor(totals.L / required.L));
  totals.Y -= sets * required.Y;
  totals.A -= sets * required.A;
  totals.L -= sets * required.L;

  // Keep the legacy five-row projection for all client endpoints, including reward claims.
  collection.yallaYCount = Math.min(totals.Y, maximumLetters.Y);
  collection.yallaACount = Math.min(totals.A, maximumLetters.A);
  collection.yallaLCount = Math.min(totals.L, maximumLetters.L);
  if (totals.Y > collection.yallaYCount || totals.A > collection.yallaACount || totals.L > collection.yallaLCount)
    collection.yallaLetterTotals = totals;
  else delete collection.yallaLetterTotals;
  return sets;
}
// The round and its economy receipt store the itemized Journey rewards.
export const dropJourneyPayloadBudget = 160 * 1024;

export function settle(wallet: Wallet, progress: Progress, collection: Collection, actual: Outcome,
  prediction: string, energy: number, now: string, rules: ConfigData['collection'], journey: ConfigData['journey'],
  checkpoint?: Omit<DistanceChestState, 'version'>, roll: (max: number) => number = randomInt, welcomeEligible = false,
  capacity = defaultEnergyCapacity) {
  const w = structuredClone(wallet), p = structuredClone(progress), c = structuredClone(collection);
  const rates = journey.rates ?? defaultJourneyRates;
  const m = multiplier(prediction, actual.color, rates.multipliers), yallaPoint = rates.yallaPoint * m * energy;
  const distance = rates.distance[actual.symbol] * m * energy;
  p.distance = decimal(scaled(p.distance) + BigInt(distance) * SCALE);
  // Absolute processed distance, rather than a version-specific ordinal, prevents retroactive rewards on config changes.
  const before = scaled(progress.distance);
  const processed = checkpoint ? scaled(checkpoint.processedDistance) : before;
  const watermark = processed > before ? processed : before;
  const after = scaled(p.distance);
  const claimed = BigInt(checkpoint?.claimedChestCount ?? progress.lastDistanceMilestone);
  const configured = journey.distanceBoxes;
  const pending = checkpoint?.boxReceipts?.find(box => !box.claimedAt && !box.repeat);
  const current = nextDistanceBox(journey, checkpoint, welcomeEligible);
  const chestStep = pending?.distance ?? current?.distance ?? journey.distancePerChest;
  const step = scaled(chestStep);
  const historyStep = scaled(configured?.find(rule => rule.boxId === 'journey' && rule.repeat === 'REPEATING')?.distance ?? journey.distancePerChest);
  const journeyRewards: { milestone: string; rewardType: ReturnType<typeof rollJourneyReward>['rewardType']; rewardAmount: number }[] = [];
  const boxAwards: DistanceBoxRule[] = [];
  let journeyPayloadBytes = 0;
  const accountJourneyPayload = (entry: unknown) => {
    journeyPayloadBytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
    if (journeyPayloadBytes > dropJourneyPayloadBudget) throw new RangeError('DROP_JOURNEY_PAYLOAD_CAPACITY');
  };
  const awardJourney = (milestone: bigint) => {
    const reward = { milestone: String(milestone), ...rollJourneyReward(journey, roll) };
    accountJourneyPayload(reward);
    journeyRewards.push(reward);
  };
  const queueBox = (rule: DistanceBoxRule) => {
    // Reserve room for the pending receipt metadata as well as a configured item ID.
    accountJourneyPayload({ rule, roundId: '0'.repeat(36), earnedAt: now, index: boxAwards.length,
      itemId: journey.costumeBoxes?.[rule.boxId]?.pool.reduce((longest, entry) =>
        'itemId' in entry && entry.itemId.length > longest.length ? entry.itemId : longest, '') });
    boxAwards.push(rule);
  };
  const paidRuleIds = new Set(checkpoint?.paidRuleIds);
  const oneTimeProgress = { ...checkpoint?.oneTimeProgress };
  const repeatingProgress = { ...checkpoint?.repeatingProgress };
  let repeatingDistance = checkpoint?.repeatingDistance;
  const movement = after - before;
  // Only the active box advances. A frozen one-time receipt holds the sequence until GET.
  let first = watermark / step + 1n;
  let chestProgressBefore: bigint | undefined, chestProgressAfter: bigint | undefined;
  if (pending) chestProgressBefore = chestProgressAfter = step;
  if (!pending && !configured) {
    const start = scaled(repeatingDistance ?? decimal(watermark));
    const end = repeatingDistance === undefined ? after : start + movement;
    if (repeatingDistance !== undefined) {
      repeatingDistance = decimal(end);
      chestProgressBefore = start % step;
      chestProgressAfter = chestProgressBefore + movement;
    }
    first = start / step + 1n;
    let count = end / step >= first ? end / step - first + 1n : 0n;
    if (journey.repeat === 'ONCE') count = claimed > 0n ? 0n : count > 0n ? 1n : 0n;
    for (let i = 0n; i < count; i++) awardJourney(first + i);
  } else if (!pending && current?.repeat === 'ONCE') {
    chestProgressBefore = scaled(savedDistanceBoxProgress(checkpoint?.oneTimeProgress, current.id));
    if (chestProgressBefore > step) chestProgressBefore = step;
    const progress = chestProgressBefore + movement;
    chestProgressAfter = progress >= step ? step : progress;
    oneTimeProgress[current.id] = decimal(chestProgressAfter);
    repeatingDistance ??= decimal(watermark);
    if (progress >= step) {
      paidRuleIds.add(current.id);
      queueBox(current);
    }
  } else if (!pending && current?.repeat === 'REPEATING' &&
    !checkpoint?.boxReceipts?.some(box => !box.claimedAt && box.repeat)) {
    const legacyRule = current.id === 'journey';
    const start = scaled(legacyRule ? repeatingDistance ?? decimal(watermark)
      : savedDistanceBoxProgress(checkpoint?.repeatingProgress, current.id));
    const end = legacyRule && repeatingDistance === undefined ? (after > watermark ? after : watermark)
      : start + movement;
    if (legacyRule) repeatingDistance = decimal(end);
    else repeatingProgress[current.id] = decimal(end);
    first = start / step + 1n;
    chestProgressBefore = start % step;
    chestProgressAfter = chestProgressBefore + movement;
    for (let i = first; i <= end / step; i++) {
      paidRuleIds.add(current.id);
      if (current.boxId === 'journey') awardJourney(i);
      else queueBox(current);
    }
  }
  const rewards = journeyRewards;
  const count = BigInt(rewards.length);
  const distanceEnergy = rewards.reduce((sum, r) => sum + (r.rewardType === 'Energy' ? r.rewardAmount : 0), 0);
  const distanceYallaPoint = rewards.reduce((sum, r) => sum + (r.rewardType === 'YallaPoint' ? r.rewardAmount : 0), 0);
  const distanceClover = rewards.reduce((sum, r) => sum + (r.rewardType === 'Clover' ? r.rewardAmount : 0), 0);
  const distanceCostumePoint = rewards.reduce((sum, r) => sum + (r.rewardType === 'CostumePoint' ? r.rewardAmount : 0), 0);
  const milestone = repeatingDistance !== undefined
    ? scaled(repeatingDistance) / historyStep : scaled(p.distance) / historyStep;
  p.lastDistanceMilestone = String(milestone > BigInt(p.lastDistanceMilestone) ? milestone : BigInt(p.lastDistanceMilestone));
  let collectionEnergy = 0, jackpot = 0, raid = 0, shields = 0, overflow = 0, starCompletions = 0, camelCompletions = 0;
  switch (actual.symbol) {
    case 'Crown': jackpot = Math.floor((c.crownProgress + energy) / rules.crown.required) * rules.crown.rewardAmount; c.crownProgress = (c.crownProgress + energy) % rules.crown.required; c.jackpotTickets += jackpot; break;
    case 'Star': starCompletions = Math.floor((c.starProgress + energy) / rules.star.required); collectionEnergy = starCompletions * rules.star.rewardAmount; c.starProgress = (c.starProgress + energy) % rules.star.required; break;
    case 'Camel': {
      camelCompletions = Math.floor((c.camelProgress + energy) / rules.camel.required);
      const completions = camelCompletions * rules.camel.rewardAmount; c.camelProgress = (c.camelProgress + energy) % rules.camel.required;
      const granted = grantShields(c, completions, rules.camel);
      shields = granted.shields; overflow = granted.overflow; collectionEnergy = granted.energy; break;
    }
    case 'Y': case 'A': case 'L':
      raid = collectYallaLetters(c, actual.symbol, energy, rules.yalla) * rules.yalla.rewardAmount;
      c.raidTickets += raid;
      break;
  }
  if ((c.jackpotTickets > rules.crown.maximumTickets && c.jackpotTickets > collection.jackpotTickets) || (c.raidTickets > rules.yalla.maximumTickets && c.raidTickets > collection.raidTickets)) throw new Error('Collection ticket capacity exceeded');
  w.yallaPoint += yallaPoint + distanceYallaPoint; w.energy += distanceEnergy + collectionEnergy;
  w.costumePoint += distanceCostumePoint;
  if (w.energy >= capacity) w.energyRechargeAnchor = '0';
  for (const item of [w, p, c]) { item.version++; item.updatedAt = now; }
  return { wallet: walletSchema.parse(w), progress: progressSchema.parse(p), collection: collectionSchema.parse(c),
    journeyCheckpoint: { processedDistance: p.distance, claimedChestCount: String(claimed + count),
      ...(paidRuleIds.size ? { paidRuleIds: [...paidRuleIds] } : {}),
      ...(Object.keys(oneTimeProgress).length ? { oneTimeProgress } : {}),
      ...(repeatingDistance !== undefined ? { repeatingDistance } : {}),
      ...(Object.keys(repeatingProgress).length ? { repeatingProgress } : {}) },
    boxAwards,
    distanceBoxTravel: chestProgressBefore !== undefined && chestProgressAfter !== undefined ? {
      boxId: pending?.boxId ?? current?.boxId ?? 'journey', distance: chestStep, before: decimal(chestProgressBefore),
      after: decimal(chestProgressAfter), repeat: pending ? 'ONCE' : current?.repeat ?? journey.repeat,
    } : undefined,
    journeyAward: { count: String(count), firstMilestone: String(first), distancePerChest: chestStep,
      ...('rewardType' in journey ? { rewardType: journey.rewardType, rewardAmount: journey.rewardAmount, total: rewards.reduce((sum, reward) => sum + reward.rewardAmount, 0) } : {}), rewards },
    reward: { yallaPoint, distanceYallaPoint, distance: String(distance), distanceEnergy, ...(distanceClover > 0 ? { distanceClover } : {}), distanceCostumePoint, collectionEnergy, jackpotTickets: jackpot,
      raidTickets: raid, shields, overflowShields: overflow, multiplier: m, crownCompletions: jackpot / rules.crown.rewardAmount, yallaCompletions: raid / rules.yalla.rewardAmount, starCompletions, camelCompletions } };
}
