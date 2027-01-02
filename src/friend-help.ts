import { costumeEquipment } from './costume-inventory.js';
import { energyLimit } from './star-rules.js';
import { loadEnergyCapacity } from './game-config.js';
import { repairDiscountBands, repairDiscountWeight } from './friend-repair-config.js';
import { activityExpiry, activityDisplayUntil, loadActivityPolicy, type ActivityPolicy } from './activity-policy.js';
import { randomInt, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { DEFAULT_BOTS, botPresentation, botRoles, defaultFriendHelp, friendBotIdPattern, type BotsSource } from './bots-config.js';
import { recharge } from './drop-economy.js';
import type { FriendsStore, Item, Key, Write } from './friends-store.js';
import type { ConfigSource } from './game-config.js';
import { activityPartition, journeyReadKeys } from './journey-read-keys.js';
import { currentVillageDamage, type Progress } from './model.js';
import { ApiError, decodeProgress, decodeWallet, encodeProgress, encodeWallet, playerKey } from './repository.js';
import { buildingIds, canHelpDamage, loadWorldCatalog, villageRepairCost, type WorldCatalog } from './world-config.js';

const eventInput = z.strictObject({ eventId: z.uuid() });
const giftEventId = z.string().regex(/^COSTUME_GIFT:[^:]+:[^:]+$/).max(128);
const thanksInput = z.strictObject({ eventId: z.union([z.uuid(), giftEventId]) });
const helperBot = DEFAULT_BOTS.bots[0]!;
export const helperBotTarget = {
  targetId: `bot-${helperBot.id}`, code: `bot-${helperBot.id}`,
  nickname: helperBot.id, avatarId: helperBot.avatarId, type: 'BOT', damagedBuildingCount: defaultFriendHelp.damagedBuildingsPerBot,
} as const;
const visitInput = z.strictObject({ targetId: z.union([z.uuid(), z.string().regex(friendBotIdPattern)]) });
const helpInput = visitInput.extend({ requestId: z.uuid() });
const interval = 4 * 60 * 60 * 1000;

export const helpPrefix = 'FRIEND_HELP#';
const thanksPrefix = 'FRIEND_HELP_THANKS#';
const unreadPrefix = 'FRIEND_HELP_UNREAD#';
const conflict = () => new ApiError(409, 'STATE_CHANGED_RETRY_SAME_REQUEST');

export function rollRepairDiscount(roll: (max: number) => number = randomInt, weightsBps?: readonly number[]): number {
  let ticket = roll(weightsBps ? 10000 : repairDiscountWeight);
  for (const [index, { min, max, weight: legacyWeight }] of repairDiscountBands.entries()) {
    const weight = weightsBps ? weightsBps[index]! : legacyWeight;
    if (ticket < weight) return min === max ? min : min + roll(max - min + 1);
    ticket -= weight;
  }
  throw new RangeError('Invalid Friend HELP discount roll');
}

export function cloverState(row: Record<string, unknown> | undefined, now: number) {
  const capacity = Number(row?.capacity ?? 5);
  const previous = Number(row?.remaining ?? 5);
  const anchor = typeof row?.anchor === 'number' ? row.anchor : now;
  const charges = Math.max(0, Math.floor((now - anchor) / interval));
  const remaining = previous >= capacity ? previous : Math.min(capacity, previous + charges);
  const nextAnchor = remaining >= capacity ? null : anchor + charges * interval;
  return { remaining, capacity, anchor: nextAnchor, nextAt: nextAnchor === null ? null : new Date(nextAnchor + interval).toISOString() };
}

export function grantClover(row: Record<string, unknown> | undefined, now: number, amount: number) {
  const current = cloverState(row, now);
  const remaining = current.remaining + amount;
  if (!Number.isSafeInteger(remaining)) throw new ApiError(409, 'CLOVER_BALANCE_OVERFLOW');
  return { ...(row?.capacity ? {capacity:current.capacity} : {}), remaining, anchor: remaining >= current.capacity ? null : current.anchor,
    version: Number(row?.version ?? 0) + 1 };
}

function indexedEvent(player: string, prefix: string, event: {eventId: string; occurredAt: string} & Record<string, unknown>, policy: ActivityPolicy): Item {
  const key = playerKey(player, prefix + event.eventId);
  return { ...key, ...event, version: 1, activityExpiresAt: activityExpiry(event.occurredAt, policy), journeyPK: activityPartition(player), journeySK: `${event.occurredAt}#${event.eventId}#${key.SK}` };
}

export class FriendHelpService {
  constructor(private store: FriendsStore, private configs: ConfigSource, private clock = Date.now,
    private roll = randomInt, private activityPolicy = loadActivityPolicy(),
    private bots: BotsSource = { load: async () => DEFAULT_BOTS }) {}

  async helperBots(player: string, now = this.clock(), targetId?: string) {
    const config = await this.bots.load();
    const settings = { ...defaultFriendHelp, ...config.friendHelp };
    const damageIds = buildingIds.slice(0, settings.damagedBuildingsPerBot);
    const day = new Date(now).toISOString().slice(0, 10);
    const visible = config.bots.filter(bot => botRoles(bot).helpTarget).slice(0, settings.visibleBotCount);
    return Promise.all(visible.filter(bot => !targetId || targetId === `bot-${bot.id}`).map(async bot => {
      const id = `bot-${bot.id}`;
      const key = playerKey(player, bot.id === helperBot.id ? 'FRIEND_HELP_BOT' : `FRIEND_HELP_BOT#${bot.id}`);
      const row = await this.store.get(key);
      const storedDay = typeof row?.day === 'string' ? row.day : '';
      const repaired = settings.dailyReset && storedDay < day ? [] : (row?.repaired ?? []) as string[];
      const remaining = damageIds.filter(building => !repaired.includes(building));
      return {
        target: { targetId: id, code: id, ...botPresentation(bot), type: 'BOT' as const,
          damagedBuildingCount: remaining.length },
        remaining, repaired, row, key, day: storedDay > day ? storedDay : day,
      };
    }));
  }

  private async helperBotFor(player: string, targetId: string, now = this.clock()) {
    const [bot] = await this.helperBots(player, now, targetId);
    if (!bot) throw new ApiError(404, 'FRIEND_HELP_BOT_UNAVAILABLE');
    return bot;
  }

  private async party(id: string) {
    const profile = await this.store.get(playerKey(id, 'PROFILE'));
    return { id, type: 'PLAYER', nickname: profile?.nickname ?? 'Player', avatarId: profile?.avatarId ?? null };
  }

  private async target(player: string, targetId: string) {
    const key: Key = { PK: `FRIENDS#PAIR#${[player, targetId].sort().join('#')}`, SK: 'STATE' };
    const pair = await this.store.get(key);
    if (player === targetId || pair?.state !== 'ACCEPTED' || typeof pair.revision !== 'string')
      throw new ApiError(403, 'FRIEND_REQUIRED');
    const row = await this.store.get(playerKey(targetId, 'PROGRESS'));
    if (!row) throw new ApiError(404, 'PLAYER_NOT_FOUND');
    return { key, revision: pair.revision, progress: decodeProgress(row) };
  }

  eligibleDamage(progress: Progress, world: WorldCatalog['worlds'][number]) {
    const damage = currentVillageDamage(progress);
    return new Set(world.buildings.filter(building => {
      const attackId = damage[building.id];
      return attackId && canHelpDamage(progress, building.id) && villageRepairCost(progress, building) > 0;
    }).map(building => building.id));
  }

  async catalog() {
    return loadWorldCatalog(this.configs);
  }

  private async village(progress: Progress) {
    const catalog = await this.catalog();
    const world = catalog.worlds.find(entry => entry.id === progress.worldId)!;
    const damage = currentVillageDamage(progress);
    const eligible = this.eligibleDamage(progress, world);
    const repairs = world.buildings.flatMap(building => {
      const attackId = damage[building.id];
      if (!attackId) return [];
      const cost = villageRepairCost(progress, building);
      return [{ buildingId: building.id, attackId, cost, name: building.displayName,
        eligible: eligible.has(building.id), levelBefore: progress.villageDamage?.levelsBefore?.[building.id] ?? null }];
    });
    return { world, levels: progress.facilityLevels, worldRunId: progress.worldRunId, village: progress.village, repairs };
  }

  async clover(player: string) {
    const row = await this.store.get(playerKey(player, 'FRIEND_HELP_CLOVER'));
    const now = this.clock();
    return { clover: cloverState(row, now), serverTime: new Date(now).toISOString() };
  }

  private async botVillage(player: string, bot: Awaited<ReturnType<FriendHelpService['helperBotFor']>>) {
    const [catalog, row] = await Promise.all([this.catalog(), this.store.get(playerKey(player, 'PROGRESS'))]);
    const progress = row ? decodeProgress(row) : null;
    const world = catalog.worlds.find(entry => entry.id === progress?.worldId) ?? catalog.worlds[0]!;
    const damaged = new Set(bot.remaining);
    const repairs = world.buildings.filter(building => damaged.has(building.id)).map(building => ({
      buildingId: building.id, attackId: `help-bot:${building.id}`,
      cost: Math.ceil((building.levels[1]?.upgradeCost ?? 0) / 2), name: building.displayName,
      eligible: true, levelBefore: 3,
    }));
    return { world, levels: buildingIds.map(id => damaged.has(id) ? 2 : 3),
      worldRunId: bot.target.targetId, village: progress?.village ?? 1, repairs };
  }

  private async visit(player: string, targetId: string) {
    if (targetId.startsWith('bot-')) {
      const bot = await this.helperBotFor(player, targetId);
      const [village, balance] = await Promise.all([this.botVillage(player, bot), this.clover(player)]);
      const { targetId: id, type, nickname, avatarId } = bot.target;
      return { ...village, friend: {id, type, nickname, avatarId}, equippedCostume: {}, ...balance };
    }
    const target = await this.target(player, targetId);
    const [village, friend, balance, costume] = await Promise.all([this.village(target.progress), this.party(targetId),
      this.clover(player), this.store.get(playerKey(targetId, 'COSTUME'))]);
    return { ...village, friend, equippedCostume: costumeEquipment(costume), ...balance };
  }

  private async help(player: string, {targetId, requestId}: z.infer<typeof helpInput>) {
    const receiptKey = playerKey(player, `FRIEND_HELP_REQUEST#${requestId}`);
    const cloverKey = playerKey(player, 'FRIEND_HELP_CLOVER');
    const walletKey = playerKey(player, 'WALLET');
    let percent: number | undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      const receipt = await this.store.get(receiptKey);
      if (receipt) {
        if (receipt.targetId !== targetId) throw new ApiError(409, 'IDEMPOTENCY_CONFLICT');
        return receipt.result;
      }
      const now = this.clock(), occurredAt = new Date(now).toISOString();
      const bot = targetId.startsWith('bot-') ? await this.helperBotFor(player, targetId, now) : undefined;
      const target = bot ? null : await this.target(player, targetId);
      const [village, row, sender, storedWallet] = await Promise.all([
        bot ? this.botVillage(player, bot) : this.village(target!.progress), this.store.get(cloverKey), this.party(player), this.store.get(walletKey),
      ]);
      const eligible = village.repairs.filter(repair => repair.eligible);
      const current = cloverState(row, now);
      if (!eligible.length || !current.remaining) {
        if (await this.store.get(receiptKey)) continue;
        throw new ApiError(409, eligible.length ? 'NO_CLOVER' : 'NO_HELP_ELIGIBLE_DAMAGE');
      }
      if (!storedWallet) throw new ApiError(404, 'PLAYER_NOT_FOUND');
      const selected = eligible[this.roll(eligible.length)]!;
      if (percent === undefined) {
        const { data } = await this.configs.load('collection');
        percent = rollRepairDiscount(this.roll, data.friendRepairWeightsBps);
      }
      const before = decodeWallet(storedWallet);
      const capacity = energyLimit(await loadEnergyCapacity(this.configs),before);
      const wallet = recharge(before, now, capacity);
      const walletVersion = wallet.version++;
      wallet.energy += percent;
      if (wallet.energy >= capacity) wallet.energyRechargeAnchor = '0';
      wallet.updatedAt = occurredAt;
      const savedYP = Math.min(selected.cost, Math.max(1, Math.floor(selected.cost * percent / 100)));
      const clover = cloverState({ ...cloverKey, capacity:current.capacity, remaining: current.remaining - 1, anchor: current.anchor ?? now }, now);
      const event = { eventId: randomUUID(), type: 'FRIEND_HELP_REPAIR', occurredAt, sender, recipientId: targetId,
        buildingId: selected.buildingId, attackId: selected.attackId, worldRunId: village.worldRunId, buildingName: selected.name, worldId: village.world.id, percent, savedYP,
        remainingCost: selected.cost - savedYP, thanked: false };
      const result = { event, clover, serverTime: occurredAt, energyReward: percent };
      const recipientWrites: Write[] = [];
      if (target) {
        const { progress } = target;
        const version = progress.version++;
        progress.updatedAt = occurredAt;
        const damage = progress.villageDamage!;
        damage.help = { ...damage.help, [selected.buildingId]: { attackId: selected.attackId, savedYP } };
        recipientWrites.push(
          { check: target.key, expected: target.revision },
          { item: { ...playerKey(targetId, 'PROGRESS'), ...encodeProgress(progress),
            ...journeyReadKeys(targetId, 'PROGRESS', progress) }, expected: version },
          { item: indexedEvent(targetId, helpPrefix, event, this.activityPolicy), expected: null },
          { item: { ...playerKey(targetId, unreadPrefix + event.eventId), event }, expected: null },
        );
      }
      if (bot) {
        const version = Number(bot.row?.version ?? 0);
        recipientWrites.push({
          item: { ...bot.key, day: bot.day, repaired: [...bot.repaired, selected.buildingId], version: version + 1 },
          expected: bot.row ? version : null,
        });
      }
      if (await this.store.commit([
        ...recipientWrites,
        { item: { ...cloverKey, ...(row?.capacity ? {capacity:current.capacity} : {}), remaining: clover.remaining, anchor: clover.anchor, version: Number(row?.version ?? 0) + 1 },
          expected: row ? Number(row.version) : null },
        { item: { ...walletKey, ...encodeWallet(wallet) }, expected: walletVersion },
        { item: { ...receiptKey, targetId, result }, expected: null },
      ])) return result;
    }
    throw conflict();
  }

  private async thanks(player: string, eventId: string) {
    const sourceKey = playerKey(player, helpPrefix + eventId);
    for (let attempt = 0; attempt < 5; attempt++) {
      const source = await this.store.get(sourceKey);
      if (source?.type !== 'FRIEND_HELP_REPAIR' || source.recipientId !== player)
        throw new ApiError(404, 'HELP_EVENT_NOT_FOUND');
      const now = this.clock();
      const expiry = typeof source.activityExpiresAt === 'number' ? source.activityExpiresAt : undefined;
      if (typeof source.occurredAt !== 'string' || Date.parse(source.occurredAt) > now ||
          !(activityDisplayUntil(source.occurredAt, this.activityPolicy, expiry) > now))
        throw new ApiError(409, 'HELP_EVENT_EXPIRED');
      if (source.thanked === true) return { thanked: true };
      const helperId = (source.sender as {id: string}).id;
      const event = { eventId: `thanks:${eventId}`, originalHelpEventId: eventId, type: 'FRIEND_HELP_THANKS',
        occurredAt: new Date(now).toISOString(), sender: await this.party(player),
        recipientId: helperId, message: 'Thanks for helping my Village!' };
      if (await this.store.commit([
        { item: { ...source, activityExpiresAt: source.activityExpiresAt ?? activityExpiry(source.occurredAt, this.activityPolicy),
          thanked: true, version: Number(source.version) + 1 }, expected: Number(source.version) },
        { item: indexedEvent(helperId, thanksPrefix, event, this.activityPolicy), expected: null },
      ])) return { thanked: true };
    }
    throw conflict();
  }

  private async thankGift(player: string, eventId: string) {
    const key = playerKey(player, 'ACTIVITY_FEED#' + eventId);
    for (let attempt = 0; attempt < 5; attempt++) {
      const source = await this.store.get(key);
      const gift = source?.event as Record<string, unknown> | undefined;
      const sender = z.object({ id: z.uuid(), type: z.literal('PLAYER') }).safeParse(gift?.sender);
      if (!source || gift?.type !== 'COSTUME_GIFT' || gift.eventId !== eventId ||
          gift.recipientId !== player || !sender.success || sender.data.id === player)
        throw new ApiError(404, 'GIFT_EVENT_NOT_FOUND');
      const now = this.clock();
      const expiry = typeof source.activityExpiresAt === 'number' ? source.activityExpiresAt : undefined;
      if (typeof gift.occurredAt !== 'string' || Date.parse(gift.occurredAt) > now ||
          !(activityDisplayUntil(gift.occurredAt, this.activityPolicy, expiry) > now))
        throw new ApiError(409, 'GIFT_EVENT_EXPIRED');
      if (gift.thanked === true) return { thanked: true };
      const event = { eventId: `thanks:${eventId}`, originalGiftEventId: eventId, type: 'COSTUME_GIFT_THANKS',
        occurredAt: new Date(now).toISOString(), sender: await this.party(player), recipientId: sender.data.id };
      // The unique outgoing event guards both writes, including retries against older gift rows.
      if (await this.store.commit([
        { item: { ...source, event: { ...gift, thanked: true } } },
        { item: indexedEvent(sender.data.id, thanksPrefix, event, this.activityPolicy), expected: null },
      ])) return { thanked: true };
    }
    throw conflict();
  }

  async route(player: string, route: string, query: unknown, body: () => unknown) {
    const parse = <T>(schema: z.ZodType<T>, input: unknown) => {
      const result = schema.safeParse(input);
      if (!result.success) throw new ApiError(400, 'INVALID_REQUEST');
      return result.data;
    };
    switch (route) {
      case 'GET /friends/help/visit': return this.visit(player, parse(visitInput, query).targetId);
      case 'POST /friends/help/repair': return this.help(player, parse(helpInput, body()));
      case 'POST /friends/help/thanks': {
        const { eventId } = parse(thanksInput, body());
        return eventId.startsWith('COSTUME_GIFT:') ? this.thankGift(player, eventId) : this.thanks(player, eventId);
      }
      case 'GET /friends/help/unread': return { entries: (await this.store.list(playerKey(player, '').PK, unreadPrefix, 20)).map(row => row.event) };
      case 'POST /friends/help/read': {
        const { eventId } = parse(eventInput, body());
        if (!await this.store.commit([{ remove: playerKey(player, unreadPrefix + eventId) }])) throw conflict();
        return { read: true };
      }
      default: throw new ApiError(404, 'ROUTE_NOT_FOUND');
    }
  }
}
