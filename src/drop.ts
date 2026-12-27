import { isStickerPackReward } from './reward-catalog.js';
import { creditStickerRewards, prepareStickerGrant } from './sticker-service.js';
import { rewardStickers } from './sticker-source.js';
import { benefits, shieldLimit, unlock } from './construction-stars.js';
import { energyLimit } from './star-rules.js';
import { distanceChestsKey, distanceBoxReceipt, nextDistanceBox, savedDistanceBoxProgress, welcomeEligibilityKey, welcomeFlowStage, type DistanceChestState } from './distance-boxes.js';
import { changeCostumeQuantity } from './costume-inventory.js';
import { grantClover } from './friend-help.js';
import { loadActivityPolicy } from './activity-policy.js';
import { BingoMission } from './bingo.js';
import type { BingoEvent } from './bingo-config.js';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand, type TransactWriteCommandInput, QueryCommand, NumberValue } from '@aws-sdk/lib-dynamodb';
import { z } from 'zod';
import { defaultEnergyCapacity, dropMultiplierSchema, GameConfigs, loadEnergyCapacity, type ConfigData, type ConfigSource, type GameConfig } from './game-config.js';
import { ApiError, createDynamoRepository, firstDropWinKey, playerKey, type PlayerRepository } from './repository.js';
import type { Principal, Save, Wallet, Progress } from './model.js';
import { activityFeedItem, journeyReadKeys, withoutJourneyKeys } from './journey-read-keys.js';
import { ResultPools, isExcludedSet, color, outcomeSchema, type AssignedSet, type Outcome, type PoolSource } from './pools.js';
import { collectionSchema, newCollection, recharge, settle, multiplier, decimal, scaled, rollJourneyReward, type Collection } from './drop-economy.js';
import { createRaidAssignments } from './raid-assignments.js';
import { journeyStickerPrefix, type ConfirmedStickers } from './sticker-draw.js';

export const requestId = z.string().uuid();
export const beginSchema = z.strictObject({ requestId, prediction: color, energyCost: dropMultiplierSchema });
export const resultSchema = z.strictObject({ requestId, actual: outcomeSchema, physicsVersion: z.string().min(1).max(128) });
export const cancelSchema = z.strictObject({ requestId, reason: z.literal('PHYSICS_TIMEOUT'),
  autoReplay: z.literal(true).optional(), appVersion: z.string().max(100).optional(),
  physicsEnvironment: z.string().max(512).optional() });
export interface Session { schemaVersion: 1; version: number; updatedAt: string; sessionId: string; mode: 'ENERGY_DROP';
  status: 'ACTIVE'; nextRound: number; completedRounds: number; pendingRoundId: string | null; recentConfirmedResults?: { round: number; color: string; symbol: string }[] }
export interface Round extends AssignedSet { schemaVersion: 1; version: number; updatedAt: string; sessionId: string; roundId: string;
  roundNumber: number; status: 'ISSUED' | 'SETTLED' | 'CANCELLED'; prediction: z.infer<typeof color>; energyCost: number;
  multiplier: number; collectionConfig?: GameConfig<'collection'>; journeyConfig?: GameConfig<'journey'>; issuedAt: string; cancelAfter: string; policy: 'PERMISSIVE';
  failedSetIds?: number[]; replacementRoundId?: string; replacesRoundId?: string;
  firstDropWin?: true; actual?: Outcome; observedActual?: Outcome; actualPhysicsVersion?: string;
  matchStatus?: string; reward?: ReturnType<typeof settle>['reward']; settledAt?: string }
