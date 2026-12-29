import { creditStickerRewards, prepareStickerGrant } from './sticker-service.js';
import { loadEnergyCapacity } from './game-config.js';
import { energyLimit } from './star-rules.js';
import { rewardStickers } from './sticker-source.js';
import { distanceChestsKey, welcomeFlowStage, type DistanceChestState } from './distance-boxes.js';
import { prepareCatalogRewards, type PaidItems } from './catalog-rewards.js';
import type { DropStore } from './drop.js';
import { randomInt } from 'node:crypto';
import { dailyGiftSet } from './daily-gifts-config.js';
import type { ConfigData, ConfigSource } from './game-config.js';
import { walletSchema, type Principal } from './model.js';
import { ApiError, type PlayerRepository } from './repository.js';

type Items = ConfigData['daily-gifts']['defaultDays'][number] | PaidItems;
type Receipt = { date: string; day: number; setId: string; items: PaidItems; cards: Items[];
  costumes?: { itemId: string; quantity: number }[] };
type State = { version: number; lastDate: string; day: number; completed: Items[] };
type DailyGiftStore = DropStore & {
  list(player: string, prefix: string, limit: number, newestFirst: boolean): Promise<Record<string, any>[]>;
};
const stateKey = 'DAILY_GIFTS#STATE';
const pendingPrefix = 'DAILY_GIFTS#PENDING#';

export class DailyGiftsService {
  constructor(private players: PlayerRepository, private store: DailyGiftStore, private configs: ConfigSource,
    private clock = Date.now, private roll: (max: number) => number = randomInt) {}

  private async owner(principal: Principal) {
    const id = await this.players.find(principal);
    if (!id) throw new ApiError(404, 'PLAYER_NOT_FOUND');
    return id;
  }

  private async retry<T>(work: () => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 5; attempt++) {
      try { return await work(); }
      catch (error) {
        if (!(error instanceof Error) ||
            !['ConditionalCheckFailedException', 'TransactionCanceledException'].includes(error.name)) throw error;
      }
    }
    throw new ApiError(409, 'STATE_CHANGED_RETRY_SAME_REQUEST');
  }

  async open(principal: Principal, includeBoard = false, _stickerSupport = false) {
    const player = await this.owner(principal);
    const outcome = await this.retry(async () => {
      const chests = await this.store.get(player, distanceChestsKey) as DistanceChestState | undefined;
      const stage = await welcomeFlowStage(player, chests, this.store,
        async () => (await this.configs.load('journey')).data);
      if (stage === 'WELCOME' || stage === 'COSTUME') return { pending: null, board: undefined, welcomeFlow: stage, deferred: true };
      const previous = await this.store.get(player, stateKey) as State | undefined;
      const now = new Date(this.clock()).toISOString();
      const date = now.slice(0, 10);
      if (stage === 'DAILY_GIFTS') {
        if ((await this.store.list(player, pendingPrefix, 1, false)).length) return;
        if (previous && previous.lastDate >= date) {
          await this.store.commit(player, [{ sk: distanceChestsKey, expectedVersion: chests!.version,
            value: { ...chests, version: chests!.version + 1, updatedAt: now, welcomeFlow: 'COMPLETE' } }]);
          return { pending: null, board: undefined, welcomeFlow: 'COMPLETE' };
        }
      }
      if (previous && previous.lastDate >= date) return;

      const config = await this.configs.load('daily-gifts');
      const set = dailyGiftSet(config.data, date);
      const day = (previous?.day ?? 0) % 7 + 1;
      const configured = set.days[day - 1]!;
      const { items, costumes, hasBoxes, before, wallet, writes } =
        await prepareCatalogRewards(player, configured, now, this.players, this.store, this.configs, this.roll, 'DAILY_GIFTS');
      const completed = [...(day === 1 ? [] : previous!.completed), hasBoxes ? configured : items];
      const cards = set.days.map((row, index) => completed[index] ?? row);
      const receipt: Receipt = { date, day, setId: set.id, items, cards, ...(costumes.length && { costumes }) };
      const operationId = `daily-gifts:${date}`;
      const frozen = await rewardStickers(this.configs, items);
      if (frozen) {
        const prepared = await prepareStickerGrant(this.store, player, operationId, frozen, now, false, this.configs);
        writes.push(...prepared.writes);
        creditStickerRewards(wallet, prepared.receipt);
        if (wallet.energy >= energyLimit(await loadEnergyCapacity(this.configs), wallet)) wallet.energyRechargeAnchor = '0';
      }
      await this.store.commit(player, [...writes,
        { sk: 'WALLET', expectedVersion: before.version, value: walletSchema.parse(wallet) },
        { sk: stateKey, expectedVersion: previous?.version, value: {
          schemaVersion: 1, version: (previous?.version ?? 0) + 1, lastDate: date, day, completed, updatedAt: now,
        } },
        { sk: pendingPrefix + date, value: { version: 1, receipt } },
        { sk: `ECONOMY#OP#${operationId}`, value: { schemaVersion: 1, version: 1, operationId,
          operationType: 'daily-gifts-reward', causeKey: operationId, configVersion: config.version,
          configHash: config.contentHash, committedAt: now, walletVersionAfter: wallet.version,
          balancesBefore: before, balancesAfter: wallet,
          deltas: { energy: wallet.energy - before.energy, yallaPoint: wallet.yallaPoint - before.yallaPoint,
            costumePoint: wallet.costumePoint - before.costumePoint, diamond: 0 }, result: receipt } },
      ]);
    });
    if (outcome) return outcome;
    const [oldest] = await this.store.list(player, pendingPrefix, 1, false);
    if (!oldest) {
      if (!includeBoard) return { pending: null };
      const state = await this.store.get(player, stateKey) as State | undefined;
      if (!state) return { pending: null };
      const config = await this.configs.load('daily-gifts');
      const date = new Date(this.clock()).toISOString().slice(0, 10);
      const set = dailyGiftSet(config.data, date);
      const cards = set.days.map((row, index) => state.completed[index] ?? row);
      return { pending: null, board: { day: state.day, cards } };
    }
    const pending = oldest.receipt as Receipt;
    const [save, collection] = await Promise.all([this.players.read(player), this.store.get(player, 'COLLECTION')]);
    return { pending, save, ...(collection && { collection }) };
  }

  async acknowledge(principal: Principal, date: string) {
    const player = await this.owner(principal);
    const welcomeFlow = await this.retry(async () => {
      const sk = pendingPrefix + date;
      const pending = await this.store.get(player, sk);
      if (pending) {
        const chests = await this.store.get(player, distanceChestsKey) as DistanceChestState | undefined;
        const complete = chests?.welcomeFlow === 'DAILY_GIFTS';
        await this.store.commit(player, [{ sk, expectedVersion: pending.version, value: {}, delete: true },
          ...(complete ? [{ sk: distanceChestsKey, expectedVersion: chests.version,
            value: { ...chests, version: chests.version + 1, updatedAt: new Date(this.clock()).toISOString(),
              welcomeFlow: 'COMPLETE' } }] : [])]);
        return complete ? 'COMPLETE' : chests?.welcomeFlow;
      }
      if (!await this.store.get(player, `ECONOMY#OP#daily-gifts:${date}`))
        throw new ApiError(409, 'DAILY_GIFT_NOT_PAID');
      return (await this.store.get(player, distanceChestsKey))?.welcomeFlow;
    });
    return { acknowledged: true, ...(welcomeFlow && { welcomeFlow }) };
  }
}
