import { randomInt } from 'node:crypto';
import type { ConfigData, DistanceBoxRule } from './game-config.js';
import type { rollJourneyReward } from './drop-economy.js';

export const welcomeEligibilityKey = 'JOURNEY#WELCOME_ELIGIBLE';
export const distanceChestsKey = 'JOURNEY#CHESTS';

export interface DistanceBoxReceipt {
  id: string;
  boxId: string;
  distance: string;
  itemId?: string;
  reward?: ReturnType<typeof rollJourneyReward>;
  earnedAt: string;
  repeat?: true;
  claimedAt?: string;
}

export interface DistanceChestState {
  version: number;
  processedDistance: string;
  claimedChestCount: string;
  boxReceipts?: DistanceBoxReceipt[];
  paidRuleIds?: string[];
  oneTimeProgress?: Record<string, string>;
  repeatingDistance?: string;
  repeatingProgress?: Record<string, string>;
  welcomeClaimed?: boolean;
  welcomeFlow?: 'COSTUME' | 'DAILY_GIFTS' | 'COMPLETE';
}

export async function welcomeFlowStage(player: string, state: DistanceChestState | undefined,
  store: { get(player: string, key: string): Promise<unknown> }, config: () => Promise<ConfigData['journey'] | undefined>) {
  if (state?.welcomeFlow) return state.welcomeFlow;
  if (state?.welcomeClaimed || !await store.get(player, welcomeEligibilityKey)) return null;
  if (state?.boxReceipts?.some(box => box.boxId === 'welcome' && !box.claimedAt)) return 'WELCOME';
  const journey = await config();
  return journey?.distanceBoxes?.some(rule => rule.boxId === 'welcome') &&
    journey.costumeBoxes?.welcome?.enabled !== false ? 'WELCOME' : null;
}

export function nextDistanceBox(config: ConfigData['journey'], state: Omit<DistanceChestState, 'version'> | undefined,
  welcomeEligible: boolean): DistanceBoxRule | undefined {
  const rules = config.distanceBoxes?.filter(rule =>
    (rule.boxId !== 'welcome' || welcomeEligible) &&
    (rule.boxId === 'journey' || config.costumeBoxes?.[rule.boxId]?.enabled !== false)) ??
    [{ id: 'journey', boxId: 'journey', distance: config.distancePerChest, repeat: config.repeat, priority: 0 }];
  const once = rules.filter(rule => rule.repeat === 'ONCE' &&
    !state?.paidRuleIds?.includes(rule.id) && (rule.boxId !== 'welcome' || !state?.welcomeClaimed) &&
    (rule.id !== 'journey' || !state?.claimedChestCount || state.claimedChestCount === '0'));
  return once.sort((a, b) => a.priority - b.priority)[0] ?? rules.find(rule => rule.repeat === 'REPEATING');
}

export function savedDistanceBoxProgress(progress: Record<string, string> | undefined, id: string): string {
  return progress && Object.hasOwn(progress, id) ? progress[id]! : '0';
}

export function drawCostume<T extends { weight: number }>(pool: readonly T[], roll = randomInt(10000)): T {
  return pool.find(entry => (roll -= entry.weight) < 0)!;
}

export function distanceBoxReceipt(rule: DistanceBoxRule, config: ConfigData['journey'],
  roundId: string, index: number, now: string, rollJourney: () => ReturnType<typeof rollJourneyReward>): DistanceBoxReceipt {
  const repeat = rule.repeat === 'REPEATING';
  const receipt: DistanceBoxReceipt = {
    id: repeat ? `${rule.id}:${roundId}:${index}` : rule.id,
    boxId: rule.boxId, distance: rule.distance, earnedAt: now, ...(repeat ? { repeat: true } : {}),
  };
  if (rule.boxId === 'journey') return { ...receipt, reward: rollJourney() };
  const prize = drawCostume(config.costumeBoxes![rule.boxId]!.pool);
  return 'itemId' in prize ? { ...receipt, itemId: prize.itemId }
    : { ...receipt, reward: { rewardType: prize.rewardType, rewardAmount: prize.rewardAmount } };
}