type Item = Record<string, any>;
// Legacy reservations retain their original identity. This hint is response-only.
function roundView(round: Item): Item {
  return round.status === 'ISSUED' && isExcludedSet(round.setId)
    ? { ...round, physicsExcluded: true } : round;
}
export interface Write { sk: string; value: Item; expectedVersion?: number; delete?: true; owner?: string; check?: { key: { PK: string; SK: string }; field: string; value: string | number | null } }
export interface DropStore { get(player: string, sk: string, rawPartition?: boolean): Promise<Item | undefined>; commit(player: string, writes: Write[]): Promise<void> }
export class DynamoDropStore implements DropStore {
  constructor(private client: DynamoDBDocumentClient, private table: string, private activityPolicy = loadActivityPolicy()) {}
  async get(player: string, sk: string, rawPartition = false) {
    const { Item } = await this.client.send(new GetCommand({ TableName: this.table, Key: rawPartition ? {PK:player,SK:sk} : playerKey(player, sk), ConsistentRead: true }));
    if (!Item) return undefined; const { PK, SK, ...value } = Item; return withoutJourneyKeys(value);
  }
  async list(player: string, prefix: string, limit?: number, newestFirst = true): Promise<Item[]> {
    const items: Item[] = []; let cursor: Record<string, any> | undefined;
    do {
      const result = await this.client.send(new QueryCommand({ TableName: this.table,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)', ExpressionAttributeValues: { ':pk': `PLAYER#${player}`, ':sk': prefix },
        ConsistentRead: true, ExclusiveStartKey: cursor, ...(limit ? { ScanIndexForward: !newestFirst, Limit: limit-items.length } : {}) }));
      for (const { PK, SK, ...value } of result.Items ?? []) items.push({ ...withoutJourneyKeys(value), _key: SK });
      cursor = result.LastEvaluatedKey;
    } while (cursor && (!limit || items.length < limit));
    return items;
  }
  async commit(player: string, writes: Write[]) {
    await this.client.send(new TransactWriteCommand({ TransactItems: writes.flatMap((w): NonNullable<TransactWriteCommandInput['TransactItems']> => {
      if (w.check) return [{ ConditionCheck: {
        TableName: this.table, Key: w.check.key,
        ...(w.check.value === null ? { ConditionExpression: 'attribute_not_exists(PK)' } : {
          ConditionExpression: '#field = :value', ExpressionAttributeNames: { '#field': w.check.field },
          ExpressionAttributeValues: { ':value': w.check.value },
        }),
      } }];
      const owner = w.owner ?? player;
      const Key = playerKey(owner, w.sk);
      const condition = w.expectedVersion === undefined ? { ConditionExpression: 'attribute_not_exists(PK)' } :
        { ConditionExpression: '#v = :v', ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':v': w.expectedVersion } };
      if (w.delete) return [{ Delete: { TableName: this.table, Key, ...condition } }];
      const value: Item = { ...w.value, ...journeyReadKeys(owner, w.sk, w.value, false) };
      for (const k of w.sk === 'WALLET' ? ['energyRechargeAnchor', 'energyRechargeHighWater'] :
        w.sk === 'PROGRESS' ? ['distance', 'lastDistanceMilestone', 'constructionStars'] : []) value[k] = NumberValue.from(value[k]);
      const feed = activityFeedItem(owner, w.sk, w.value, this.activityPolicy);
      return [
        { Put: { TableName: this.table, Item: { ...Key, ...value }, ...condition } },
        ...(feed ? [{ Put: { TableName: this.table, Item: feed } }] : []),
      ];
    }) }));
  }
}
const sameOutcome = (a: Outcome | undefined, b: Outcome) => !!a && a.ball === b.ball && a.color === b.color && a.symbol === b.symbol;
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const conflict = (e: unknown) => e instanceof Error && ['TransactionCanceledException', 'ConditionalCheckFailedException'].includes(e.name);
export class DropService {
  constructor(private players: PlayerRepository, private db: DropStore, private pools: PoolSource,
    private clock = Date.now, private uuid = randomUUID, private configs: ConfigSource = new GameConfigs(),
    private rollEvent = () => randomInt(10000)) {}
  async bingoRecord(player: string, now: string, events: Parameters<BingoMission['record']>[2]) {
    return new BingoMission(this.db, this.configs).record(player, now, events);
  }
  private async owner(principal: Principal) {
    const id = await this.players.find(principal); if (!id) throw new ApiError(404, 'PLAYER_NOT_FOUND'); return id;
  }
  private async retry<T>(action: () => Promise<T>): Promise<T> {
    for (let i = 0; i < 5; i++) { try { return await action(); } catch (e) { if (!conflict(e)) throw e; } }
    throw new ApiError(409, 'STATE_CHANGED_RETRY_SAME_REQUEST');
  }
  private async session(player: string, id?: string): Promise<Session | undefined> {
    const active = await this.db.get(player, 'SESSION#ACTIVE');
    if (!active || (id && id !== active.sessionId)) { if (id) throw new ApiError(404, 'SESSION_NOT_FOUND'); return undefined; }
    return await this.db.get(player, `SESSION#${active.sessionId}`) as Session | undefined;
  }
  private receipt(type: string, id: string, cause: string, before: Wallet, after: Wallet, result: unknown, requestHash: string, now: string): Write[] {
    const value = { schemaVersion: 1, version: 1, updatedAt: now, operationId: id, operationType: type, causeKey: cause,
      requestHash, configVersion: 'energy-drop-v1:collection-v3', committedAt: now,
      deltas: { energy: after.energy - before.energy, yallaPoint: after.yallaPoint - before.yallaPoint, costumePoint: after.costumePoint - before.costumePoint, diamond: 0 },
      balancesBefore: before, balancesAfter: after, walletVersionAfter: after.version, result };
    return [{ sk: `ECONOMY#OP#${id}`, value }, { sk: `ECONOMY#CAUSE#${cause}`, value: { operationId: id, requestHash } }];
  }
  private async isWelcomeEligible(player: string, config: GameConfig<'journey'>['data']) {
    return !!config.distanceBoxes?.some(rule => rule.boxId === 'welcome') &&
      !!await this.db.get(player, welcomeEligibilityKey);
  }
  private async distanceBoxProgress(player: string, progress: Progress, state?: DistanceChestState) {
    const receipts = state?.boxReceipts ?? [];
    const pending = receipts.find(box => !box.claimedAt && !box.repeat) ?? receipts.find(box => !box.claimedAt);
    if (pending) return { id: pending.id, boxId: pending.boxId, distance: pending.distance,
      progress: pending.distance, repeat: pending.repeat ? 'REPEATING' : 'ONCE', pending: true };
    const config = (await this.configs.load('journey').catch(() => undefined))?.data;
    if (!config) return null;
    const current = nextDistanceBox(config, state, await this.isWelcomeEligible(player, config));
    if (!current) return null;
    const target = scaled(current.distance);
    const distance = scaled(current.repeat === 'ONCE' ? savedDistanceBoxProgress(state?.oneTimeProgress, current.id)
      : current.id === 'journey' ? state?.repeatingDistance ?? progress.distance
      : savedDistanceBoxProgress(state?.repeatingProgress, current.id));
    return { ...current, progress: decimal(current.repeat === 'REPEATING' ? distance % target
      : distance > target ? target : distance), pending: false };
  }
  private async snapshot(player: string, journey: ConfigData['journey']) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const s = await this.session(player);
      const save = await this.players.read(player); if (!save) throw new ApiError(404, 'PLAYER_NOT_FOUND');
      const collection = await this.db.get(player, 'COLLECTION');
      const round = s?.pendingRoundId ? await this.db.get(player, `ROUND#${s.pendingRoundId}`) : null;
      const bingo = new BingoMission(this.db, this.configs);
      const now = new Date(this.clock()).toISOString();
      const bingoState = await bingo.state(player, now);
      const chests = await this.db.get(player, distanceChestsKey) as DistanceChestState | undefined;
      const activeDistanceBox = await this.distanceBoxProgress(player, save.progress, chests);
      const after = await this.session(player);
      // Every issue/settle/cancel changes this version. Never pair a stale issued Round with a settled Wallet.
      if (s?.version !== after?.version || s?.sessionId !== after?.sessionId) continue;
      const shieldBase = journey.constructionStarUpgrades?.length || save.progress.constructionStarBenefits
        ? (await this.configs.load('collection')).data.camel.maximumShields : 3;
      const {pending, ...constructionStarBenefits} = benefits(save.progress,save.wallet,journey,shieldBase);
      const {energyCapacity,dropMultipliers} = constructionStarBenefits;
      return { ...(save.progress.constructionStarBenefits || journey.constructionStarUpgrades?.some(r=>r.enabled)
        ? {constructionStarBenefits} : {}), session: s ?? null, round: round ? roundView(round) : null, save, collection: collection ?? null, energyCapacity, dropMultipliers, serverTime: now, bingo: bingo.view(bingoState, now),
        activeDistanceBox,
        welcomeFlow: await welcomeFlowStage(player, chests, this.db,
          async () => (await this.configs.load('journey').catch(() => undefined))?.data),
        pendingDistanceBoxes: (chests?.boxReceipts ?? []).filter(receipt => !receipt.claimedAt)
          .sort((a, b) => Number(!!a.repeat) - Number(!!b.repeat)) };
    }
    throw new ApiError(409, 'STATE_CHANGED_RETRY_SAME_REQUEST');
  }
  async active(principal: Principal) {
    const player = await this.owner(principal);
    return this.retry(async () => {
      const save = (await this.players.read(player))!, nowMs = this.clock(), now = new Date(nowMs).toISOString();
      const journey = (await this.configs.load('journey')).data;
      const writes: Write[] = [];
      let wallet = save.wallet;
      const { constructionStars, constructionStarBenefits } = save.progress;
      const due = journey.constructionStarUpgrades?.some(rule => rule.enabled &&
        BigInt(rule.requiredStars) <= BigInt(constructionStars) &&
        !constructionStarBenefits?.applied.some(applied => applied.id === rule.id));
      if (due) {
        // Use the same grant path on session refresh and on construction. Only construction presents changes.
        const progress = structuredClone(save.progress);
        wallet = structuredClone(save.wallet);
        const shields = (await this.configs.load('collection')).data.camel.maximumShields;
        const changes = await unlock(this.db, player, progress, wallet, journey, shields, nowMs, writes);
        if (changes.length) {
          progress.version++;
          progress.updatedAt = now;
          writes.push({ sk: 'PROGRESS', value: progress, expectedVersion: save.progress.version });
        }
      }
      const capacity = energyLimit(journey.energyCapacity ?? defaultEnergyCapacity, wallet);
      const w = recharge(wallet, nowMs, capacity);
      // Fence reward writers that rely on wallet version even for shield-only unlocks.
      if (writes.length || JSON.stringify(w) !== JSON.stringify(save.wallet)) {
        w.version++; w.updatedAt = now;
        writes.push({ sk: 'WALLET', value: w, expectedVersion: save.wallet.version });
        if (w.energy !== save.wallet.energy) writes.push(...this.receipt('recharge', `recharge:${w.version}`, `recharge:${w.version}`, save.wallet, w, {}, hash({ now }), now));
        await this.db.commit(player, writes);
      }
      return this.snapshot(player, journey);
    });
  }
  async open(principal: Principal) {
    const player = await this.owner(principal);
    await this.retry(async () => {
      if (await this.session(player)) return;
      const now = new Date(this.clock()).toISOString(), sessionId = this.uuid();
      const session: Session = { schemaVersion: 1, version: 1, updatedAt: now, sessionId, mode: 'ENERGY_DROP', status: 'ACTIVE',
        nextRound: 1, completedRounds: 0, pendingRoundId: null };
      const writes: Write[] = [{ sk: 'SESSION#ACTIVE', value: { sessionId, schemaVersion: 1, version: 1, updatedAt: now } },
        { sk: `SESSION#${sessionId}`, value: session }];
      if (!await this.db.get(player, 'COLLECTION')) writes.push({ sk: 'COLLECTION', value: newCollection(now) });
      await this.db.commit(player, writes);
    });
    return this.active(principal);
  }
  async round(principal: Principal, sessionId: string, roundId: string, stickerSupport = false) {
    const player = await this.owner(principal); await this.session(player, sessionId);
    for (let attempt = 0; attempt < 5; attempt++) {
      const snapshot = await this.snapshot(player, (await this.configs.load('journey')).data);
      const round = await this.db.get(player, `ROUND#${roundId}`);
      if (!round || round.sessionId !== sessionId) throw new ApiError(404, 'ROUND_NOT_FOUND');
      const after = await this.session(player, sessionId);
      if (after?.version !== snapshot.session?.version) continue;
      const batch = stickerSupport && round.status === 'SETTLED' && !round.journeyPresented
        ? await this.db.get(player, journeyStickerPrefix + roundId) : undefined;
      const packs = (batch?.result as ConfirmedStickers | undefined)?.packs;
      return { ...snapshot, round: roundView(round), ...(packs && { journeyStickerPacks: packs.map(pack => ({
        packId: pack.packId, revision: pack.revision, boxIndex: pack.boxIndex, cardCount: pack.stickerIds.length,
      })) }) };
    }
    throw new ApiError(409, 'STATE_CHANGED_RETRY_SAME_REQUEST');
  }
  async begin(principal: Principal, sessionId: string, input: z.infer<typeof beginSchema>) {
    if (process.env.ENVIRONMENT !== 'dev' || process.env.RESULT_POLICY !== 'PERMISSIVE') throw new ApiError(503, 'RESULT_POLICY_DISABLED');
    const player = await this.owner(principal), requestHash = hash({ sessionId, ...input });
    const marker = `DROP#REQUEST#${input.requestId}`;
    return this.retry(async () => {
      const previous = await this.db.get(player, marker);
      if (previous) {
        if (previous.requestHash !== requestHash) throw new ApiError(409, 'IDEMPOTENCY_CONFLICT');
        return this.round(principal, sessionId, previous.roundId);
      }
      const s = (await this.session(player, sessionId))!;
      if (s.pendingRoundId) throw new ApiError(409, 'ROUND_PENDING');
      if ((await this.db.get(player, 'BONUS#STATE'))?.run) throw new ApiError(409, 'BONUS_ACTIVE');
      const save = (await this.players.read(player))!, nowMs = this.clock(), now = new Date(nowMs).toISOString();
      const journeyConfig = await this.configs.load('journey');
      const {energyCapacity:capacity,dropMultipliers:{maximum,active}} = benefits(save.progress,save.wallet,journeyConfig.data,3);
      if (input.energyCost > maximum || !active.includes(input.energyCost))
        throw new ApiError(400, 'DROP_MULTIPLIER_UNAVAILABLE');
      const w = recharge(save.wallet, nowMs, capacity);
      if (w.energy < input.energyCost) throw new ApiError(409, 'INSUFFICIENT_ENERGY');
      w.energy -= input.energyCost;
      if (w.energy < capacity && w.energyRechargeAnchor === '0') w.energyRechargeAnchor = w.energyRechargeHighWater;
      w.version++; w.updatedAt = now;
      const firstDropWin = s.completedRounds === 0 && (await this.db.get(player, firstDropWinKey))?.version === 1;
      const [assigned, collectionConfig] = await Promise.all([
        this.pools.pick(firstDropWin ? input.prediction : undefined), this.configs.load('collection'),
      ]);
      if (isExcludedSet(assigned.setId))
        throw new ApiError(503, 'RESULT_POOL_UNAVAILABLE');
      if (firstDropWin && assigned.expected.color !== input.prediction) throw new ApiError(503, 'RESULT_POOL_UNAVAILABLE');
      const roundId = this.uuid();
      const r: Round = { ...assigned, collectionConfig, journeyConfig, schemaVersion: 1, version: 1, updatedAt: now, sessionId, roundId, roundNumber: s.nextRound,
        status: 'ISSUED', prediction: input.prediction, energyCost: input.energyCost, multiplier: multiplier(input.prediction, assigned.expected.color, journeyConfig.data.rates?.multipliers),
        issuedAt: now, cancelAfter: new Date(nowMs + 120_000).toISOString(), policy: 'PERMISSIVE',
        ...(firstDropWin ? { firstDropWin: true as const } : {}) };
      const next = { ...s, pendingRoundId: roundId, version: s.version + 1, updatedAt: now };
      await this.db.commit(player, [{ sk: 'WALLET', value: w, expectedVersion: save.wallet.version },
        { sk: `SESSION#${sessionId}`, value: next, expectedVersion: s.version }, { sk: `ROUND#${roundId}`, value: r },
        { sk: marker, value: { requestHash, roundId } },
        ...this.receipt('drop-start', `start:${roundId}`, `start:${roundId}`, save.wallet, w,
          { roundId, energyCost: input.energyCost, rechargeEnergy: w.energy + input.energyCost - save.wallet.energy }, requestHash, now)]);
      return this.round(principal, sessionId, roundId);
    });
  }
  async claimDistanceBox(principal: Principal, id: string, stickerSupport = false) {
    const player = await this.owner(principal);
    const stickerConfig = stickerSupport && id === 'welcome' ? await this.stickerCatalog() : undefined;
    const receipt = await this.retry(async () => {
      const state = await this.db.get(player, distanceChestsKey) as DistanceChestState | undefined;
      const receipt = state?.boxReceipts?.find(box => box.id === id);
      if (!state || !receipt) {
        const archived = id.includes(':') ? await this.db.get(player, `JOURNEY#CLAIM#${id}`) : undefined;
        if (archived) return { receipt: archived.receipt };
        throw new ApiError(404, 'DISTANCE_BOX_NOT_FOUND');
      }
      if (receipt.claimedAt) return { receipt };
      if (receipt.repeat && state.boxReceipts?.some(box => !box.repeat && !box.claimedAt))
        throw new ApiError(409, 'DISTANCE_BOX_CLAIM_ORDER');

      const now = new Date(this.clock()).toISOString();
      const grants: Write[] = [];
      if (receipt.itemId) {
        const inventory = await this.db.get(player, 'COSTUME');
        grants.push(changeCostumeQuantity(inventory, receipt.itemId, 1, now));
      } else if (receipt.reward) {
        const { rewardType, rewardAmount } = receipt.reward;
        if (rewardType === 'Clover') {
          const sk = 'FRIEND_HELP_CLOVER';
          const stored = await this.db.get(player, sk);
          grants.push({ sk, expectedVersion: stored?.version, value: grantClover(stored, Date.parse(now), rewardAmount) });
        } else {
          const before = (await this.players.read(player))!.wallet;
          const capacity = energyLimit(await loadEnergyCapacity(this.configs),before);
          const wallet = recharge(before, Date.parse(now), capacity);
          const sticker = isStickerPackReward(receipt.reward) ? await rewardStickers(this.configs, [receipt.reward]) : undefined;
          if (sticker) {
            const prepared = await prepareStickerGrant(this.db, player, `distance-box:${id}`, sticker, now, false, this.configs);
            grants.push(...prepared.writes);
            creditStickerRewards(wallet, prepared.receipt);
          }
          if (rewardType === 'Energy') wallet.energy += rewardAmount;
          if (rewardType === 'YallaPoint') wallet.yallaPoint += rewardAmount;
          if (rewardType === 'CostumePoint') wallet.costumePoint += rewardAmount;
          if (wallet.energy >= capacity) wallet.energyRechargeAnchor = '0';
          wallet.version++; wallet.updatedAt = now;
          grants.push({ sk: 'WALLET', expectedVersion: before.version, value: wallet },
            ...this.receipt('distance-box-claim', `distance-box:${id}`, `distance-box:${id}`, before, wallet, receipt, hash(id), now));
        }
      }
      const claimed = { ...receipt, claimedAt: now };
      const writes: Write[] = [...grants, {
        sk: distanceChestsKey, expectedVersion: state.version,
        value: { ...state, version: state.version + 1, updatedAt: now,
          ...(receipt.boxId === 'welcome' ? { welcomeClaimed: true, welcomeFlow: stickerConfig?.data.skipWelcomeCostume ? 'DAILY_GIFTS' : 'COSTUME' } : {}),
          boxReceipts: receipt.repeat ? state.boxReceipts!.filter(box => box.id !== id)
            : state.boxReceipts!.map(box => box.id === id ? claimed : box) },
      }];
      if (receipt.repeat) writes.push({ sk: `JOURNEY#CLAIM#${id}`, value: { receipt: claimed } });
      if (receipt.boxId === 'journey') writes.push(...await this.bingoRecord(player, now, [{ type: 'JourneyChest' }]));
      await this.db.commit(player, writes);
      return { receipt: claimed };
    });
    const [save, state] = await Promise.all([this.players.read(player), this.db.get(player, distanceChestsKey)]);
    return { ...receipt, ...(state?.welcomeFlow ? { welcomeFlow: state.welcomeFlow } : {}), activeDistanceBox: await this.distanceBoxProgress(player, save!.progress, state as DistanceChestState),
      pendingDistanceBoxes: ((state as DistanceChestState | undefined)?.boxReceipts ?? []).filter(box => !box.claimedAt) };
  }
  private async stickerCatalog() {
    const catalog = await this.configs.load('sticker-catalog').catch(error => {
      if (error instanceof ApiError && error.code === 'GAME_CONFIG_UNAVAILABLE') return undefined;
      throw error;
    });
    return catalog?.data.enabled ? catalog : undefined;
  }

  async closeWelcomeCompanions(principal: Principal) {
    if (!(await this.stickerCatalog())?.data.skipWelcomeCostume)
      throw new ApiError(409, 'WELCOME_COMPANIONS_DISABLED');
    return this.closeWelcomeCostume(principal);
  }

  async closeWelcomeCostume(principal: Principal) {
    const player = await this.owner(principal);
    return this.retry(async () => {
      const state = await this.db.get(player, distanceChestsKey) as DistanceChestState | undefined;
      if (!state?.welcomeFlow) throw new ApiError(409, 'WELCOME_COSTUME_NOT_PENDING');
      if (state.welcomeFlow !== 'COSTUME') return { welcomeFlow: state.welcomeFlow };
      await this.db.commit(player, [{ sk: distanceChestsKey, expectedVersion: state.version,
        value: { ...state, version: state.version + 1, updatedAt: new Date(this.clock()).toISOString(),
          welcomeFlow: 'DAILY_GIFTS' } }]);
      return { welcomeFlow: 'DAILY_GIFTS' };
    });
  }
  async submit(principal: Principal, sessionId: string, roundId: string, input: z.infer<typeof resultSchema>, stickerSupport = false) {
    if (process.env.ENVIRONMENT !== 'dev' || process.env.RESULT_POLICY !== 'PERMISSIVE') throw new ApiError(503, 'RESULT_POLICY_DISABLED');
    const player = await this.owner(principal);
    return this.retry(async () => {
      const s = (await this.session(player, sessionId))!, r = await this.db.get(player, `ROUND#${roundId}`) as Round | undefined;
      if (!r || r.sessionId !== sessionId) throw new ApiError(404, 'ROUND_NOT_FOUND');
      if (r.status === 'CANCELLED') throw new ApiError(409, 'ROUND_CANCELLED');
      if (r.status === 'SETTLED') {
        if (!sameOutcome(r.observedActual ?? r.actual, input.actual) || r.actualPhysicsVersion !== input.physicsVersion) throw new ApiError(409, 'RESULT_CONFLICT');
        return this.round(principal, sessionId, roundId, stickerSupport);
      }
      if (s.pendingRoundId !== roundId) throw new ApiError(409, 'ROUND_NOT_PENDING');
      const save = (await this.players.read(player))!, nowMs = this.clock(), now = new Date(nowMs).toISOString();
      const oldCollection = collectionSchema.parse(await this.db.get(player, 'COLLECTION'));
      const collectionConfig = r.collectionConfig ?? await this.configs.load('collection');
      const currentJourneyConfig = await this.configs.load('journey');
      const capacity = energyLimit(currentJourneyConfig.data.energyCapacity ?? defaultEnergyCapacity,save.wallet);
      const journeyConfig = r.journeyConfig ?? currentJourneyConfig;
      const chestState = await this.db.get(player, distanceChestsKey) as DistanceChestState | undefined;
      const welcomeEligible = await this.isWelcomeEligible(player, journeyConfig.data);
      // If first-drop physics diverges, settle with the assigned winning ball and retain the observed result.
      const actual = r.firstDropWin && input.actual.color !== r.prediction ? r.expected : input.actual;
      const result = (() => {
        try {
          return settle(recharge(save.wallet, nowMs, capacity), save.progress, oldCollection, actual, r.prediction, r.energyCost, now,
            {...collectionConfig.data, camel:{...collectionConfig.data.camel,maximumShields:shieldLimit(collectionConfig.data.camel.maximumShields,save.progress)}}, { ...journeyConfig.data, rates: r.journeyConfig?.data.rates }, chestState, undefined, welcomeEligible, capacity);
        } catch (error) {
          if (error instanceof RangeError && error.message === 'DROP_JOURNEY_PAYLOAD_CAPACITY')
            throw new ApiError(409, error.message);
          throw error;
        }
      })();
      const earned = result.boxAwards.map((rule, index) =>
        distanceBoxReceipt(rule, journeyConfig.data, roundId, index, now, () => rollJourneyReward(journeyConfig.data)));
      const stickerResult = await rewardStickers(this.configs, result.journeyAward.rewards);
      const cloverWrites: Write[] = [];
      if (result.reward.distanceClover !== undefined) {
        const sk = 'FRIEND_HELP_CLOVER';
        const stored = await this.db.get(player, sk);
        cloverWrites.push({ sk, expectedVersion: stored?.version,
          value: grantClover(stored, nowMs, result.reward.distanceClover) });
      }
      // The complete expected/actual triple is retained even when physicsVersion differs.
      const matchStatus = sameOutcome(r.expected, input.actual) && r.physicsVersion === input.physicsVersion ? 'MATCH' : 'MISMATCH';
      const next: Round & { journeyAward: typeof result.journeyAward; distanceBoxTravel?: typeof result.distanceBoxTravel } = { ...r, status: 'SETTLED', actual,
        ...(actual !== input.actual ? { observedActual: input.actual } : {}), actualPhysicsVersion: input.physicsVersion, matchStatus,
        reward: result.reward, collectionConfig, journeyConfig, journeyAward: result.journeyAward,
        ...(result.distanceBoxTravel ? { distanceBoxTravel: result.distanceBoxTravel } : {}), settledAt: now, version: r.version + 1, updatedAt: now };
      const writes: Write[] = [...cloverWrites, { sk: 'WALLET', value: result.wallet, expectedVersion: save.wallet.version },
        { sk: 'PROGRESS', value: result.progress, expectedVersion: save.progress.version },
        { sk: distanceChestsKey, value: { ...result.journeyCheckpoint,
          ...(earned.length || chestState?.boxReceipts
            ? { boxReceipts: [...(chestState?.boxReceipts ?? []), ...earned] } : {}),
          ...(chestState?.welcomeClaimed ? { welcomeClaimed: true } : {}),
          ...(chestState?.welcomeFlow ? { welcomeFlow: chestState.welcomeFlow } : {}), schemaVersion: 1, version: (chestState?.version ?? 0) + 1,
          updatedAt: now, configVersion: journeyConfig.version, configHash: journeyConfig.contentHash }, expectedVersion: chestState?.version },
        { sk: 'COLLECTION', value: result.collection, expectedVersion: oldCollection.version },
        { sk: `ROUND#${roundId}`, value: next, expectedVersion: r.version },
        { sk: `SESSION#${sessionId}`, expectedVersion: s.version, value: { ...s, pendingRoundId: null,
          nextRound: s.nextRound + 1, completedRounds: s.completedRounds + 1,
          recentConfirmedResults: [...(s.recentConfirmedResults ?? []), { round: r.roundNumber, color: actual.color, symbol: actual.symbol }].slice(-40), version: s.version + 1, updatedAt: now } },
        ...this.receipt('drop-settle', `settle:${roundId}`, `settle:${roundId}`, save.wallet, result.wallet,
          { round: next, reward: result.reward, configVersions: { collection: collectionConfig.version, journey: journeyConfig.version },
            configHashes: { collection: collectionConfig.contentHash, journey: journeyConfig.contentHash }, journeyAward: result.journeyAward }, hash({ actual: input.actual, physicsVersion: input.physicsVersion }), now)];
      if (stickerResult) {
        const value = { version: 1, roundId, result: stickerResult };
        if (Buffer.byteLength(JSON.stringify(value)) > 80_000)
          throw new ApiError(409, 'DROP_JOURNEY_STICKER_PAYLOAD_CAPACITY');
        writes.push({ sk: journeyStickerPrefix + roundId, value });
      }
      const assignments = result.reward.raidTickets ? await this.yallaAssignments(result.reward.raidTickets) : {};
      for (const kind of ['jackpotTickets', 'raidTickets'] as const) if (result.reward[kind])
        writes.push({ sk: `BONUS#${roundId}#${kind}`, value: { schemaVersion: 1, version: 1, updatedAt: now,
          roundId, sessionId, kind: kind === 'jackpotTickets' ? 'Jackpot' : 'Raid', total: result.reward[kind],
          ...(kind === 'raidTickets' ? assignments : {}),
          completed: 0, totalReward: 0, announced: false, cause: 'round-collection', status: 'PENDING' } });
      const receipt = writes.find(w => w.sk === `ECONOMY#OP#settle:${roundId}`)!;
      receipt.value.configVersion = `${collectionConfig.version}:${journeyConfig.version}`;
      if (r.firstDropWin) writes.push({ sk: firstDropWinKey, value: {}, expectedVersion: 1, delete: true });
      const match = r.prediction === actual.color;
      const events: { type: BingoEvent; multiplier?: number }[] = [
        { type: 'Play' }, { type: 'Multiplier', multiplier: r.energyCost },
      ];
      if (match && actual.color === 'RED') events.push({ type: 'RedMatch' });
      if (match && actual.color === 'BLUE') events.push({ type: 'BlueMatch' });
      writes.push(...await this.bingoRecord(player, now, events));
      await this.db.commit(player, writes);
      console.info(JSON.stringify({ event: 'DROP_SETTLED', playerId: player, sessionId, roundId, poolFileId: r.poolFileId,
        setId: r.setId, seed: r.seed, expected: r.expected, actual: input.actual, matchStatus, physicsVersion: input.physicsVersion }));
      return this.round(principal, sessionId, roundId, stickerSupport);
    });
  }
  private async yallaAssignments(count: number) {
    const { data } = await this.configs.load('raid');
    const attackWeight = data.attackWeight ?? 10000;
    return createRaidAssignments(count, () => this.rollEvent() < attackWeight ? 'ATTACK' : 'RAID');
  }
  // Replace a stalled reservation as one transaction, without another bet or reward.
  private async replay(player: string, s: Session, r: Round, input: z.infer<typeof cancelSchema>) {
    if (process.env.ENVIRONMENT !== 'dev' || process.env.RESULT_POLICY !== 'PERMISSIVE')
      throw new ApiError(503, 'RESULT_POLICY_DISABLED');
    const nowMs = this.clock(), now = new Date(nowMs).toISOString();
    if (!isExcludedSet(r.setId) && (!Number.isFinite(Date.parse(r.issuedAt)) || nowMs < Date.parse(r.issuedAt) + 60_000))
      throw new ApiError(409, 'CANCEL_TOO_EARLY');
    const failed = new Set([...(r.failedSetIds ?? []), r.setId]);
    const assigned = await this.pools.pick(r.firstDropWin ? r.prediction : undefined, failed);
    if (failed.has(assigned.setId) || isExcludedSet(assigned.setId) || (r.firstDropWin && assigned.expected.color !== r.prediction))
      throw new ApiError(503, 'RESULT_POOL_UNAVAILABLE');

    const roundId = this.uuid();
    const replacement: Round = { ...r, ...assigned, roundId, replacesRoundId: r.roundId,
      failedSetIds: [...failed], version: 1, issuedAt: now, updatedAt: now,
      cancelAfter: new Date(nowMs + 120_000).toISOString(),
      multiplier: multiplier(r.prediction, assigned.expected.color, r.journeyConfig?.data.rates?.multipliers) };
    const save = (await this.players.read(player))!;
    const capacity = energyLimit(await loadEnergyCapacity(this.configs), save.wallet);
    // The refund and identical debit share one wallet write. Do not reset the recharge clock.
    const wallet = recharge(save.wallet, nowMs, capacity);
    const refunded = { ...save.wallet, energy: save.wallet.energy + r.energyCost };
    wallet.version++; wallet.updatedAt = now;
    const requestHash = hash(input);
    await this.db.commit(player, [
      { sk: 'WALLET', value: wallet, expectedVersion: save.wallet.version },
      { sk: 'ROUND#' + r.roundId, expectedVersion: r.version, value: { ...r, status: 'CANCELLED',
        replacementRoundId: roundId, version: r.version + 1, updatedAt: now } },
      { sk: 'ROUND#' + roundId, value: replacement },
      { sk: 'SESSION#' + s.sessionId, expectedVersion: s.version,
        value: { ...s, pendingRoundId: roundId, version: s.version + 1, updatedAt: now } },
      ...this.receipt('drop-cancel', 'cancel:' + r.roundId, 'cancel:' + r.roundId, save.wallet, refunded,
        { roundId: r.roundId, replacementRoundId: roundId, refundedEnergy: r.energyCost }, requestHash, now),
      ...this.receipt('drop-start', 'start:' + roundId, 'start:' + roundId, refunded, wallet,
        { roundId, replacesRoundId: r.roundId, energyCost: r.energyCost, rechargeEnergy: wallet.energy - save.wallet.energy }, requestHash, now)
    ]);
    console.warn(JSON.stringify({ event: 'DROP_PHYSICS_REPLAY', sessionId: s.sessionId, roundId: r.roundId,
      replacementRoundId: roundId, setId: r.setId, seed: r.seed, physicsVersion: r.physicsVersion,
      poolVersion: r.poolVersion, appVersion: input.appVersion, physicsEnvironment: input.physicsEnvironment }));
  }
  async cancel(principal: Principal, sessionId: string, roundId: string, input: z.infer<typeof cancelSchema>) {
    const player = await this.owner(principal);
    return this.retry(async () => {
      const s = (await this.session(player, sessionId))!, r = await this.db.get(player, `ROUND#${roundId}`) as Round | undefined;
      if (!r || r.sessionId !== sessionId) throw new ApiError(404, 'ROUND_NOT_FOUND');
      if (input.autoReplay && r.status === 'SETTLED') return this.round(principal, sessionId, roundId);
      if (r.status === 'CANCELLED') return this.round(principal, sessionId, roundId);
      if (r.status !== 'ISSUED' || s.pendingRoundId !== roundId) throw new ApiError(409, 'ROUND_NOT_CANCELLABLE');
      if (input.autoReplay) {
        await this.replay(player, s, r, input);
        return this.round(principal, sessionId, roundId);
      }
      if (this.clock() < Date.parse(r.cancelAfter)) throw new ApiError(409, 'CANCEL_TOO_EARLY');
      const save = (await this.players.read(player))!, now = new Date(this.clock()).toISOString();
      const capacity = energyLimit(await loadEnergyCapacity(this.configs),save.wallet);
      const w = recharge(save.wallet, this.clock(), capacity); w.energy += r.energyCost;
      if (w.energy >= capacity) w.energyRechargeAnchor = '0'; w.version++; w.updatedAt = now;
      await this.db.commit(player, [{ sk: 'WALLET', value: w, expectedVersion: save.wallet.version },
        { sk: `ROUND#${roundId}`, value: { ...r, status: 'CANCELLED', version: r.version + 1, updatedAt: now }, expectedVersion: r.version },
        { sk: `SESSION#${sessionId}`, expectedVersion: s.version, value: { ...s, pendingRoundId: null,
          nextRound: s.nextRound + 1, version: s.version + 1, updatedAt: now } },
        ...this.receipt('drop-cancel', `cancel:${roundId}`, `cancel:${roundId}`, save.wallet, w, { roundId }, hash(input), now)]);
      return this.round(principal, sessionId, roundId);
    });
  }
}
export function createDropService(table: string, configs: ConfigSource = new GameConfigs()) {
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}), { unmarshallOptions: { wrapNumbers: false } });
  return new DropService(createDynamoRepository(table), new DynamoDropStore(client, table), new ResultPools(), Date.now, randomUUID, configs);
}
